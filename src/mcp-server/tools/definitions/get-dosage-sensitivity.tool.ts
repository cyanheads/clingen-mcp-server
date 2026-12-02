/** @fileoverview Read ClinGen gene dosage or intersect an assembly-specific CNV interval. */

import { tool, z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { metadataShape, optionalText, pageWindow, sourceMeta } from '../../../shared/query.js';
import { readView } from '../../../store/mirror-store.js';
import {
  countCuration,
  geneSelectors,
  type Predicate,
  paginationInput,
  paginationOutput,
} from '../../../tracks/curation-query.js';
import { dosageSources, readDosageRecord } from '../../../tracks/dosage/dosage.js';
import {
  dosageAssemblies,
  dosageChromosome,
  dosageRow,
} from '../../../tracks/dosage/dosage-record.js';
import { dosageCode, dosageScores } from '../../../tracks/dosage/dosage-scores.js';

const name = 'clingen_get_dosage_sensitivity';
const mode = z.enum(['gene', 'interval']);
const assemblyChoice = z.enum(dosageAssemblies);
const position = z.number().int().positive();
const outputFilters = z.object({
  mode: mode.describe('Gene lookup or interval overlap.'),
  genes: z.array(z.string()).optional().describe('Normalized gene filters.'),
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
    'Find ClinGen dosage curations by gene or intersect a 1-based inclusive GRCh37 or GRCh38 interval with curated genes and regions. Filter by haploinsufficiency or triplosensitivity score using codes from clingen_list_reference with topic dosage_scores.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  input: z.strictObject({
    mode: mode.describe('Use gene for a gene batch, or interval to intersect mapped curations.'),
    genes: z.array(z.string()).min(1).optional().describe('HGNC symbols or IDs in gene mode.'),
    assembly: assemblyChoice
      .optional()
      .describe(
        'Coordinate assembly. Defaults to GRCh38 in gene mode and is required in interval mode.',
      ),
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
      .array(dosageRow)
      .describe('Matching curated genes and regions with locations and dosage evidence.'),
    filters: outputFilters.describe('The effective gene or interval filters.'),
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
        'Use gene mode with HGNC symbols or IDs, or interval mode with an assembly, chromosome and ascending coordinates. Call clingen_list_reference with topic dosage_scores for valid scores.',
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
    return readView((view) => {
      const assembly = input.assembly ?? 'GRCh38';
      const chromosome = input.chromosome
        ? (dosageChromosome(input.chromosome) ?? undefined)
        : undefined;
      const { start, end } = input;
      const genes = input.genes ? geneSelectors(view, input.genes) : undefined;
      const [geneSource, regionSource, webSource, mondoSource] = dosageSources(assembly);
      const interval = input.mode === 'interval';
      const membership = interval ? [geneSource, regionSource] : [geneSource, webSource];
      const predicates: Predicate[] = [
        { name: 'assembly', sql: 'assembly = ?', bindings: [assembly] },
      ];
      if (interval) {
        if (
          genes ||
          !input.assembly ||
          !chromosome ||
          start === undefined ||
          end === undefined ||
          start > end
        ) {
          invalidFilter(
            'Supply an assembly, chromosome and ascending 1-based inclusive interval in interval mode.',
          );
        }
        predicates.push({
          name: 'interval',
          sql: `(kind, entity_id) IN (SELECT loc.kind, loc.entity_id FROM dosage_location loc
            WHERE loc.assembly = ? AND loc.chromosome = ? AND loc.start <= ? AND loc.end >= ?)`,
          bindings: [assembly, chromosome, end, start],
        });
      } else {
        if (!genes || input.chromosome || start !== undefined || end !== undefined) {
          invalidFilter('Supply a gene batch without interval coordinates in gene mode.');
        }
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
        throw serviceUnavailable('No ClinGen dosage snapshot is published for this scope.', {
          reason: 'mirror_unavailable',
        });
      }
      const sources = [
        ...membership,
        ...(interval ? [webSource] : []),
        mondoSource,
        'hgnc',
      ] as const;
      const filters = {
        mode: input.mode,
        assembly,
        genes: genes?.genes,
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
      const sourcesReady = view.ready([...membership, interval ? webSource : 'hgnc']);
      const unmapped =
        interval &&
        view.db
          .prepare(
            `SELECT 1 FROM dosage_entity d WHERE d.assembly = ?
            AND NOT EXISTS (
              SELECT 1 FROM dosage_location l
              WHERE l.assembly = d.assembly AND l.kind = d.kind AND l.entity_id = d.entity_id
            ) LIMIT 1`,
          )
          .get(assembly) !== undefined;
      const notices = [...page.notices, ...(genes?.notices ?? [])];
      if (!sourcesReady)
        notices.push(
          'Dosage coverage is partial. Counts reflect the available membership sources.',
        );
      if (unmapped)
        notices.push(
          'Dosage interval coverage is partial. Some ClinGen curations lack coordinates on this assembly and were skipped.',
        );
      if (!total) {
        const beforeScores = scoreSql.length
          ? countCuration(view.db, from, predicates.slice(0, -1)).total
          : 0;
        if (beforeScores)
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
        items: rows.slice(0, page.limit).map(readDosageRecord),
        filters,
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
