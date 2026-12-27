/** @fileoverview Shared predicate construction for ClinGen validity, dosage and variant reads. */

import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { GeneIdentity, ReadView, SqlDb } from '../store/contracts.js';

export const paginationInput = {
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Rows per page. Defaults to 25 and clamps at 500.'),
  cursor: z.string().min(1).optional().describe('Opaque continuation from the previous page.'),
};

export const paginationOutput = {
  total: z
    .number()
    .int()
    .describe('Number of entities that match in the available source snapshots.'),
  limit: z.number().int().describe('Effective page size.'),
  has_more: z.boolean().describe('Whether the current snapshot has another matching page.'),
  next_cursor: z
    .string()
    .nullable()
    .describe('Continuation for the same filters and source snapshot.'),
  notices: z.array(z.string()).describe('Coverage, result, and paging guidance.'),
  coverage_complete: z
    .boolean()
    .describe('Whether every membership source needed for this search is available.'),
};

/** A bound filter fragment and its user-facing name. */
export type Predicate = { name: string; sql: string; bindings: (string | number)[] };

/** Keep name tokens distinct from identifiers, including the extra OMIM lookup on actionability. */
export function normalizeMondoAlias(
  input: string | undefined,
  selector: 'disease' | 'condition' | 'actionability',
): string | undefined {
  if (!input) return;
  const mondo =
    /^(?:MONDO(?:\s*[:_-]\s*|\s+)|https?:\/\/purl\.obolibrary\.org\/obo\/MONDO_)?(\d{7})$/i.exec(
      input,
    );
  if (mondo) return `MONDO:${mondo[1]}`;
  const action = selector === 'actionability';
  if (action) {
    const omim = /^(?:OMIM(?:\s*[:_-]\s*|\s+))?(\d{6})$/i.exec(input);
    if (omim) return `OMIM:${omim[1]}`;
  }
  if (
    /^\d{6,}$/.test(input) ||
    (action && /^\d+$/.test(input)) ||
    /^(?:MONDO|O?MIM|ORPHA(?:NET)?|DOID|UMLS|MEDGEN|GARD)(?:\s*[:_]|[-\s]*[a-z]*\d+$)/i.test(
      input,
    ) ||
    /^https?:\/\/purl\.obolibrary\.org\/obo\//i.test(input)
  ) {
    const field = selector === 'disease' ? selector : 'condition';
    throw validationError(
      `For ${field}, use disease words or seven MONDO digits alone, with MONDO:, MONDO_, MONDO- or MONDO and a space, or in an OBO PURL.${action ? ' A six-digit OMIM ID is also accepted.' : ''}`,
      { reason: 'invalid_filter' },
    );
  }
  return action ? input : input.toLowerCase();
}

/** Retain the ordered ID list while exposing the corresponding approved symbols. */
export function geneChoices(choices: readonly GeneIdentity[]) {
  return {
    candidates: choices.map(({ id }) => id),
    candidate_details: choices.map(({ id, symbol }) => ({ hgnc_id: id, symbol })),
  };
}

/** Name the choices in hints a caller can use without another lookup. */
export function geneChoicesText(choices: readonly GeneIdentity[]) {
  return choices.map(({ id, symbol }) => `${symbol} (${id})`).join(', ');
}

/** Resolve each supplied selector independently of curation filters and paging. */
export const geneResolutions = z
  .array(
    z
      .object({
        input: z.string().describe('Gene identifier supplied for this position in the batch.'),
        status: z
          .enum(['resolved', 'ambiguous', 'source_match', 'unmatched', 'coverage_incomplete'])
          .describe(
            'Unique or ambiguous HGNC identity, a ClinGen-only match, no match, or a miss with incomplete source coverage.',
          ),
        hgnc_id: z.string().nullable().describe('Unique HGNC identifier if resolved.'),
        symbol: z.string().nullable().describe('Approved HGNC symbol if resolved.'),
      })
      .describe('Resolution of one gene selector.'),
  )
  .optional()
  .describe('Gene selector resolutions in input order, including duplicate inputs.');

/** Normalize gene selectors, keeping unknown symbols available to the source-symbol indexes. */
export function geneSelectors(view: ReadView, inputs: string[]) {
  const normalized = inputs.map((input) => {
    const value = input.trim().toUpperCase();
    const id = /^(?:HGNC:)?(\d+)$/.exec(value)?.[1];
    return id ? `HGNC:${id.replace(/^0+(?=\d)/, '')}` : value;
  });
  const resolved = view.resolveGenes(normalized);
  const genes: string[] = [];
  const ids = new Set<string>();
  const symbols = new Set<string>();
  const unresolved = new Set<string>();
  const notices: string[] = [];
  const skipped: string[] = [];
  const selected = inputs.map((input, index) => {
    const gene = normalized[index];
    const match = resolved[index];
    // Some approved historical aliases contain punctuation outside the symbol grammar.
    if (!gene || (!match && !/^(?:HGNC:\d+|[A-Z][A-Z0-9._@-]*)$/.test(gene))) {
      skipped.push(JSON.stringify(input));
      return { input, gene: null };
    }
    genes.push(gene);
    if (match === null) unresolved.add(gene);
    if (match && 'candidates' in match) {
      notices.push(
        `Ambiguous gene symbol ${gene}. Retry by HGNC ID: ${geneChoicesText(match.candidates)}.`,
      );
    } else if (gene.startsWith('HGNC:')) ids.add(gene);
    else if (match) ids.add(match.id);
    else symbols.add(gene.toLowerCase());
    return { input, gene };
  });
  if (skipped.length) {
    const rejected = skipped.join(', ');
    if (!genes.length)
      throw validationError(
        `Provide at least one HGNC symbol or ID. Invalid entries: ${rejected}.`,
        { reason: 'invalid_filter' },
      );
    notices.unshift(`Not HGNC symbols or IDs, skipped: ${rejected}.`);
  }
  return { genes, ids: [...ids], symbols: [...symbols], notices, resolved, selected, unresolved };
}

/** Diagnose unresolved selectors against the tool's indexed ClinGen membership, in one batch. */
export function geneDiagnostics(
  db: SqlDb,
  selection: ReturnType<typeof geneSelectors>,
  complete: boolean,
  sourceMatch: { sql: string; bindings?: string[] },
) {
  const matches = selection.unresolved.size
    ? new Set(
        db
          .prepare(`SELECT wanted.value AS gene FROM json_each(?) wanted WHERE ${sourceMatch.sql}`)
          .all(JSON.stringify([...selection.unresolved]), ...(sourceMatch.bindings ?? []))
          .map((row) => z.string().parse(row.gene)),
      )
    : new Set<string>();
  const misses = selection.unresolved.difference(matches);
  const notices = [...selection.notices];
  if (misses.size) {
    const subject = [...misses].join(', ');
    notices.push(
      complete
        ? `No HGNC gene or ClinGen record matches: ${subject}.`
        : `No match in the available HGNC and ClinGen sources: ${subject}. Source coverage is incomplete.`,
    );
  }
  const missStatus = complete ? 'unmatched' : 'coverage_incomplete';
  const details = selection.selected.map<NonNullable<z.infer<typeof geneResolutions>>[number]>(
    ({ input, gene }, index) => {
      if (gene === null) return { input, status: 'unmatched', hgnc_id: null, symbol: null };
      const match = selection.resolved[index];
      if (match && 'id' in match)
        return { input, status: 'resolved', hgnc_id: match.id, symbol: match.symbol };
      const status = match ? 'ambiguous' : matches.has(gene) ? 'source_match' : missStatus;
      return { input, status, hgnc_id: null, symbol: null };
    },
  );
  return { details, notices };
}

/** Join independent filters without interpolating any caller-controlled data. */
export function predicateWhere(filters: readonly Predicate[]) {
  return {
    sql: filters.length ? `WHERE ${filters.map((filter) => `(${filter.sql})`).join(' AND ')}` : '',
    bindings: filters.flatMap((filter) => filter.bindings),
  };
}

/** Count matches and diagnose which individual filters cannot match. */
export function countCuration(db: SqlDb, from: string, filters: readonly Predicate[]) {
  const where = predicateWhere(filters);
  const total = z
    .number()
    .parse(
      db.prepare(`SELECT count(*) AS total FROM ${from} ${where.sql}`).get(...where.bindings)
        ?.total,
    );
  const misses = total
    ? []
    : filters
        .filter(
          (filter) =>
            !db
              .prepare(`SELECT 1 FROM ${from} WHERE ${filter.sql} LIMIT 1`)
              .get(...filter.bindings),
        )
        .map((filter) => filter.name);
  return { total, misses, where };
}
