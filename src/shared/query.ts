/** src/shared/query.ts — common result provenance, literal name searches and keyset cursors. */
import { createHash } from 'node:crypto';
import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { ReadView, SourceId } from '../store/contracts.js';

export const optionalText = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim() || undefined : value),
  z.string().optional(),
);

export const attribution =
  'Clinical Genome Resource (ClinGen), CC0 1.0. Source access dates appear in sources. Gene identifiers and synonyms are from HGNC, CC0.';
export const disclaimer =
  'ClinGen information is not intended for direct diagnostic use or medical decision-making without review by a genetics professional.';

export const metadataShape = {
  sources: z
    .array(
      z
        .object({
          id: z.string().describe('Stable bulk source identifier.'),
          url: z.string().describe('Official bulk download URL.'),
          generation: z.number().nullable().describe('Active local snapshot generation.'),
          sha256: z.string().nullable().describe('Active source content digest.'),
          count: z.number().nullable().describe('Rows in the accepted source.'),
          accessed_at: z
            .string()
            .nullable()
            .describe('Time the active source contents were retrieved.'),
          checked_at: z.string().nullable().describe('Most recent refresh attempt.'),
          publisher_date: z
            .string()
            .nullable()
            .describe('Date supplied by the upstream publisher.'),
          last_successful_check: z
            .string()
            .nullable()
            .describe('Most recent successful freshness check.'),
          failure: z
            .enum(['download_failed', 'invalid_snapshot'])
            .nullable()
            .describe('Failure category of the most recent refresh, if any.'),
          status: z
            .enum(['ready', 'stale', 'unavailable'])
            .describe('Availability and freshness of the active source.'),
        })
        .describe('One upstream file and its active local snapshot.'),
    )
    .describe('Active input snapshots, source row counts, access dates, and refresh status.'),
  attribution: z.string().describe('Data source and license.'),
  disclaimer: z.string().describe('ClinGen clinical-use statement.'),
};

/** Returns freshness and attribution for just the sources consulted in this read. */
export function sourceMeta(view: ReadView, ids?: readonly SourceId[]) {
  const staleBefore = Date.now() - 2 * 24 * 60 * 60 * 1000;
  const sources = view.sources(ids).map((source) => {
    const status =
      source.generation === null
        ? ('unavailable' as const)
        : source.failure ||
            !source.last_successful_check ||
            Date.parse(source.last_successful_check) < staleBefore
          ? ('stale' as const)
          : ('ready' as const);
    return { ...source, status };
  });
  return { sources, attribution, disclaimer };
}

/** Quotes caller tokens as literals in FTS5's expression language. */
export function ftsTokens(value: string): string {
  const tokens = value.match(/[\p{L}\p{M}\p{N}]+/gu);
  if (!tokens)
    throw validationError('The name filter needs at least one letter or number.', {
      reason: 'invalid_filter',
    });
  return tokens.map((token) => `"${token}"`).join(' AND ');
}

interface PageOptions {
  defaultLimit: number;
  filters: unknown;
  generation: string;
  keyTypes: readonly ('string' | 'number')[];
  legacyFilters?: unknown;
  legacyGeneration?: string | undefined;
  maxLimit: number;
  tool: string;
}

const cursorSchema = z.tuple([
  z.literal(1),
  z.string(),
  z.array(z.union([z.string(), z.number().finite()])),
]);

/** Binds a continuation to effective selectors and active data. Every decoded value remains a SQL parameter. */
export function pageWindow(
  input: { limit?: number | undefined; cursor?: string | undefined },
  options: PageOptions,
) {
  const requested = input.limit ?? options.defaultLimit;
  if (!Number.isSafeInteger(requested) || requested < 1)
    throw validationError('Use a positive integer page size.', { reason: 'invalid_filter' });
  const limit = Math.min(options.maxLimit, requested);
  const notices =
    requested > limit
      ? [`Requested ${requested} rows. This tool returns at most ${limit} per page.`]
      : [];
  const bind = (filters: unknown, generation: string) =>
    createHash('sha256')
      .update(JSON.stringify([options.tool, filters, generation]))
      .digest('base64url');
  const signature = bind(options.filters, options.generation);
  let after: (string | number)[] | null = null;
  if (input.cursor) {
    try {
      const bytes = Buffer.from(input.cursor, 'base64url');
      if (bytes.toString('base64url') !== input.cursor) throw new Error('Invalid encoding');
      const [, bound, keys] = cursorSchema.parse(JSON.parse(bytes.toString('utf8')));
      if (
        (bound !== signature &&
          ((options.legacyFilters === undefined && options.legacyGeneration === undefined) ||
            bound !==
              bind(
                options.legacyFilters ?? options.filters,
                options.legacyGeneration ?? options.generation,
              ))) ||
        keys.length !== options.keyTypes.length ||
        keys.some((k, i) => typeof k !== options.keyTypes[i])
      ) {
        throw new Error('Invalid cursor context or key');
      }
      after = keys;
    } catch (cause) {
      throw validationError(
        'Repeat the search without a cursor to start a new page sequence.',
        { reason: 'invalid_cursor' },
        { cause },
      );
    }
  }
  return {
    limit,
    after,
    notices,
    nextCursor(keys: readonly (string | number)[]) {
      return Buffer.from(JSON.stringify([1, signature, keys])).toString('base64url');
    },
  };
}
