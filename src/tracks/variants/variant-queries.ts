/** src/tracks/variants/variant-queries.ts — read models for search, detail and inventory. */
import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { ftsTokens, pageWindow, sourceMeta } from '../../shared/query.js';
import type { ReadView } from '../../store/contracts.js';
import {
  classificationsSources,
  uuidPattern,
  type VariantHeader,
  variantHeaderSchema,
} from './classifications.js';

export const variantFields = z
  .enum(['hgvs', 'interpretation_summary', 'pmids'])
  .describe('Published HGVS expressions, interpretation summary or PubMed citations.');

export interface VariantFilters {
  caid?: string | undefined;
  classification?: string | undefined;
  clinvar_variation_id?: string | undefined;
  condition?: string | undefined;
  criterion_met?: string | undefined;
  criterion_not_met?: string | undefined;
  exclude_retracted: boolean;
  fields: z.infer<typeof variantFields>[];
  gene?: string | undefined;
  hgvs?: string | undefined;
  vcep?: string | undefined;
}

export const resolutionSchema = z
  .discriminatedUnion('resolved_via', [
    z
      .object({
        resolved_via: z
          .literal('mirror_hgvs')
          .describe('Exact HGVS match in the classification snapshot.'),
      })
      .describe('Exact HGVS match.'),
    z
      .object({
        resolved_via: z.literal('allele_registry').describe('Live Allele Registry match.'),
        caid: z.string().describe('Canonical Allele Registry ID used in the search.'),
      })
      .describe('HGVS resolved to a CAid.'),
    z
      .object({
        resolved_via: z
          .literal('unresolved')
          .describe('The Allele Registry confirmed the allele is unregistered.'),
      })
      .describe('No registered allele.'),
  ])
  .describe('Lookup outcome when the search included an HGVS expression.');
export type HgvsResolution = z.infer<typeof resolutionSchema>;

function decode(record: unknown): VariantHeader {
  return variantHeaderSchema.parse(JSON.parse(z.string().parse(record)));
}

/** Find all requested mirrored headers in one indexed query. */
export function headers(view: ReadView, uuids: readonly string[]): Map<string, VariantHeader> {
  return new Map(
    view.db
      .prepare(
        `SELECT record FROM variant_classification WHERE uuid IN (${uuids.map(() => '?').join(',')})`,
      )
      .all(...uuids)
      .map((row) => {
        const header = decode(row.record);
        return [header.uuid, header];
      }),
  );
}

export const variantCountsSchema = z.object({
  total: z.number().describe('Total mirrored classifications for the gene, including retractions.'),
  by_classification: z
    .array(
      z
        .object({
          classification: z.string().describe('Published assertion.'),
          count: z.number().describe('Classifications with this assertion.'),
        })
        .describe('One published assertion and its count.'),
    )
    .describe('Classification counts grouped by published assertion.'),
  by_vcep: z
    .array(
      z
        .object({
          vcep: z.string().describe('Exact Variant Curation Expert Panel name.'),
          count: z.number().describe('Classifications published by this panel.'),
        })
        .describe('One panel and its publication count.'),
    )
    .describe('Classification counts grouped by expert panel.'),
});

/** Count all classifications, including retractions, grouped by resolved gene. */
export function geneVariantCounts(
  view: ReadView,
  ids: readonly string[],
): Map<string, z.infer<typeof variantCountsSchema>> {
  const counts = new Map<string, z.infer<typeof variantCountsSchema>>();
  if (ids.length === 0) return counts;
  const groups = z
    .array(
      z.object({
        hgnc_id: z.string(),
        classification: z.string(),
        vcep: z.string(),
        count: z.number(),
      }),
    )
    .parse(
      view.db
        .prepare(`
    SELECT hgnc_id, json_extract(record, '$.classification') AS classification,
      json_extract(record, '$.vcep') AS vcep, COUNT(*) AS count
    FROM variant_classification WHERE hgnc_id IN (${ids.map(() => '?').join(',')})
    GROUP BY 1, 2, 3 ORDER BY 2, 3
  `)
        .all(...ids),
    );
  for (const { hgnc_id, classification, vcep, count } of groups) {
    const summary = counts.get(hgnc_id) ?? { total: 0, by_classification: [], by_vcep: [] };
    summary.total += count;
    const sameClass = summary.by_classification.find(
      (group) => group.classification === classification,
    );
    if (sameClass) sameClass.count += count;
    else summary.by_classification.push({ classification, count });
    const samePanel = summary.by_vcep.find((group) => group.vcep === vcep);
    if (samePanel) samePanel.count += count;
    else summary.by_vcep.push({ vcep, count });
    counts.set(hgnc_id, summary);
  }
  return counts;
}

/** List observed VCEP names and counts with original spelling. */
export function variantPanels(view: ReadView): { name: string; count: number }[] {
  return z.array(z.object({ name: z.string(), count: z.number() })).parse(
    view.db
      .prepare(`
    SELECT json_extract(record, '$.vcep') AS name, COUNT(*) AS count
    FROM variant_classification GROUP BY name ORDER BY name
  `)
      .all(),
  );
}

/** Check exact HGVS membership independently of other selectors. */
export function hasHgvs(view: ReadView, hgvs: string): boolean {
  return (
    view.db.prepare('SELECT 1 FROM variant_hgvs WHERE hgvs = ? LIMIT 1').get(hgvs) !== undefined
  );
}

/** Resolve a variant search symbol or reject it with the matching HGNC IDs. */
export function resolveVariantGene(view: ReadView, gene: string | undefined) {
  const resolved = gene ? view.resolveGenes([gene])[0] : null;
  if (resolved && 'candidates' in resolved) {
    throw validationError(
      `The gene symbol is ambiguous. Candidates: ${resolved.candidates.join(', ')}.`,
      {
        reason: 'invalid_filter',
        candidates: resolved.candidates,
        recovery: { hint: 'Retry with an HGNC ID from the candidates.' },
      },
    );
  }
  return resolved;
}

interface Clause {
  args: string[];
  field: keyof VariantFilters;
  sql: string;
}

/** Read a filter-bound page, totals and coverage from the same transaction. */
export function variants(
  view: ReadView,
  filters: VariantFilters,
  resolution: HgvsResolution | undefined,
  page: { limit?: number | undefined; cursor?: string | undefined },
) {
  const resolvedGene = resolveVariantGene(view, filters.gene);
  const window = pageWindow(page, {
    defaultLimit: 25,
    maxLimit: 500,
    tool: 'clingen_search_variant_classifications',
    filters: { ...filters, resolution },
    generation: view.generation(classificationsSources),
    keyTypes: ['string', 'string'],
  });
  const clauses: Clause[] = [];
  if (filters.gene) {
    clauses.push(
      resolvedGene
        ? {
            field: 'gene',
            sql: '(hgnc_id = ? OR gene = ?)',
            args: [resolvedGene.id, resolvedGene.symbol.toUpperCase()],
          }
        : {
            field: 'gene',
            sql: /^HGNC:/.test(filters.gene) ? 'hgnc_id = ?' : 'gene = ?',
            args: [filters.gene],
          },
    );
  }
  if (filters.condition)
    clauses.push(
      filters.condition.startsWith('MONDO:')
        ? {
            field: 'condition',
            sql: 'condition_id = ?',
            args: [filters.condition],
          }
        : {
            field: 'condition',
            sql: 'uuid IN (SELECT uuid FROM variant_name WHERE variant_name MATCH ?)',
            args: [
              `condition : (${ftsTokens(filters.condition)}) OR title : (${ftsTokens(filters.condition)})`,
            ],
          },
    );
  for (const [field, column, value] of [
    ['clinvar_variation_id', 'clinvar_id', filters.clinvar_variation_id],
    ['caid', 'caid', filters.caid],
    ['classification', 'classification', filters.classification],
    ['vcep', 'panel', filters.vcep],
  ] as const) {
    if (value !== undefined) clauses.push({ field, sql: `${column} = ?`, args: [value] });
  }
  for (const [field, direction, code] of [
    ['criterion_met', 'met', filters.criterion_met],
    ['criterion_not_met', 'not_met', filters.criterion_not_met],
  ] as const) {
    if (code !== undefined)
      clauses.push({
        field,
        sql: 'uuid IN (SELECT uuid FROM variant_criterion WHERE direction = ? AND code = ?)',
        args: [direction, code],
      });
  }
  switch (resolution?.resolved_via) {
    case 'mirror_hgvs':
      if (filters.hgvs)
        clauses.push({
          field: 'hgvs',
          sql: 'uuid IN (SELECT uuid FROM variant_hgvs WHERE hgvs = ?)',
          args: [filters.hgvs],
        });
      break;
    case 'allele_registry':
      clauses.push({ field: 'hgvs', sql: 'caid = ?', args: [resolution.caid] });
      break;
    case 'unresolved':
      clauses.push({ field: 'hgvs', sql: '0', args: [] });
  }
  if (filters.exclude_retracted)
    clauses.push({ field: 'exclude_retracted', sql: 'retracted IS NOT 1', args: [] });
  const where = (conditions: readonly string[]) =>
    conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const total = (selected: readonly Clause[]) =>
    z
      .number()
      .parse(
        view.db
          .prepare(
            `SELECT COUNT(*) AS count FROM variant_classification${where(selected.map((clause) => clause.sql))}`,
          )
          .get(...selected.flatMap((clause) => clause.args))?.count,
      );
  const count = total(clauses);
  const predicates = clauses.map((clause) => clause.sql);
  const args: (string | number)[] = clauses.flatMap((clause) => clause.args);
  if (window.after) {
    const [date, uuid] = window.after;
    if (
      typeof date !== 'string' ||
      (date !== '' && !z.iso.date().safeParse(date).success) ||
      typeof uuid !== 'string' ||
      uuid !== uuid.toLowerCase() ||
      !uuidPattern.test(uuid)
    ) {
      throw validationError('The classification continuation has an invalid position.', {
        reason: 'invalid_cursor',
      });
    }
    predicates.push('(sort_date <= ? AND (sort_date < ? OR uuid > ?))');
    args.push(date, date, uuid);
  }
  const rows = view.db
    .prepare(
      `SELECT uuid, sort_date, record FROM variant_classification${where(predicates)} ORDER BY sort_date DESC, uuid LIMIT ?`,
    )
    .all(...args, window.limit + 1);
  const hasMore = rows.length > window.limit;
  const last = hasMore ? rows[window.limit - 1] : undefined;
  const items = rows.slice(0, window.limit).map(({ record }) => {
    const { hgvs, interpretation_summary, pmids, ...header } = decode(record);
    return {
      ...header,
      ...(filters.fields.includes('hgvs') && { hgvs }),
      ...(filters.fields.includes('interpretation_summary') && { interpretation_summary }),
      ...(filters.fields.includes('pmids') && { pmids }),
    };
  });
  const emptyFilters =
    count === 0 ? clauses.filter((clause) => total([clause]) === 0).map(({ field }) => field) : [];
  const notices = [...window.notices];
  if (count === 0) {
    if (emptyFilters.includes('gene'))
      notices.push(
        'The current Evidence Repository snapshot has no classifications for the selected gene.',
      );
    notices.push(
      emptyFilters.length
        ? `Filters with no matches: ${emptyFilters.join(', ')}.`
        : 'The selected filters have no matches in combination.',
    );
    notices.push(
      'Relax the unmatched filters in clingen_search_variant_classifications or try an exact CAid, ClinVar Variation ID, or HGVS.',
    );
  }
  const geneCount = z
    .number()
    .parse(
      view.db.prepare('SELECT COUNT(DISTINCT gene) AS count FROM variant_classification').get()
        ?.count,
    );
  return {
    items,
    total: count,
    limit: window.limit,
    has_more: hasMore,
    notices,
    next_cursor: last
      ? window.nextCursor([z.string().parse(last.sort_date), z.string().parse(last.uuid)])
      : null,
    filters,
    resolution,
    empty_filters: emptyFilters,
    coverage: { gene_count: geneCount, complete: view.ready(classificationsSources) },
    ...(count > 0 && {
      follow_up:
        'Call clingen_get_variant_classifications with a returned UUID to read its live evidence.',
    }),
    ...sourceMeta(view, classificationsSources),
  };
}
