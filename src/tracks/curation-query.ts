/** @fileoverview Shared predicate construction for ClinGen validity, dosage and variant reads. */

import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { ReadView, SqlDb } from '../store/contracts.js';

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

/** Normalize gene selectors, keeping unknown symbols available to the source-symbol indexes. */
export function geneSelectors(view: ReadView, inputs: string[]) {
  const genes = inputs.map((value) => {
    const gene = value.trim().toUpperCase();
    if (/^(?:HGNC:)?\d+$/.test(gene)) return gene.replace(/^(?:HGNC:)?0*(\d+)$/, 'HGNC:$1');
    if (!/^[A-Z][A-Z0-9._@-]*$/.test(gene))
      throw validationError('Provide an HGNC symbol or ID.', { reason: 'invalid_filter' });
    return gene;
  });
  const resolved = view.resolveGenes(genes);
  const ids = new Set<string>();
  const symbols = new Set<string>();
  const notices: string[] = [];
  for (const [index, gene] of genes.entries()) {
    const match = resolved[index];
    if (match && 'candidates' in match) {
      notices.push(
        `Ambiguous gene symbol ${gene}. Retry by HGNC ID: ${match.candidates.join(', ')}.`,
      );
    } else if (gene.startsWith('HGNC:')) ids.add(gene);
    else if (match) ids.add(match.id);
    else symbols.add(gene.toLowerCase());
  }
  return { genes, ids: [...ids], symbols: [...symbols], notices };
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
