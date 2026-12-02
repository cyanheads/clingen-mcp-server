/** src/mcp-server/tools/definitions/get-actionability.tool.ts — search ClinGen intervention scores and consensus. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  ftsTokens,
  metadataShape,
  optionalText,
  pageWindow,
  sourceMeta,
} from '../../../shared/query.js';
import { readView } from '../../../store/mirror-store.js';
import { actionabilitySources } from '../../../tracks/actionability/actionability.js';
import { curationSchema } from '../../../tracks/actionability/curation.js';

const selectors = z.object({
  gene: optionalText.describe('HGNC symbol or HGNC ID.'),
  condition: optionalText.describe('MONDO ID, six-digit OMIM ID, or words in the condition name.'),
  curation_id: optionalText.describe('ClinGen Actionability identifier, such as AC133.'),
  context: z
    .enum(['adult', 'pediatric', 'both'])
    .default('both')
    .describe('Working-group context. Defaults to both Adult and Pediatric.'),
  include_retracted: z
    .boolean()
    .default(false)
    .describe('Include withdrawn curations when true. Defaults to false.'),
});

interface Predicate {
  field: 'curation_id' | 'gene' | 'condition';
  sql: string;
  value: string[];
}

/** Read full curations with all pair-level consensus assertions and scoring groups. */
export const getActionability = tool('clingen_get_actionability', {
  description:
    'Find Adult or Pediatric clinical actionability curations by gene, condition or curation ID. Returns consensus for each subject–disease pair and the panel’s intervention scores.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  input: selectors.extend({
    limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Curations per page, default 10 and maximum 100.'),
    cursor: optionalText.describe('Continuation from the preceding page with the same selectors.'),
  }),
  output: z.object({
    items: z
      .array(curationSchema)
      .describe('Full matching curations in descending release-date order.'),
    filters: selectors.describe('Working groups and selectors used to find matching curations.'),
    total: z
      .number()
      .describe('Number of matching curations across pages in the available contexts.'),
    limit: z.number().describe('Effective maximum curations per page.'),
    has_more: z.boolean().describe('Whether another page is available.'),
    next_cursor: z
      .string()
      .nullable()
      .describe('Continuation for the next page, or null on the last page.'),
    complete: z
      .boolean()
      .describe('Whether all requested summary and consensus sources are available.'),
    notices: z.array(z.string()).describe('Page-size, partial coverage and empty result guidance.'),
    ...metadataShape,
  }),
  errors: [
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A selector is missing or malformed.',
      recovery: 'Supply a gene, condition, or AC curation identifier.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor is invalid or the query or mirror changed.',
      recovery: 'Repeat the search without the cursor.',
    },
    {
      reason: 'mirror_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'No requested working-group summary is available.',
      recovery:
        'Call clingen_list_reference with topic sources. Retry after a summary for the selected context is available.',
    },
    {
      reason: 'mirror_database',
      code: JsonRpcErrorCode.DatabaseError,
      thrownBy: 'service',
      when: 'The local curation data could not be opened or queried.',
      recovery: 'Check the mirror directory and run clingen-mcp-server mirror:verify.',
    },
  ],
  handler(input) {
    const { limit: requested, cursor, ...filters } = input;
    if (!filters.gene && !filters.condition && !filters.curation_id)
      throw validationError('Supply a gene, condition or curation ID.', {
        reason: 'invalid_filter',
      });
    if (filters.curation_id && !/^AC\d+$/i.test(filters.curation_id))
      throw validationError('Use an AC identifier followed by digits.', {
        reason: 'invalid_filter',
      });
    const contexts =
      filters.context === 'both' ? (['adult', 'pediatric'] as const) : [filters.context];
    return readView((view) => {
      const sourceIds = [...new Set(contexts.flatMap((c) => actionabilitySources(c)))];
      if (!contexts.some((c) => view.ready([`actionability_${c}`])))
        throw serviceUnavailable('No requested Actionability summary is available.', {
          reason: 'mirror_unavailable',
        });
      const page = pageWindow(
        { limit: requested, cursor },
        {
          tool: 'actionability',
          filters,
          generation: view.generation(sourceIds),
          defaultLimit: 10,
          maxLimit: 100,
          keyTypes: ['number', 'string', 'string'],
        },
      );
      const common: string[] = [],
        params: (string | number)[] = [];
      if (filters.context !== 'both') {
        common.push('c.context=?');
        params.push(filters.context);
      }
      if (!filters.include_retracted) common.push('c.withdrawn=0');
      const curations: Predicate[] = [];
      if (filters.curation_id) {
        curations.push({
          field: 'curation_id',
          sql: 'c.doc=?',
          value: [filters.curation_id.toUpperCase()],
        });
      }
      const pairs: Predicate[] = [];
      if (filters.gene) {
        const [resolved] = view.resolveGenes([filters.gene]);
        if (resolved && 'candidates' in resolved)
          throw validationError('The gene symbol is ambiguous. Retry with an HGNC ID.', {
            reason: 'invalid_filter',
            candidates: resolved.candidates,
          });
        pairs.push({
          field: 'gene',
          sql: '(p.hgnc=? OR p.gene=?)',
          value: [resolved?.id ?? '', filters.gene],
        });
      }
      if (filters.condition) {
        const cond = filters.condition;
        if (/^MONDO:/i.test(cond) || /^\d{7}$/.test(cond)) {
          if (!/^(?:MONDO:)?\d{7}$/i.test(cond))
            throw validationError('Use MONDO: followed by seven digits.', {
              reason: 'invalid_filter',
            });
          pairs.push({
            field: 'condition',
            sql: 'p.mondo=?',
            value: [`MONDO:${cond.replace(/^MONDO:/i, '')}`],
          });
        } else if (/^OMIM:/i.test(cond) || /^\d+$/.test(cond)) {
          if (!/^(?:OMIM:)?\d{6}$/i.test(cond))
            throw validationError('Use a six-digit OMIM or seven-digit MONDO identifier.', {
              reason: 'invalid_filter',
            });
          pairs.push({
            field: 'condition',
            sql: 'p.omim=?',
            value: [`OMIM:${cond.replace(/^OMIM:/i, '')}`],
          });
        } else {
          const tokens = ftsTokens(cond);
          pairs.push({
            field: 'condition',
            sql: 'p.rowid IN (SELECT rowid FROM action_names WHERE action_names MATCH ?)',
            value: [`title:(${tokens}) OR disease:(${tokens})`],
          });
        }
      }
      const pairPredicate = (selected: Predicate[]) =>
        `EXISTS (SELECT 1 FROM action_pair p WHERE p.context=c.context AND p.doc=c.doc AND ${selected.map(({ sql }) => sql).join(' AND ')})`;
      const where = (sql: string[]) => (sql.length ? `WHERE ${sql.join(' AND ')}` : '');
      const predicates = [...common, ...curations.map(({ sql }) => sql)];
      if (pairs.length) predicates.push(pairPredicate(pairs));
      const searchParams = [...params, ...[...curations, ...pairs].flatMap(({ value }) => value)];
      const total = Number(
        view.db
          .prepare(`SELECT count(*) AS n FROM action_curation c ${where(predicates)}`)
          .get(...searchParams)?.n,
      );
      if (page.after) {
        const [stamp, context, doc] = page.after;
        predicates.push('(c.stamp < ? OR (c.stamp = ? AND (c.context,c.doc) > (?,?)))');
        searchParams.push(Number(stamp), Number(stamp), String(context), String(doc));
      }
      const rows = view.db
        .prepare(
          `SELECT data,stamp,context,doc FROM action_curation c ${where(predicates)} ORDER BY c.stamp DESC,c.context,c.doc LIMIT ?`,
        )
        .all(...searchParams, page.limit + 1);
      const has_more = rows.length > page.limit;
      if (has_more) rows.pop();
      const end = rows.at(-1);
      const notices = page.notices;
      if (!contexts.every((c) => view.ready([`actionability_${c}`]))) {
        notices.push(
          'Partial coverage. The total counts curations in the available working-group summaries.',
        );
      }
      if (total === 0) {
        const missing = [
          ...curations,
          ...pairs.map((pair) => ({ ...pair, sql: pairPredicate([pair]) })),
        ]
          .filter(
            ({ sql, value }) =>
              view.db
                .prepare(`SELECT 1 FROM action_curation c ${where([...common, sql])} LIMIT 1`)
                .get(...params, ...value) === undefined,
          )
          .map(({ field }) => field);
        notices.push(
          missing.length
            ? `Filters with no matches in the available summaries: ${missing.join(', ')}.`
            : 'The selected filters have no matches in combination in the available summaries.',
        );
        notices.push(
          'Relax a filter in clingen_get_actionability, search context both, or include retracted curations by setting include_retracted to true.',
        );
      }
      return {
        items: rows.map((r) => curationSchema.parse(JSON.parse(String(r.data)))),
        filters,
        total,
        limit: page.limit,
        has_more,
        next_cursor:
          has_more && end
            ? page.nextCursor([Number(end.stamp), String(end.context), String(end.doc)])
            : null,
        complete: view.ready(sourceIds),
        notices,
        ...sourceMeta(view, sourceIds),
      };
    });
  },
});
