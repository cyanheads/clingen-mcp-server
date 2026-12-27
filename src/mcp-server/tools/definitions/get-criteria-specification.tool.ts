/** src/mcp-server/tools/definitions/get-criteria-specification.tool.ts — expert-panel rules by release. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { metadataShape, optionalText, sourceMeta } from '../../../shared/query.js';
import { mirrorUnavailable, readView } from '../../../store/mirror-store.js';
import { registryRules } from '../../../tracks/variants/criteria-registry.js';
import { resolveVariantPanel } from '../../../tracks/variants/variant-queries.js';

const instructions = z
  .union([
    z.string().describe('Instruction text.'),
    z.array(z.string()).describe('Instruction list.'),
    z.null().describe('No instructions supplied.'),
  ])
  .optional()
  .describe(
    'Published instructions in the original form when criteria are requested. Null if absent.',
  );
const genes = z
  .array(z.string())
  .nullable()
  .describe('Linked gene symbols, or null if unspecified.');
const rule = z
  .object({
    code: z.string().describe('Criterion code as published.'),
    applicability: z
      .string()
      .nullable()
      .describe('Panel applicability for this criterion, if supplied.'),
    genes,
    diseases: z
      .array(z.string())
      .nullable()
      .describe('Disease identifiers for this criterion, if specified.'),
    instructions,
    comments: z
      .string()
      .nullable()
      .optional()
      .describe('Additional panel comments when requested, if supplied.'),
    original_summary: z.string().optional().describe('Original ACMG summary when requested.'),
    strengths: z
      .array(
        z
          .object({
            strength: z.string().describe('Strength name.'),
            applicability: z.string().describe('How this strength applies.'),
            text: z.string().optional().describe('Published rule text when requested.'),
            instructions,
          })
          .describe('An applicable strength and its rule when requested.'),
      )
      .describe('Strengths marked applicable by the Registry.'),
  })
  .describe('Published criterion, including gene and disease scope.');
const specification = z
  .object({
    specification_id: z.string().describe('Registry identifier to select this specification.'),
    ldh_id: z.string().describe('Numeric Registry identifier used by Evidence Repository links.'),
    url: z.string().describe('Registry document URL.'),
    title: z.string().describe('Published title.'),
    version: z.string().describe('Released version these criteria describe.'),
    approved_on: z.string().describe('Approval date as published.'),
    state: z.literal('Released').describe('Publication state of the document returned.'),
    under_revision: z.boolean().describe('True when the latest Registry record has been reopened.'),
    genes,
    diseases: z
      .array(
        z
          .object({
            id: z.string().describe('Published disease identifier.'),
            label: z.string().nullable().describe('Disease name when supplied.'),
          })
          .describe('A linked disease.'),
      )
      .nullable()
      .describe('Linked diseases, or null if unspecified.'),
    criteria: z.array(rule).describe('All criterion summaries or the requested detailed rules.'),
  })
  .describe('A verified released specification.');

const guidelines = z.array(z.object({ url: z.string().nullable() }));

/** Resolve the panel in one snapshot and fetch published documents outside the transaction. */
export const getCriteriaSpecification = tool('clingen_get_criteria_specification', {
  description:
    'Look up released ACMG/AMP criteria specifications from the ClinGen Criteria Specification Registry by expert panel. Request criterion codes for rule text and instructions, and use the specification version from clingen_get_variant_classifications to check the rules that applied.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.strictObject({
    vcep: z
      .string()
      .describe(
        'Variant Curation Expert Panel from clingen_list_reference topic vceps, or its unambiguous short name.',
      ),
    gene: optionalText.describe('Gene symbol to narrow the specifications, for example TP53.'),
    specification_id: optionalText.describe(
      'Registry ID such as GN009 or numeric ldh_id such as 135637581.',
    ),
    version: optionalText.describe(
      'Exact specification version such as 2.3 or 2.3.0. Requires one matching specification. Omit for the latest release.',
    ),
    criteria: z
      .array(z.string())
      .optional()
      .describe(
        'Base criterion codes such as PS3 or PM1 for detailed rules. Omit for a summary of all criteria.',
      ),
  }),
  output: z.object({
    vcep: z.string().describe('Resolved panel name or the supplied name if unmatched.'),
    items: z.array(specification).describe('Verified releases for the selected panel.'),
    unavailable_ids: z
      .array(z.string())
      .describe('Specification IDs whose requested releases could not be verified.'),
    coverage_complete: z
      .boolean()
      .describe('False when selection is ambiguous or a release could not be verified.'),
    notices: z
      .array(z.string())
      .describe('Selection guidance, missing criterion codes and gaps in coverage.'),
    ...metadataShape,
  }),
  errors: [
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Panel is blank, a criterion list is empty or a code, ID or version is malformed.',
      recovery:
        'Provide a panel name, base codes such as PS3, a GN or numeric ID and a two- or three-part numeric version as needed.',
    },
    {
      reason: 'mirror_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Panel affiliations are not available in the mirror.',
      recovery: 'Check clingen_list_reference topic sources and initialize the mirror if needed.',
    },
    {
      reason: 'mirror_database',
      code: JsonRpcErrorCode.DatabaseError,
      thrownBy: 'service',
      when: 'The variant mirror could not be queried.',
      recovery: 'Check the mirror data directory and run the mirror verification command.',
    },
    {
      reason: 'registry_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'A complete Registry listing could not be verified.',
      recovery: 'Retry the Registry lookup later.',
    },
  ],
  async handler(input, ctx) {
    const id = input.specification_id?.toUpperCase();
    const codes = new Set(input.criteria?.map((c) => c.trim().toUpperCase()));
    if (
      !input.vcep.trim() ||
      input.criteria?.length === 0 ||
      [...codes].some((c) => !/^[A-Z]+[0-9]+$/.test(c)) ||
      (id && !/^(?:GN)?[0-9]+$/.test(id)) ||
      (input.version && !/^[0-9]+\.[0-9]+(?:\.[0-9]+)?$/.test(input.version))
    )
      throw ctx.fail('invalid_filter');
    const { panel, affiliation, metadata } = readView((view) => {
      if (!view.ready(['classifications']))
        throw mirrorUnavailable(view, 'No Evidence Repository snapshot is published.');
      const panel = resolveVariantPanel(view, input.vcep);
      const links = panel.name
        ? guidelines.parse(
            view.db
              .prepare(
                "SELECT DISTINCT json_extract(record, '$.guideline_url') AS url FROM variant_classification WHERE panel = ?",
              )
              .all(panel.name.trim().toLowerCase()),
          )
        : [];
      const affiliations = new Set(
        links.map(
          (row) =>
            row.url?.match(
              /^https?:\/\/cspec\.(?:clinicalgenome\.org|genome\.network)\/cspec\/ui\/svi\/affiliation\/(\d+)\/?$/i,
            )?.[1],
        ),
      );
      return {
        panel,
        affiliation: affiliations.size === 1 ? [...affiliations][0] : undefined,
        metadata: sourceMeta(view, ['classifications']),
      };
    });
    if (panel.notice !== undefined)
      return {
        ...metadata,
        vcep: input.vcep,
        items: [],
        unavailable_ids: [],
        coverage_complete: false,
        notices: [panel.notice],
      };
    if (!affiliation)
      throw ctx.fail(
        'mirror_unavailable',
        'The panel has no unique Registry affiliation in this snapshot.',
      );
    const result = await registryRules(
      {
        organization: affiliation,
        gene: input.gene?.toUpperCase(),
        id,
        version: input.version,
        codes,
      },
      ctx.signal,
    );
    return { ...metadata, vcep: panel.name, ...result };
  },
});
