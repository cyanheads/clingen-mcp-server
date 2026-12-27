/** @fileoverview Search ClinGen dosage curations, look up genes or intersect a CNV interval. */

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
  type Predicate,
  paginationInput,
  paginationOutput,
} from '../../../tracks/curation-query.js';
import {
  dosageAnomalyNotices,
  dosageSources,
  readContainingRegions,
  readDosageRecord,
  readUnmappedCurations,
} from '../../../tracks/dosage/dosage.js';
import {
  containingRegions,
  type DosageLocation,
  dosageAssemblies,
  dosageChromosome,
  dosageLocation,
  dosageRow,
  unmappedCuration,
} from '../../../tracks/dosage/dosage-record.js';
import { dosageCode, dosageScores } from '../../../tracks/dosage/dosage-scores.js';

const name = 'clingen_get_dosage_sensitivity';
const mode = z.enum(['gene', 'interval', 'search']);
const iscaId = /^ISCA-\d+$/i;
const searchSelectors = {
  region: optionalText.describe(
    'Search mode only. Exact ISCA ID or all words in a region name, ignoring case. Restricts matches to regions.',
  ),
  evaluated_since: z.iso
    .date()
    .optional()
    .describe(
      'Search mode only. Earliest evaluation date for the top-level score pair, inclusive from midnight UTC (YYYY-MM-DD).',
    ),
};
const assemblyChoice = z.enum(dosageAssemblies);
const position = z.number().int().positive();
const locationOverlap = dosageLocation
  .extend({
    bases: position.describe('Number of overlapping bases, counting both endpoints.'),
    extent: z
      .enum(['complete', 'partial'])
      .describe('Whether the query contains the entire published location.'),
  })
  .describe('One published location and the extent of its overlap with the query.');
const outputFilters = z.object({
  mode: mode.describe('Gene lookup, interval overlap or dosage search.'),
  ...searchSelectors,
  genes: z.array(z.string()).optional().describe('Normalized gene filters.'),
  gene_resolutions: geneResolutions,
  assembly: assemblyChoice.describe('Reference assembly used for coordinates.'),
  chromosome: z.string().optional().describe('Normalized chromosome with chr prefix.'),
  start: position.optional().describe('First base, 1-based inclusive.'),
  end: position.optional().describe('Last base, 1-based inclusive.'),
  hi_code: z.string().optional().describe('Exact categorical haploinsufficiency score.'),
  ts_code: z.string().optional().describe('Exact categorical triplosensitivity score.'),
});

function invalidFilter(message: string): never {
  throw validationError(message, { reason: 'invalid_filter' });
}

function scoreFilter(field: 'hi_code' | 'ts_code', raw: string | undefined) {
  if (raw === undefined) return;
  const code = dosageCode(raw);
  if (!dosageScores.some((score) => score.code === code))
    invalidFilter(
      `Use one of these codes for ${field}: ${dosageScores.map((score) => score.code).join(', ')}.`,
    );
  return code;
}

/** Query side of the dosage-sensitivity MCP tool. */
export const getDosageSensitivityTool = tool(name, {
  description:
    'Look up genes, intersect a 1-based inclusive GRCh37 or GRCh38 interval, or search ClinGen dosage curations by region, score or evaluation date. Filters combine with AND. Both scores must occur in the same source assertion. See clingen_list_reference topic dosage_scores for codes.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  input: z.strictObject({
    mode: mode.describe(
      'Use gene for a gene batch, interval for mapped overlaps or search with at least one of region, hi_code, ts_code or evaluated_since. Search includes unmapped genes and regions.',
    ),
    ...searchSelectors,
    genes: z
      .array(z.string())
      .min(1)
      .optional()
      .describe(
        'HGNC symbols or IDs in gene mode. Malformed entries are identified and skipped when a usable entry remains.',
      ),
    assembly: assemblyChoice
      .optional()
      .describe('Coordinate assembly. Required in interval mode. Defaults to GRCh38 otherwise.'),
    chromosome: optionalText.describe(
      'Human chromosome in interval mode, with or without chr prefix.',
    ),
    start: position.optional().describe('Interval start, 1-based inclusive.'),
    end: position.optional().describe('Interval end, 1-based inclusive.'),
    hi_code: optionalText.describe('Exact categorical HI score such as 3, 30, 40 or -1.'),
    ts_code: optionalText.describe('Exact categorical TS score such as 3, 30, 40 or -1.'),
    ...paginationInput,
  }),
  output: z.object({
    items: z
      .array(
        dosageRow
          .extend({
            containing_regions: containingRegions
              .optional()
              .describe(
                'Gene mode only. Curated regions that fully contain a gene location, or null if the gene lacks a mapped location or a coordinate feed is unavailable.',
              ),
            overlap: z
              .array(locationOverlap)
              .optional()
              .describe(
                'Interval mode only. Each matching published location and its overlap with the query.',
              ),
          })
          .describe('One curated entity with the enrichment for the selected mode.'),
      )
      .describe('Matching curated genes and regions with locations and dosage evidence.'),
    unmapped_curations: z
      .array(unmappedCuration)
      .optional()
      .describe(
        'Interval mode only. Available assembly-wide curations without locations and with HI or TS grade 2 or 3. The list is independent of the query interval and score filters.',
      ),
    filters: outputFilters.describe('The effective dosage filters.'),
    ...paginationOutput,
    coverage_complete: z
      .boolean()
      .describe(
        'Whether all required membership sources are available and, in interval mode, every curated entity has coordinates on the selected assembly.',
      ),
    ...metadataShape,
  }),
  errors: [
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Mode selectors, coordinates, or dosage score codes are invalid.',
      recovery:
        'Use gene mode with HGNC symbols or IDs, interval mode with an assembly, chromosome and ascending coordinates, or search mode with a region, evaluation date or score. Call clingen_list_reference with topic dosage_scores for valid scores.',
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
      when: 'The selected dosage scope has no published snapshot.',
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
    const hi = scoreFilter('hi_code', input.hi_code);
    const ts = scoreFilter('ts_code', input.ts_code);
    const { evaluated_since, start, end } = input;
    const region =
      input.region && iscaId.test(input.region) ? input.region.toUpperCase() : input.region;
    const interval = input.mode === 'interval';
    const search = input.mode === 'search';
    if (input.mode !== 'gene' && input.genes)
      invalidFilter('The genes selector belongs to gene mode.');
    if (!interval) {
      const fields = (['chromosome', 'start', 'end'] as const).filter(
        (field) => input[field] !== undefined,
      );
      if (fields.length) invalidFilter(`Use ${fields.join(', ')} in interval mode.`);
    }
    if (!search && (region || evaluated_since))
      invalidFilter('Use region and evaluated_since in search mode.');
    if (search && !region && !evaluated_since && !hi && !ts)
      invalidFilter('Search mode requires region, evaluated_since, hi_code or ts_code.');
    return readView((view) => {
      const assembly = input.assembly ?? 'GRCh38';
      const chromosome = input.chromosome
        ? (dosageChromosome(input.chromosome) ?? undefined)
        : undefined;
      const genes =
        input.mode === 'gene' && input.genes ? geneSelectors(view, input.genes) : undefined;
      const [geneSource, regionSource, webSource, mondoSource] = dosageSources(assembly);
      const membership = region
        ? [regionSource]
        : input.mode === 'gene'
          ? [geneSource, webSource]
          : [geneSource, regionSource, webSource];
      const predicates: Predicate[] = [
        { name: 'assembly', sql: 'assembly = ?', bindings: [assembly] },
      ];
      let coordinates: DosageLocation | undefined;
      if (interval) {
        if (!input.assembly) invalidFilter('Interval mode requires assembly (GRCh37 or GRCh38).');
        if (!chromosome) {
          const problem = input.chromosome
            ? `Unsupported chromosome "${input.chromosome}".`
            : 'Interval mode requires chromosome.';
          invalidFilter(`${problem} Use 1–22, X, Y, M or MT, with an optional chr prefix.`);
        }
        if (start === undefined) invalidFilter('Interval mode requires start (1-based inclusive).');
        if (end === undefined) invalidFilter('Interval mode requires end (1-based inclusive).');
        if (start > end) invalidFilter('Interval start must not exceed end.');
        coordinates = { chromosome, start, end };
        predicates.push({
          name: 'interval',
          sql: `(kind, entity_id) IN (SELECT loc.kind, loc.entity_id FROM dosage_location loc
            WHERE loc.assembly = ? AND loc.chromosome = ? AND loc.start <= ? AND loc.end >= ?)`,
          bindings: [assembly, chromosome, end, start],
        });
      } else if (search) {
        if (region) {
          predicates.push(
            iscaId.test(region)
              ? { name: 'region', sql: "kind = 'region' AND entity_id = ?", bindings: [region] }
              : {
                  name: 'region',
                  sql: `kind = 'region' AND entity_id IN (
                SELECT entity_id FROM dosage_region_names WHERE assembly = ? AND region_name MATCH ?)`,
                  bindings: [assembly, ftsTokens(region)],
                },
          );
        }
        if (evaluated_since)
          predicates.push({
            name: 'evaluated_since',
            sql: 'evaluated_ms >= ?',
            bindings: [Date.parse(evaluated_since)],
          });
      } else {
        if (!genes) invalidFilter('Gene mode requires genes.');
        const terms: string[] = [];
        if (genes.ids.length) terms.push(`hgnc_id IN (${genes.ids.map(() => '?').join(',')})`);
        if (genes.symbols.length)
          terms.push(`entity_id IN (SELECT ds.entity_id FROM dosage_symbol ds WHERE ds.assembly = ?
          AND ds.symbol IN (${genes.symbols.map(() => '?').join(',')}))`);
        predicates.push({
          name: 'genes',
          sql: `kind = 'gene' AND (${terms.join(' OR ') || '0'})`,
          bindings: [...genes.ids, ...(genes.symbols.length ? [assembly, ...genes.symbols] : [])],
        });
      }
      const scoreSql = [...(hi ? ['a.hi_code = ?'] : []), ...(ts ? ['a.ts_code = ?'] : [])];
      if (scoreSql.length)
        predicates.push({
          name: [...(hi ? ['hi_code'] : []), ...(ts ? ['ts_code'] : [])].join(', '),
          sql: `EXISTS (SELECT 1 FROM dosage_assertion a WHERE a.assembly = d.assembly AND a.kind = d.kind
          AND a.entity_id = d.entity_id AND ${scoreSql.join(' AND ')})`,
          bindings: [...(hi ? [hi] : []), ...(ts ? [ts] : [])],
        });
      if (!membership.some((id) => view.ready([id]))) {
        throw mirrorUnavailable(view, 'No ClinGen dosage snapshot is published for this scope.');
      }
      const sources = [geneSource, regionSource, webSource, mondoSource, 'hgnc'] as const;
      const filters = {
        mode: input.mode,
        assembly,
        genes: genes?.genes,
        region,
        evaluated_since,
        chromosome,
        start,
        end,
        hi_code: hi,
        ts_code: ts,
      };
      const page = pageWindow(input, {
        defaultLimit: 25,
        maxLimit: 500,
        filters,
        generation: view.generation(sources),
        tool: name,
        keyTypes: ['string', 'string'],
      });
      const from = 'dosage_entity d';
      const { total, where } = countCuration(view.db, from, predicates);
      const rows = view.db
        .prepare(`SELECT kind, entity_id, record_json FROM ${from} ${where.sql}
        ${page.after ? 'AND (kind, entity_id) > (?, ?)' : ''} ORDER BY kind, entity_id LIMIT ?`)
        .all(...where.bindings, ...(page.after ?? []), page.limit + 1);
      const hasMore = rows.length > page.limit;
      const last = rows[page.limit - 1];
      const pageRows = rows.slice(0, page.limit).map((row) => ({
        entityId: z.string().parse(row.entity_id),
        record: readDosageRecord(row),
      }));
      const containing =
        genes && view.ready([geneSource, regionSource])
          ? readContainingRegions(
              view.db,
              assembly,
              pageRows.flatMap(({ entityId, record }) => (record.locations ? [entityId] : [])),
            )
          : null;
      const unmappedCurations = interval ? readUnmappedCurations(view.db, assembly) : undefined;
      const sourcesReady = view.ready(genes ? [...membership, 'hgnc'] : membership);
      const unmapped =
        interval &&
        ((unmappedCurations?.length ?? 0) > 0 ||
          view.db
            .prepare(
              `SELECT 1 FROM dosage_entity d WHERE d.assembly = ?
            AND NOT EXISTS (
              SELECT 1 FROM dosage_location l
              WHERE l.assembly = d.assembly AND l.kind = d.kind AND l.entity_id = d.entity_id
            ) LIMIT 1`,
            )
            .get(assembly) !== undefined);
      const diagnostics = genes
        ? geneDiagnostics(view.db, genes, sourcesReady, {
            sql: `CASE WHEN substr(wanted.value, 1, 5) = 'HGNC:' THEN EXISTS (
              SELECT 1 FROM dosage_entity WHERE assembly = ? AND hgnc_id = wanted.value AND kind = 'gene'
            ) ELSE EXISTS (
              SELECT 1 FROM dosage_symbol WHERE assembly = ? AND symbol = lower(wanted.value)
            ) END`,
            bindings: [assembly, assembly],
          })
        : undefined;
      const notices = [...page.notices, ...(diagnostics?.notices ?? [])];
      if (
        diagnostics?.details.some(
          ({ input, status }) =>
            (status === 'unmatched' || status === 'coverage_incomplete') &&
            iscaId.test(input.trim()),
        )
      )
        notices.push('For an ISCA ID, use mode "search" with the region selector.');
      if (!sourcesReady)
        notices.push(
          'Dosage coverage is partial. Counts reflect the available membership sources.',
        );
      if (unmapped)
        notices.push(
          'Dosage interval coverage is partial. Some ClinGen curations lack coordinates on this assembly and were skipped.',
        );
      notices.push(...rows.slice(0, page.limit).flatMap(dosageAnomalyNotices));
      if (!total) {
        const beforeScores = scoreSql.length
          ? countCuration(view.db, from, predicates.slice(0, -1)).total
          : 0;
        if (search)
          notices.push(
            beforeScores
              ? 'No single source assertion matches the requested scores in this dosage search.'
              : 'No curations matched this dosage search in the available sources. Check the region or broaden the evaluation date range.',
          );
        else if (beforeScores)
          notices.push(
            `Curations match the ${interval ? 'interval' : 'gene'} selector. The requested ${[hi && 'hi_code', ts && 'ts_code'].filter(Boolean).join(' and ')} values do not occur in any single matching source assertion.`,
          );
        else if (interval) {
          notices.push(
            'No mapped ClinGen dosage curation in the available assembly sources matched. The dosage effect remains unknown.',
            'Check the assembly, broaden the interval, or call clingen_list_reference for score codes.',
          );
        } else {
          notices.push(
            'The selected genes have no matching records in the available dosage sources. Check the gene identifiers or call clingen_list_reference for score codes.',
          );
        }
      }
      return {
        items: pageRows.map(({ entityId, record }) => {
          if (search) return record;
          if (!coordinates)
            return {
              ...record,
              containing_regions:
                containing && record.locations ? (containing.get(entityId) ?? []) : null,
            };
          const query = coordinates;
          const overlap = (record.locations ?? []).flatMap((location) => {
            if (location.chromosome !== query.chromosome) return [];
            const first = Math.max(query.start, location.start);
            const last = Math.min(query.end, location.end);
            if (first > last) return [];
            return [
              {
                ...location,
                bases: last - first + 1,
                extent:
                  first === location.start && last === location.end
                    ? ('complete' as const)
                    : ('partial' as const),
              },
            ];
          });
          return { ...record, overlap };
        }),
        unmapped_curations: unmappedCurations,
        filters: { ...filters, gene_resolutions: diagnostics?.details },
        total,
        limit: page.limit,
        has_more: hasMore,
        next_cursor:
          hasMore && last
            ? page.nextCursor([z.string().parse(last.kind), z.string().parse(last.entity_id)])
            : null,
        coverage_complete: sourcesReady && !unmapped,
        notices,
        ...sourceMeta(view, sources),
      };
    });
  },
});
