/** src/mcp-server/tools/definitions/get-actionability.tool.ts — search ClinGen intervention scores and consensus. */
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
import { actionabilitySources } from '../../../tracks/actionability/actionability.js';
import { actionabilityAssertions } from '../../../tracks/actionability/assertions.js';
import { curationSchema } from '../../../tracks/actionability/curation.js';
import { actionEvidence, readActionEvidence } from '../../../tracks/actionability/evidence.js';
import {
  geneChoices,
  geneChoicesText,
  normalizeMondoAlias,
  type Predicate,
  predicateWhere,
} from '../../../tracks/curation-query.js';

const selectors = z.object({
  gene: optionalText.describe('HGNC symbol or HGNC ID.'),
  condition: optionalText.describe(
    'Seven MONDO digits alone, after MONDO with a colon, underscore, dash or space, or in an OBO PURL. Also accepts a six-digit OMIM ID or condition words. With consensus, text matches the subject’s disease name. Use curation_id for a whole curation.',
  ),
  curation_id: optionalText.describe('ClinGen Actionability identifier, such as AC133.'),
  released_since: z
    .preprocess(
      (value) => (typeof value === 'string' ? value.trim() || undefined : value),
      z.iso.date().optional(),
    )
    .describe('Earliest release date for each context, inclusive from midnight UTC (YYYY-MM-DD).'),
  include_evidence: z
    .boolean()
    .default(false)
    .describe(
      'Read live evidence narratives, recommendations and references for one curation_id. Defaults to false.',
    ),
  consensus: optionalText.describe(
    'Pair-level assertion from clingen_list_reference topic actionability_assertions. Ignores case and normalizes whitespace.',
  ),
  context: z
    .enum(['adult', 'pediatric', 'both'])
    .default('both')
    .describe('Working-group context. Defaults to both Adult and Pediatric.'),
  include_retracted: z
    .boolean()
    .default(false)
    .describe('Include withdrawn curations when true. Defaults to false.'),
});

/** Read full curations with all pair-level consensus assertions and scoring groups. */
export const getActionability = tool('clingen_get_actionability', {
  description:
    'Find Adult or Pediatric clinical actionability curations by gene, condition, curation ID, release date or pair-level consensus. Returns subject–disease consensus, intervention scores and latest evidence search dates. Request live evidence with a curation ID.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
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
      .array(
        curationSchema
          .extend({
            evidence: actionEvidence
              .optional()
              .describe(
                'Live evidence for this curation and working group when requested. Check its status separately from mirror coverage.',
              ),
            report_url: z
              .string()
              .describe('Human-readable ClinGen report for this curation and working group.'),
          })
          .describe('Complete clinical actionability curation in one context.'),
      )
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
      recovery:
        'Supply a gene, condition, released_since, AC curation identifier or consensus from clingen_list_reference topic actionability_assertions. Live evidence requires curation_id.',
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
  async handler(input, ctx) {
    const { limit: requested, cursor, ...filters } = input;
    if (filters.include_evidence && !filters.curation_id)
      throw validationError('Supply curation_id to read evidence one curation at a time.', {
        reason: 'invalid_filter',
      });
    if (filters.condition !== undefined)
      filters.condition = normalizeMondoAlias(filters.condition, 'actionability');
    if (
      !filters.gene &&
      !filters.condition &&
      !filters.curation_id &&
      !filters.consensus &&
      !filters.released_since
    )
      throw validationError('Supply a gene, condition, curation ID, release date or consensus.', {
        reason: 'invalid_filter',
      });
    if (filters.consensus) {
      const normalized = filters.consensus.toLowerCase().replace(/\s+/gu, ' ');
      const assertion = actionabilityAssertions.find(([code]) => code.toLowerCase() === normalized);
      if (!assertion)
        throw validationError(
          'Use a consensus from clingen_list_reference topic actionability_assertions.',
          { reason: 'invalid_filter' },
        );
      filters.consensus = assertion[0];
    }
    if (filters.curation_id && !/^AC\d+$/i.test(filters.curation_id))
      throw validationError('Use an AC identifier followed by digits.', {
        reason: 'invalid_filter',
      });
    const curationId = filters.curation_id?.toUpperCase();
    const contexts =
      filters.context === 'both' ? (['adult', 'pediatric'] as const) : [filters.context];
    const result = readView((view) => {
      const sourceIds = [...new Set(contexts.flatMap((c) => actionabilitySources(c)))];
      if (!contexts.some((c) => view.ready([`actionability_${c}`])))
        throw mirrorUnavailable(view, 'No requested Actionability summary is available.');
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
      const scope: Predicate[] = [];
      if (filters.context !== 'both')
        scope.push({ name: 'context', sql: 'c.context=?', bindings: [filters.context] });
      const visible = [...scope];
      if (!filters.include_retracted)
        visible.push({ name: 'include_retracted', sql: 'c.withdrawn=0', bindings: [] });
      const selected: Predicate[] = [];
      if (filters.released_since)
        selected.push({
          name: 'released_since',
          sql: 'c.stamp >= ?',
          bindings: [Date.parse(filters.released_since)],
        });
      if (curationId) {
        selected.push({
          name: 'curation_id',
          sql: 'c.doc=?',
          bindings: [curationId],
        });
      }
      const pairs: Predicate[] = [];
      if (filters.consensus)
        pairs.push({ name: 'consensus', sql: 'p.consensus=?', bindings: [filters.consensus] });
      if (filters.gene) {
        const [resolved] = view.resolveGenes([filters.gene]);
        if (resolved && 'candidates' in resolved)
          throw validationError(
            `The gene symbol is ambiguous. Retry with an HGNC ID: ${geneChoicesText(resolved.candidates)}.`,
            { reason: 'invalid_filter', ...geneChoices(resolved.candidates) },
          );
        pairs.push({
          name: 'gene',
          sql: '(p.hgnc=? OR p.gene=?)',
          bindings: [resolved?.id ?? '', filters.gene],
        });
      }
      let conditionName = false;
      if (filters.condition) {
        const cond = filters.condition;
        if (cond.startsWith('MONDO:') || cond.startsWith('OMIM:')) {
          pairs.push({
            name: 'condition',
            sql: cond.startsWith('MONDO:') ? 'p.mondo=?' : 'p.omim=?',
            bindings: [cond],
          });
        } else {
          const tokens = ftsTokens(cond);
          conditionName = true;
          const nameQuery = filters.consensus
            ? `disease:(${tokens})`
            : `title:(${tokens}) OR disease:(${tokens})`;
          pairs.push({
            name: 'condition',
            sql: 'p.rowid IN (SELECT rowid FROM action_names WHERE action_names MATCH ?)',
            bindings: [nameQuery],
          });
        }
      }
      const pairPredicate = (filters: Predicate[]): Predicate => ({
        name: filters.map(({ name }) => name).join(', '),
        sql: `EXISTS (SELECT 1 FROM action_pair p WHERE p.context=c.context AND p.doc=c.doc AND ${filters.map(({ sql }) => sql).join(' AND ')})`,
        bindings: filters.flatMap(({ bindings }) => bindings),
      });
      const selectors = pairs.length ? [...selected, pairPredicate(pairs)] : selected;
      const predicates = [...visible, ...selectors];
      const where = predicateWhere(predicates);
      const total = z
        .number()
        .parse(
          view.db
            .prepare(`SELECT count(*) AS n FROM action_curation c ${where.sql}`)
            .get(...where.bindings)?.n,
        );
      const hasMatch = (predicates: Predicate[]) => {
        const { sql, bindings } = predicateWhere(predicates);
        return (
          view.db.prepare(`SELECT 1 FROM action_curation c ${sql} LIMIT 1`).get(...bindings) !==
          undefined
        );
      };
      if (page.after) {
        const [stamp, context, doc] = page.after;
        predicates.push({
          name: 'cursor',
          sql: 'c.stamp < ? OR (c.stamp = ? AND (c.context,c.doc) > (?,?))',
          bindings: [Number(stamp), Number(stamp), String(context), String(doc)],
        });
      }
      const pageWhere = page.after ? predicateWhere(predicates) : where;
      const rows = view.db
        .prepare(
          `SELECT data,stamp,context,doc FROM action_curation c ${pageWhere.sql} ORDER BY c.stamp DESC,c.context,c.doc LIMIT ?`,
        )
        .all(...pageWhere.bindings, page.limit + 1);
      const has_more = rows.length > page.limit;
      if (has_more) rows.pop();
      const end = rows.at(-1);
      const notices = page.notices;
      if (!contexts.every((c) => view.ready([`actionability_${c}`]))) {
        notices.push(
          'Partial coverage. The total counts curations in the available working-group summaries.',
        );
      }
      if (filters.consensus && !contexts.every((c) => view.ready([`consensus_${c}`]))) {
        notices.push(
          'Partial consensus coverage. Only pairs with a published assertion in the available consensus files can match.',
        );
      }
      if (
        total === 0 &&
        curationId &&
        !filters.include_retracted &&
        hasMatch([
          ...scope,
          { name: 'include_retracted', sql: 'c.withdrawn=1', bindings: [] },
          ...selectors,
        ])
      ) {
        notices.push(
          `${curationId} was retracted. Set include_retracted to true to retrieve the matching curation.`,
        );
      } else if (total === 0) {
        const missing = [...selected, ...pairs.map((pair) => pairPredicate([pair]))]
          .filter((predicate) => !hasMatch([...visible, predicate]))
          .map(({ name }) => name);
        notices.push(
          missing.length
            ? `Filters with no matches in the available summaries: ${missing.join(', ')}.`
            : 'The selected filters have no matches in combination in the available summaries.',
        );
        if (filters.consensus && conditionName) {
          notices.push(
            'With a consensus filter, use the subject’s disease name, or select the curation directly with curation_id.',
          );
        }
        notices.push(
          'Relax a filter in clingen_get_actionability, search context both, or include retracted curations by setting include_retracted to true.',
        );
      }
      return {
        items: rows.map((r) => {
          const curation = curationSchema.parse(JSON.parse(String(r.data)));
          const group = curation.context === 'adult' ? 'Adult' : 'Pediatric';
          return {
            ...curation,
            report_url: `https://actionability.clinicalgenome.org/ac/${group}/ui/stg2SummaryRpt?doc=${encodeURIComponent(curation.curation_id)}`,
          };
        }),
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
    if (!filters.include_evidence || !result.items.length) return result;
    // The exact curation lookup yields at most one record per working group.
    const items = await Promise.all(
      result.items.map(async (item) => ({
        ...item,
        evidence: await readActionEvidence(item, ctx.signal),
      })),
    );
    return { ...result, items };
  },
});
