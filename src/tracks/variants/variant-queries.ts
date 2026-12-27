/** src/tracks/variants/variant-queries.ts — read models for search, detail and inventory. */
import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { ftsTokens, pageWindow, sourceMeta } from '../../shared/query.js';
import type { ReadView } from '../../store/contracts.js';
import {
  countCuration,
  geneChoices,
  geneChoicesText,
  type Predicate,
  predicateWhere,
} from '../curation-query.js';
import { resolvePanel } from '../panel.js';
import {
  classificationsSources,
  uuidPattern,
  type VariantHeader,
  variantHeaderSchema,
  variantRecord,
} from './classifications.js';

export const variantFields = z
  .enum(['hgvs', 'interpretation_summary', 'pmids'])
  .describe('Published HGVS expressions, interpretation summary or PubMed citations.');

export interface VariantFilters {
  any_strength?: true;
  caid?: string | undefined;
  classification?: string | undefined;
  clinvar_variation_id?: string | undefined;
  condition?: string | undefined;
  criterion_met?: string | undefined;
  criterion_not_met?: string | undefined;
  exclude_retracted: boolean;
  fields: z.infer<typeof variantFields>[];
  gene?: string | undefined;
  gnomad_id?: string | undefined;
  hgvs?: string | undefined;
  published_since?: string | undefined;
  rsid?: string | undefined;
  vcep?: string | undefined;
}

const externalMappings = {
  rsid: z
    .array(z.string())
    .optional()
    .describe(
      'All Registry CAids for the rsID. An empty list means the Registry returned no mapping.',
    ),
  gnomad_id: z
    .array(z.string())
    .optional()
    .describe(
      'All Registry CAids for the GRCh38 gnomAD v4 ID. An empty list means the Registry returned no mapping.',
    ),
};

export const resolutionSchema = z
  .discriminatedUnion('resolved_via', [
    z
      .object({
        ...externalMappings,
        resolved_via: z
          .literal('allele_registry_ids')
          .describe('The Registry looked up external identifiers without HGVS.'),
      })
      .describe('External identifier lookups.'),
    z
      .object({
        ...externalMappings,
        resolved_via: z
          .literal('mirror_hgvs')
          .describe('Exact HGVS match in the classification snapshot.'),
      })
      .describe('Exact HGVS match.'),
    z
      .object({
        ...externalMappings,
        resolved_via: z.literal('allele_registry').describe('Live Allele Registry match.'),
        caid: z.string().describe('Canonical Allele Registry ID used in the search.'),
      })
      .describe('HGVS resolved to a CAid.'),
    z
      .object({
        ...externalMappings,
        resolved_via: z
          .literal('allele_registry_protein')
          .describe('Live Allele Registry protein match with ClinVar links.'),
        protein_allele: z.string().describe('Protein Allele Registry ID.'),
        clinvar_variation_ids: z
          .array(z.string())
          .describe('ClinVar Variation IDs linked to the protein change and used in the search.'),
      })
      .describe('HGVS resolved to ClinVar Variation IDs through a protein allele.'),
    z
      .object({
        ...externalMappings,
        resolved_via: z
          .literal('unresolved')
          .describe('The Allele Registry confirmed the allele is unregistered.'),
      })
      .describe('No registered allele.'),
  ])
  .describe('HGVS outcome and any external identifier mappings used in the search.');
export type AlleleResolution = z.infer<typeof resolutionSchema>;

function decode<T>(schema: z.ZodType<T>, record: unknown): T {
  return schema.parse(JSON.parse(z.string().parse(record)));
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
        const header = decode(variantHeaderSchema, row.record);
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

const countGroups = z.array(
  z.object({
    hgnc_id: z.string(),
    classification: z.string(),
    vcep: z.string(),
    count: z.number(),
  }),
);
const panelRows = z.array(z.object({ name: z.string(), count: z.number() }));
const criterionCounts = z.array(
  z.object({
    code: z.string(),
    met_count: z.number(),
    not_met_count: z.number(),
  }),
);

/** Count all classifications, including retractions, grouped by resolved gene. */
export function geneVariantCounts(
  view: ReadView,
  ids: readonly string[],
): Map<string, z.infer<typeof variantCountsSchema>> {
  const counts = new Map<string, z.infer<typeof variantCountsSchema>>();
  if (ids.length === 0) return counts;
  const groups = countGroups.parse(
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

/** Read one spelling per indexed key. Grouping by the JSON label would decode every classification on each search. */
export function resolveVariantPanel(view: ReadView, input: string) {
  const rows = view.db
    .prepare(
      "SELECT json_extract(record, '$.vcep') AS name FROM variant_classification GROUP BY panel ORDER BY name",
    )
    .all();
  return resolvePanel(
    input,
    'vcep',
    rows.map((row) => z.string().parse(row.name)),
  );
}

/** List observed VCEP names and counts with original spelling. */
export function variantPanels(view: ReadView): { name: string; count: number }[] {
  return panelRows.parse(
    view.db
      .prepare(`
    SELECT json_extract(record, '$.vcep') AS name, COUNT(*) AS count
    FROM variant_classification GROUP BY name ORDER BY name
  `)
      .all(),
  );
}

/** Count distinct classifications by exact indexed criterion code and direction. */
export function variantCriterionCounts(view: ReadView) {
  return criterionCounts.parse(
    view.db
      .prepare(`
        SELECT code,
          COUNT(*) FILTER (WHERE direction = 'met') AS met_count,
          COUNT(*) FILTER (WHERE direction = 'not_met') AS not_met_count
        FROM variant_criterion GROUP BY code ORDER BY code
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
      `The gene symbol is ambiguous. Candidates: ${geneChoicesText(resolved.candidates)}.`,
      {
        reason: 'invalid_filter',
        ...geneChoices(resolved.candidates),
        recovery: { hint: 'Retry with an HGNC ID from the candidates.' },
      },
    );
  }
  return resolved;
}

/** Read a filter-bound page, totals and coverage from the same transaction. */
export function variants(
  view: ReadView,
  filters: VariantFilters,
  resolution: AlleleResolution | undefined,
  page: { limit?: number | undefined; cursor?: string | undefined },
  effectiveHgvs: string | undefined,
) {
  const normalized = effectiveHgvs && effectiveHgvs !== filters.hgvs;
  if (normalized) filters = { ...filters, hgvs: effectiveHgvs };
  const resolvedGene = resolveVariantGene(view, filters.gene);
  const panel = filters.vcep ? resolveVariantPanel(view, filters.vcep) : undefined;
  if (panel?.name) filters = { ...filters, vcep: panel.name.toLowerCase() };
  const window = pageWindow(page, {
    defaultLimit: 25,
    maxLimit: 500,
    tool: 'clingen_search_variant_classifications',
    filters: { ...filters, resolution },
    generation: view.generation(classificationsSources),
    keyTypes: ['string', 'string'],
  });
  const clauses: Predicate[] = [];
  const notices = [...window.notices];
  if (normalized)
    notices.push(
      `Used ${effectiveHgvs} for hgvs. Any omitted annotations or outer reference were not verified.`,
    );
  if (filters.gene) {
    clauses.push(
      resolvedGene
        ? {
            name: 'gene',
            sql: '(hgnc_id = ? OR gene = ?)',
            bindings: [resolvedGene.id, resolvedGene.symbol.toUpperCase()],
          }
        : {
            name: 'gene',
            sql: /^HGNC:/.test(filters.gene) ? 'hgnc_id = ?' : 'gene = ?',
            bindings: [filters.gene],
          },
    );
  }
  if (filters.condition?.startsWith('MONDO:')) {
    clauses.push({ name: 'condition', sql: 'condition_id = ?', bindings: [filters.condition] });
  } else if (filters.condition) {
    const tokens = ftsTokens(filters.condition);
    clauses.push({
      name: 'condition',
      sql: 'uuid IN (SELECT uuid FROM variant_name WHERE variant_name MATCH ?)',
      bindings: [tokens],
    });
  }
  for (const [name, column, value] of [
    ['clinvar_variation_id', 'clinvar_id', filters.clinvar_variation_id],
    ['caid', 'caid', filters.caid],
    ['classification', 'classification', filters.classification],
    ['vcep', 'panel', filters.vcep],
  ] as const) {
    if (value !== undefined) clauses.push({ name, sql: `${column} = ?`, bindings: [value] });
  }
  if (filters.published_since !== undefined) {
    clauses.push({
      name: 'published_since',
      sql: 'sort_date >= ?',
      bindings: [filters.published_since],
    });
  }
  for (const [name, direction, code] of [
    ['criterion_met', 'met', filters.criterion_met],
    ['criterion_not_met', 'not_met', filters.criterion_not_met],
  ] as const) {
    if (code === undefined) continue;
    if (filters.any_strength && !code.includes('_')) {
      // In SQLite's binary collation, the character immediately after "_" is "`".
      const bounds = [direction, code, direction, `${code}_`, `${code}\``];
      const matchingCriteria = `
        SELECT code, uuid FROM variant_criterion WHERE direction = ? AND code = ?
        UNION ALL
        SELECT code, uuid FROM variant_criterion WHERE direction = ? AND code >= ? AND code < ?
      `;
      const matched = view.db
        .prepare(`SELECT DISTINCT code FROM (${matchingCriteria}) ORDER BY code`)
        .all(...bounds);
      const codes = matched.map((row) => z.string().parse(row.code));
      if (codes.length) notices.push(`${name} ${code} matched these codes: ${codes.join(', ')}.`);
      clauses.push({
        name,
        sql: `uuid IN (SELECT uuid FROM (${matchingCriteria}))`,
        bindings: bounds,
      });
    } else {
      clauses.push({
        name,
        sql: 'uuid IN (SELECT uuid FROM variant_criterion WHERE direction = ? AND code = ?)',
        bindings: [direction, code],
      });
    }
  }
  for (const name of ['rsid', 'gnomad_id'] as const) {
    const ids = resolution?.[name];
    if (ids)
      clauses.push({
        name,
        sql: 'caid IN (SELECT value FROM json_each(?))',
        bindings: [JSON.stringify(ids)],
      });
  }
  switch (resolution?.resolved_via) {
    case 'mirror_hgvs':
      if (filters.hgvs)
        clauses.push({
          name: 'hgvs',
          sql: 'uuid IN (SELECT uuid FROM variant_hgvs WHERE hgvs = ?)',
          bindings: [filters.hgvs],
        });
      break;
    case 'allele_registry':
      clauses.push({ name: 'hgvs', sql: 'caid = ?', bindings: [resolution.caid] });
      break;
    case 'allele_registry_protein':
      // One bound JSON array avoids SQLite's variable limit for larger link sets.
      clauses.push({
        name: 'hgvs',
        sql: 'clinvar_id IN (SELECT value FROM json_each(?))',
        bindings: [JSON.stringify(resolution.clinvar_variation_ids)],
      });
      notices.push(
        'Matches are nucleotide classifications linked by ClinVar to the protein change.',
      );
      break;
    case 'unresolved':
      clauses.push({ name: 'hgvs', sql: '0', bindings: [] });
  }
  if (filters.exclude_retracted)
    clauses.push({ name: 'exclude_retracted', sql: 'retracted IS NOT 1', bindings: [] });
  const { total: count, misses: emptyFilters } = countCuration(
    view.db,
    'variant_classification',
    clauses,
  );
  const paged = [...clauses];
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
    paged.push({
      name: 'cursor',
      sql: 'sort_date <= ? AND (sort_date < ? OR uuid > ?)',
      bindings: [date, date, uuid],
    });
  }
  const pageWhere = predicateWhere(paged);
  const rows = view.db
    .prepare(
      `SELECT uuid, sort_date, record FROM variant_classification ${pageWhere.sql} ORDER BY sort_date DESC, uuid LIMIT ?`,
    )
    .all(...pageWhere.bindings, window.limit + 1);
  const hasMore = rows.length > window.limit;
  const last = hasMore ? rows[window.limit - 1] : undefined;
  const items = rows.slice(0, window.limit).map(({ record }) => {
    const { hgvs, interpretation_summary, pmids, disease_id_anomaly, ...header } = decode(
      variantRecord,
      record,
    );
    if (disease_id_anomaly !== undefined)
      notices.push(
        `classifications lists ${JSON.stringify(disease_id_anomaly)} as the disease ID for ${header.uuid}. It is not a valid MONDO ID, so mondo_id is null for that classification.`,
      );
    return {
      ...header,
      ...(filters.fields.includes('hgvs') && { hgvs }),
      ...(filters.fields.includes('interpretation_summary') && { interpretation_summary }),
      ...(filters.fields.includes('pmids') && { pmids }),
    };
  });
  if (count === 0) {
    for (const name of ['rsid', 'gnomad_id'] as const) {
      const ids = resolution?.[name];
      if (!ids) continue;
      if (!ids.length) notices.push(`The Allele Registry returned no mapping for ${name}.`);
      else if (emptyFilters.includes(name))
        notices.push(`No mirrored classifications match the CAids returned for ${name}.`);
      if (name === 'gnomad_id')
        notices.push('Check that the gnomAD v4 ID uses GRCh38 coordinates.');
    }
    if (panel?.notice) notices.push(panel.notice);
    if (emptyFilters.includes('gene'))
      notices.push(
        'The current Evidence Repository snapshot has no classifications for the selected gene.',
      );
    notices.push(
      emptyFilters.length
        ? `Filters with no matches: ${emptyFilters.join(', ')}.`
        : 'The selected filters have no matches in combination.',
    );
    if (emptyFilters.includes('criterion_met') || emptyFilters.includes('criterion_not_met')) {
      notices.push('Call clingen_list_reference with topic criterion_codes for observed codes.');
    }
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
        'Call clingen_get_variant_classifications with a returned UUID to read its live evidence and version history.',
    }),
    ...sourceMeta(view, classificationsSources),
  };
}
