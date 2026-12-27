/** @fileoverview Search published ClinGen gene–disease validity assertions. */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  ftsTokens,
  metadataShape,
  optionalText,
  pageWindow,
  sourceMeta,
} from '../../../shared/query.js';
import { mirrorUnavailable, readView } from '../../../store/mirror-store.js';
import {
  countCuration,
  geneDiagnostics,
  geneResolutions,
  geneSelectors,
  normalizeMondoAlias,
  type Predicate,
  paginationInput,
  paginationOutput,
} from '../../../tracks/curation-query.js';
import { resolvePanel } from '../../../tracks/panel.js';
import {
  validityClassifications,
  validityMoi,
  validityPanels,
  validityRow,
} from '../../../tracks/validity/validity.js';

const name = 'clingen_get_gene_validity';
const moiLabels = new Map(
  Object.entries(validityMoi).map(([code, label]) => [label.toUpperCase(), code]),
);
const selectors = {
  genes: z
    .array(z.string())
    .min(1)
    .optional()
    .describe(
      'HGNC symbols or IDs. A row may match any listed gene. Malformed entries are identified and skipped when a usable entry remains.',
    ),
  disease: optionalText.describe(
    'Disease name words or seven MONDO digits, alone, after MONDO followed by a colon, underscore, dash or space, or in an OBO PURL.',
  ),
  classification: optionalText.describe(
    'Classification: Definitive, Strong, Moderate, Limited, Disputed, Refuted, or No Known Disease Relationship.',
  ),
  moi: optionalText.describe(
    'Mode of inheritance code or label from clingen_list_reference topic moi.',
  ),
  gcep: optionalText.describe(
    'Full or short panel name from clingen_list_reference topic gceps. The GCEP or Gene Curation Expert Panel suffix is optional.',
  ),
  classified_since: z.iso
    .date()
    .optional()
    .describe('Earliest classification date, inclusive from midnight UTC. Use YYYY-MM-DD.'),
};
const outputFilters = z.object({
  genes: z.array(z.string()).optional().describe('Normalized gene filters.'),
  gene_resolutions: geneResolutions,
  disease: z.string().optional().describe('Effective MONDO or literal name filter.'),
  classification: z.string().optional().describe('Effective validity classification.'),
  moi: z.string().optional().describe('Effective mode-of-inheritance code.'),
  gcep: z.string().optional().describe('Effective exact panel name.'),
  classified_since: selectors.classified_since,
});
const validityRecord = validityRow.extend({ disease_id_anomaly: z.string().nullable() });
const guidance =
  'Relax the unmatched filters in clingen_get_gene_validity or check classifications, MOI codes and GCEPs with clingen_list_reference.';

/** Query side of the gene-validity MCP tool. */
export const getGeneValidityTool = tool(name, {
  description:
    'Find published ClinGen gene–disease validity assertions by gene, disease, classification, inheritance, exact panel or classification date. Use report URLs for assertion evidence and scores.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  input: z.strictObject({ ...selectors, ...paginationInput }),
  output: z.object({
    items: z
      .array(validityRow)
      .describe('Matching assertions ordered by classification date and unique report ID.'),
    filters: outputFilters.describe('The normalized selectors applied to this search.'),
    ...paginationOutput,
    ...metadataShape,
  }),
  errors: [
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A selector is missing or malformed.',
      recovery:
        'Supply at least one valid selector. Call clingen_list_reference with topic validity_classifications, moi or gceps for exact values.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The continuation is malformed or its search snapshot has changed.',
      recovery: 'Repeat the same search without a cursor to start a new page sequence.',
      thrownBy: 'service',
    },
    {
      reason: 'mirror_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'No validity snapshot is published.',
      recovery:
        'Call clingen_list_reference with topic sources to inspect mirror readiness. Initialize the mirror using the installation instructions if no snapshot is available.',
      thrownBy: 'service',
    },
    {
      reason: 'mirror_database',
      code: JsonRpcErrorCode.DatabaseError,
      when: 'The mirror database cannot serve this query.',
      recovery: 'Check the mirror data directory and run the mirror verification command.',
      thrownBy: 'service',
    },
  ],
  handler(input) {
    return readView((view) => {
      const genes = input.genes ? geneSelectors(view, input.genes) : undefined;
      const sources = genes ? (['validity', 'hgnc'] as const) : (['validity'] as const);
      const disease = normalizeMondoAlias(input.disease, 'disease');
      const classification = input.classification?.toLowerCase();
      const moiInput = input.moi?.toUpperCase();
      const moi = moiInput && (moiLabels.get(moiInput) ?? moiInput);
      const panel = input.gcep
        ? resolvePanel(
            input.gcep,
            'gcep',
            validityPanels(view.db).map(({ name }) => name),
          )
        : undefined;
      const gcep = (panel?.name ?? input.gcep)?.toLowerCase();
      const { classified_since } = input;
      const filters = { genes: genes?.genes, disease, classification, moi, gcep, classified_since };
      const predicates: Predicate[] = [];
      if (genes) {
        const terms: string[] = [];
        if (genes.ids.length) terms.push(`hgnc_id IN (${genes.ids.map(() => '?').join(',')})`);
        if (genes.symbols.length)
          terms.push(`gene_key IN (${genes.symbols.map(() => '?').join(',')})`);
        predicates.push({
          name: 'genes',
          sql: terms.join(' OR ') || '0',
          bindings: [...genes.ids, ...genes.symbols],
        });
      }
      if (disease) {
        if (disease.startsWith('MONDO:')) {
          predicates.push({ name: 'disease', sql: 'mondo_id = ?', bindings: [disease] });
        } else {
          predicates.push({
            name: 'disease',
            sql: 'rowid IN (SELECT rowid FROM validity_disease WHERE validity_disease MATCH ?)',
            bindings: [ftsTokens(disease)],
          });
        }
      }
      if (classification) {
        if (!validityClassifications.some((value) => value.toLowerCase() === classification)) {
          throw validationError('Choose a ClinGen gene-validity classification.', {
            reason: 'invalid_filter',
          });
        }
        predicates.push({
          name: 'classification',
          sql: 'classification_key = ?',
          bindings: [classification],
        });
      }
      if (moi) {
        if (!Object.hasOwn(validityMoi, moi))
          throw validationError('Choose a ClinGen mode-of-inheritance code or label.', {
            reason: 'invalid_filter',
          });
        predicates.push({ name: 'moi', sql: 'moi_key = ?', bindings: [moi.toLowerCase()] });
      }
      if (gcep) predicates.push({ name: 'gcep', sql: 'gcep_key = ?', bindings: [gcep] });
      if (classified_since !== undefined) {
        predicates.push({
          name: 'classified_since',
          sql: 'date_key >= ?',
          bindings: [`${classified_since}T00:00:00.000Z`],
        });
      }
      if (!predicates.length)
        throw validationError('Supply at least one validity filter.', { reason: 'invalid_filter' });
      if (!view.ready(['validity']))
        throw mirrorUnavailable(view, 'No ClinGen gene validity snapshot is published.');
      const page = pageWindow(input, {
        defaultLimit: 25,
        maxLimit: 500,
        filters,
        generation: view.generation(sources),
        tool: name,
        keyTypes: ['string', 'string'],
      });
      const { total, misses, where } = countCuration(view.db, 'validity_assertion', predicates);
      const after = page.after && z.tuple([z.string(), z.string()]).parse(page.after);
      const rows = view.db
        .prepare(`SELECT * FROM validity_assertion ${where.sql}
          ${after ? 'AND (date_key < ? OR (date_key = ? AND assertion_id > ?))' : ''}
        ORDER BY date_key DESC, assertion_id LIMIT ?`)
        .all(...where.bindings, ...(after ? [after[0], after[0], after[1]] : []), page.limit + 1);
      const hasMore = rows.length > page.limit;
      const anomalyNotices: string[] = [];
      const items = rows.slice(0, page.limit).map((row) => {
        const { disease_id_anomaly, ...item } = validityRecord.parse(row);
        if (disease_id_anomaly !== null) {
          anomalyNotices.push(
            `validity lists ${JSON.stringify(disease_id_anomaly)} as the disease ID for ${item.assertion_id}. It is not a valid MONDO ID, so mondo_id is null for that assertion.`,
          );
        }
        return item;
      });
      const last = rows[page.limit - 1];
      const coverage = !genes || view.ready(['hgnc']);
      const diagnostics = genes
        ? geneDiagnostics(view.db, genes, coverage, {
            sql: `CASE WHEN substr(wanted.value, 1, 5) = 'HGNC:' THEN EXISTS (
              SELECT 1 FROM validity_assertion WHERE hgnc_id = wanted.value
            ) ELSE EXISTS (
              SELECT 1 FROM validity_assertion WHERE gene_key = lower(wanted.value)
            ) END`,
          })
        : undefined;
      const notices = [
        ...page.notices,
        ...(panel?.notice ? [panel.notice] : []),
        ...(diagnostics?.notices ?? []),
        ...anomalyNotices,
        'Scores and evidence are on the linked assertion report.',
      ];
      if (!coverage) notices.push('HGNC is unavailable. Results may omit matches to gene aliases.');
      if (!total)
        notices.push(
          misses.length
            ? `No matches for: ${misses.join(', ')}.`
            : 'The selected filters have no matches in combination.',
          guidance,
        );
      return {
        items,
        filters: { ...filters, gene_resolutions: diagnostics?.details },
        total,
        limit: page.limit,
        has_more: hasMore,
        next_cursor:
          hasMore && last
            ? page.nextCursor([
                z.string().parse(last.date_key),
                z.string().parse(last.assertion_id),
              ])
            : null,
        coverage_complete: coverage,
        notices,
        ...sourceMeta(view, sources),
      };
    });
  },
});
