/** src/mcp-server/tools/definitions/get-variant-classifications.tool.ts — exact UUID detail and live criteria. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { internalError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { metadataShape, sourceMeta } from '../../../shared/query.js';
import { readView } from '../../../store/mirror-store.js';
import {
  classificationsSources,
  uuidPattern,
  variantHeaderSchema,
} from '../../../tracks/variants/classifications.js';
import { criteria, criteriaFailure } from '../../../tracks/variants/live-evidence.js';
import { assessmentSchema, specificationSchema } from '../../../tracks/variants/sepio.js';
import { headers } from '../../../tracks/variants/variant-queries.js';
import { versionHistories, versionHistoryShape } from '../../../tracks/variants/version-history.js';

const ids = {
  input: z.string().describe('Classification UUID as supplied.'),
  uuid: z.string().describe('Normalized Evidence Repository classification UUID.'),
};
const failure = criteriaFailure.describe(
  'Live evidence outcome. not_found_upstream means the repository returned no record. upstream_timeout and upstream_unavailable identify request failures. queue_full means this request was not sent, because the queue for live requests was full or moved too slowly. invalid_response means the reply failed evidence and identity checks.',
);
const guidance = z.string().describe('Next step to confirm the UUID or obtain evidence.');
const uuidGuidance = 'Find valid UUIDs with clingen_search_variant_classifications and retry.';
const detailItem = z
  .union([
    z
      .object({
        ...ids,
        found: z.literal(true).describe('A classification was found.'),
        criteria_source: z
          .literal('live')
          .describe('Criterion evidence came from the live Evidence Repository.'),
        header: variantHeaderSchema,
        header_source: z
          .enum(['mirror', 'live'])
          .describe('Whether the classification header came from the snapshot or the live record.'),
        ...versionHistoryShape,
        specification: specificationSchema,
        assessments: z
          .array(assessmentSchema)
          .describe('Published criterion assessments in evidence order.'),
      })
      .describe('Classification with live criterion evidence.'),
    z
      .object({
        ...ids,
        found: z.literal(true).describe('A classification header is available in the snapshot.'),
        criteria_source: z
          .literal('unavailable')
          .describe('The live repository provided no verified criterion evidence.'),
        header: variantHeaderSchema,
        header_source: z
          .literal('mirror')
          .describe('Classification header from the current snapshot.'),
        ...versionHistoryShape,
        specification: specificationSchema,
        reason: failure,
        guidance,
      })
      .describe('Classification header with live criterion evidence unavailable.'),
    z
      .object({
        ...ids,
        found: z.literal(false).describe('No snapshot header or live classification was found.'),
        reason: z
          .literal('not_found_upstream')
          .describe('The live repository returned HTTP 404 for this UUID.'),
        guidance,
      })
      .describe('Classification UUID absent from both sources.'),
    z
      .object({
        ...ids,
        status: z
          .literal('unavailable')
          .describe(
            'No snapshot header or live evidence could be read. The classification can still exist.',
          ),
        reason: failure,
        guidance,
      })
      .describe('No snapshot header and the live repository lookup failed.'),
    z
      .object({
        input: ids.input,
        status: z.literal('invalid').describe('The input failed UUID validation.'),
        reason: z
          .literal('invalid_uuid')
          .describe('The supplied value is not a classification UUID.'),
        guidance,
      })
      .describe('Malformed classification UUID.'),
  ])
  .describe('Outcome for a requested classification UUID.');

/** Get live criterion assessments for up to ten requested classification UUIDs. */
export const getVariantClassifications = tool('clingen_get_variant_classifications', {
  description:
    'Get live criterion assessments, contribution dates, evidence comments, the current version and the previous classification for Evidence Repository UUIDs from clingen_search_variant_classifications. Returns available headers and per-item reasons for invalid UUIDs or unavailable evidence.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.strictObject({
    uuids: z
      .array(z.string())
      .describe(
        'Evidence Repository classification UUIDs from clingen_search_variant_classifications. The first ten are processed. Resubmit any deferred entries separately.',
      ),
  }),
  output: z.object({
    items: z
      .array(detailItem)
      .describe('Per-UUID results in input order for the first ten entries.'),
    deferred: z
      .array(z.string())
      .describe('Unprocessed inputs after the first ten. Submit these in a follow-up call.'),
    ...metadataShape,
  }),
  errors: [
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The UUID list is empty.',
      recovery: uuidGuidance,
    },
    {
      reason: 'mirror_database',
      code: JsonRpcErrorCode.DatabaseError,
      thrownBy: 'service',
      when: 'The variant mirror could not be opened or queried.',
      recovery: 'Check the mirror data directory and run the mirror verification command.',
    },
  ],
  async handler({ uuids }, ctx) {
    if (!uuids.length)
      throw ctx.fail('invalid_filter', 'Provide at least one classification UUID.');
    const requested = uuids.slice(0, 10).map((input) => {
      const uuid = input.trim().toLowerCase();
      return { input, uuid: uuidPattern.test(uuid) ? uuid : undefined };
    });
    const unique = [
      ...new Set(requested.flatMap(({ uuid }) => (uuid === undefined ? [] : [uuid]))),
    ];
    const { headers: mirror, ...metadata } = readView((view) => ({
      headers: headers(view, unique),
      ...sourceMeta(view, classificationsSources),
    }));
    const [evidence, histories] = await Promise.all([
      Promise.all(unique.map(async (uuid) => [uuid, await criteria(uuid, ctx.signal)] as const)),
      versionHistories(unique, ctx.signal),
    ]);
    const live = new Map(evidence);
    const items = requested.map(({ input, uuid }): z.infer<typeof detailItem> => {
      if (uuid === undefined) {
        return { input, status: 'invalid', reason: 'invalid_uuid', guidance: uuidGuidance };
      }
      const header = mirror.get(uuid);
      const result = live.get(uuid);
      const history = histories.get(uuid);
      if (!result || !history)
        throw internalError('No result for a requested classification UUID.');
      if (result.kind === 'live') {
        return {
          input,
          uuid,
          found: true,
          criteria_source: 'live',
          header_source: header ? 'mirror' : 'live',
          header: header ?? result.header,
          ...history,
          specification: result.specification,
          assessments: result.assessments,
        };
      }
      if (header)
        return {
          input,
          uuid,
          found: true,
          criteria_source: 'unavailable',
          header_source: 'mirror',
          header,
          ...history,
          specification: null,
          reason: result.reason,
          guidance:
            result.reason === 'not_found_upstream'
              ? 'Open the report URL for the mirrored classification.'
              : 'Retry this UUID to retrieve live criterion evidence.',
        };
      if (result.reason === 'not_found_upstream') {
        return {
          input,
          uuid,
          found: false,
          reason: result.reason,
          guidance: 'Find a classification UUID with clingen_search_variant_classifications.',
        };
      }
      return {
        input,
        uuid,
        status: 'unavailable',
        reason: result.reason,
        guidance: 'Retry the UUID or find it via clingen_search_variant_classifications.',
      };
    });
    return { items, deferred: uuids.slice(10), ...metadata };
  },
});
