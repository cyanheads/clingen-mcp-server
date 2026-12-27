/** src/mcp-server/tools/definitions/list-reference.tool.ts — ClinGen vocabulary, attribution, source coverage and panel counts. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { attribution, disclaimer, metadataShape, sourceMeta } from '../../../shared/query.js';
import { mirrorUnavailable, readView } from '../../../store/mirror-store.js';
import { actionabilityAssertions } from '../../../tracks/actionability/assertions.js';
import { dosageScores } from '../../../tracks/dosage/dosage-scores.js';
import {
  validityClassifications,
  validityMoi,
  validityPanels,
} from '../../../tracks/validity/validity.js';
import { variantCriterionCounts, variantPanels } from '../../../tracks/variants/variant-queries.js';

const topic = z
  .enum([
    'validity_classifications',
    'moi',
    'dosage_scores',
    'actionability_assertions',
    'actionability_scores',
    'acmg_criteria',
    'criterion_codes',
    'gceps',
    'vceps',
    'sources',
    'attribution',
  ])
  .describe(
    'Reference topic. criterion_codes lists observed ACMG/AMP codes with counts, moi expands modes of inheritance, gceps lists Gene Curation Expert Panels and vceps lists Variant Curation Expert Panels.',
  );
const entry = z
  .object({
    code: z.string().describe('Published code, panel name or reference key.'),
    label: z.string().describe('Human-readable meaning or panel name.'),
    detail: z.string().optional().describe('Additional context when supplied for the topic.'),
    count: z
      .number()
      .optional()
      .describe('Number of records attributed to this panel, present for gceps and vceps.'),
    met_count: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Number of classifications where the code was met, present for criterion_codes.'),
    not_met_count: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Number of classifications where the code was not met, present for criterion_codes.',
      ),
    ftp_label: z
      .string()
      .optional()
      .describe('Dosage score label published in ClinGen bulk files, when defined.'),
    web_hi_label: z
      .string()
      .optional()
      .describe('Haploinsufficiency label used on the ClinGen site, when defined.'),
    web_ts_label: z
      .string()
      .optional()
      .describe('Triplosensitivity label used on the ClinGen site, when defined.'),
  })
  .describe('One vocabulary definition, panel count or attribution entry.');
const scores = [
  ['severity', 'Severity of the health outcome, scored 0 to 3.'],
  [
    'likelihood',
    'Likelihood of the outcome, scored 0 to 3 with a letter for the underlying evidence.',
  ],
  [
    'effectiveness',
    'Effectiveness of the intervention, with a letter for the underlying evidence. IN denotes an ineffective or absent intervention.',
  ],
  [
    'natureOfIntervention',
    'Burden and risk of the intervention, from 0 (highest burden) to 3 (lowest burden).',
  ],
  [
    'overall',
    'The numeric total combines four dimensions. Suffixes report the evidence for likelihood and effectiveness in that order.',
  ],
  [
    'A / B / C / D / N',
    'Evidence ranges from substantial (A), moderate (B), minimal (C), or poor or unreported (D), to expert contributions (N).',
  ],
] as const;
const criteria = [
  ['PVS', 'Pathogenic, very strong'],
  ['PS', 'Pathogenic, strong'],
  ['PM', 'Pathogenic, moderate'],
  ['PP', 'Pathogenic, supporting'],
  ['BA', 'Benign, stand-alone'],
  ['BS', 'Benign, strong'],
  ['BP', 'Benign, supporting'],
  [
    'strength suffix',
    'A suffix such as _Supporting or _Strong specifies the strength applied by the panel. Pass the panel, the base code and the recorded specification version to clingen_get_criteria_specification for the published rule.',
  ],
] as const;

export const listReference = tool('clingen_list_reference', {
  description:
    'Decode ClinGen classifications and evidence codes, list curation panels with counts, or inspect the mirror’s sources, freshness and attribution.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  input: z.object({ topic }),
  output: z.object({
    topic,
    refresh_in_progress: z
      .boolean()
      .optional()
      .describe('For the sources topic, whether a mirror refresh currently holds the lease.'),
    entries: z
      .array(entry)
      .describe(
        'Definitions, panel counts or criterion code counts for the selected topic. For sources, see the sources array.',
      ),
    ...metadataShape,
  }),
  errors: [
    {
      reason: 'mirror_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The requested panel list or criterion code list has no active snapshot.',
      recovery: 'Inspect the sources topic and initialize or refresh the mirror.',
    },
    {
      reason: 'mirror_database',
      code: JsonRpcErrorCode.DatabaseError,
      thrownBy: 'service',
      when: 'The local curation data could not be opened or queried.',
      recovery: 'Check the mirror directory and run clingen-mcp-server mirror:verify.',
    },
  ],
  handler({ topic }) {
    return readView((view) => {
      let entries: z.infer<typeof entry>[] = [];
      switch (topic) {
        case 'moi':
          entries = Object.entries(validityMoi).map(([code, label]) => ({ code, label }));
          break;
        case 'validity_classifications':
          entries = validityClassifications.map((code) => ({ code, label: code }));
          break;
        case 'dosage_scores':
          entries = dosageScores.map(({ canonical_label: label, ...row }) => ({ label, ...row }));
          break;
        case 'actionability_assertions':
        case 'actionability_scores':
        case 'acmg_criteria': {
          const values =
            topic === 'acmg_criteria'
              ? criteria
              : topic === 'actionability_scores'
                ? scores
                : actionabilityAssertions;
          entries = values.map(([code, label]) => ({ code, label }));
          break;
        }
        case 'gceps':
        case 'criterion_codes':
        case 'vceps': {
          const source = topic === 'gceps' ? 'validity' : 'classifications';
          if (!view.ready([source]))
            throw mirrorUnavailable(
              view,
              topic === 'criterion_codes'
                ? 'The requested criterion code list has no active snapshot.'
                : 'The requested panel list has no active snapshot.',
            );
          if (topic === 'criterion_codes') {
            entries = variantCriterionCounts(view).map((row) => ({ ...row, label: row.code }));
            break;
          }
          const panels = topic === 'gceps' ? validityPanels(view.db) : variantPanels(view);
          entries = panels.map(({ name, count }) => ({ code: name, label: name, count }));
          break;
        }
        case 'attribution':
          entries = [{ code: 'CC0', label: attribution, detail: disclaimer }];
          break;
        case 'sources':
          return {
            topic,
            entries,
            refresh_in_progress: view.refreshInProgress(),
            ...sourceMeta(view),
          };
      }
      return { topic, entries, ...sourceMeta(view) };
    });
  },
});
