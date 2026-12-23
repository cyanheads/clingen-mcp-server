/** src/mcp-server/tools/definitions/lookup-genes.tool.ts — batch inventory across the four ClinGen tracks. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { metadataShape, sourceMeta } from '../../../shared/query.js';
import { mirrorUnavailable, readView } from '../../../store/mirror-store.js';
import { geneChoices } from '../../../tracks/curation-query.js';
import { dosageSources, geneDosage, readContainingRegions } from '../../../tracks/dosage/dosage.js';
import { containingRegions } from '../../../tracks/dosage/dosage-record.js';
import { geneValidity, validityFact } from '../../../tracks/validity/validity.js';
import {
  geneVariantCounts,
  variantCountsSchema,
} from '../../../tracks/variants/variant-queries.js';

const scope = z.object({
  status: z
    .enum(['curated', 'not_curated', 'unavailable'])
    .describe('Published curation, confirmed absence, or unavailable coverage.'),
  complete: z.boolean().describe('Whether the necessary inputs were available.'),
});
const score = z.object({
  code: z.string().nullable().describe('Categorical dosage code.'),
  canonical_label: z.string().nullable().describe('Meaning of the source score.'),
});
const dosage = z
  .object({
    source: z.string().describe('ClinGen dosage export.'),
    hi: score.describe('Haploinsufficiency finding.'),
    ts: score.describe('Triplosensitivity finding.'),
    evaluation_date: z.string().nullable().describe('Last evaluation date as published.'),
  })
  .describe('Paired dosage findings from one export.');
const action = z
  .object({
    hgnc_id: z.string().describe('HGNC identifier.'),
    context: z.string().describe('Adult or pediatric working group.'),
    curation_id: z.string().describe('Actionability curation ID.'),
    mondo: z.string().nullable().describe('Disease ID, where available.'),
    disease: z.string().nullable().describe('Disease label for this pair, where available.'),
    consensus: z.string().nullable().describe('Panel consensus for this pair.'),
    release: z.string().nullable().describe('Release number of this curation, if published.'),
    release_date: z.string().describe('Release date of this curation as published.'),
    retracted: z.boolean().describe('Whether this curation was retracted.'),
  })
  .describe('One actionability subject–disease pair.');
const found = z
  .object({
    found: z.literal(true).describe('Resolved to one known gene.'),
    input: z.string().describe('Requested gene identifier.'),
    hgnc_id: z.string().describe('Stable HGNC ID.'),
    symbol: z.string().describe('Current approved gene symbol.'),
    validity: scope
      .extend({
        assertions: z.array(validityFact).describe('Distinct gene–disease validity assertions.'),
      })
      .describe('Gene–disease validity inventory.'),
    dosage: scope
      .extend({
        assembly: z.literal('GRCh38').describe('Assembly used for the dosage overview.'),
        assertions: z.array(dosage).describe('Dosage findings for this gene.'),
        containing_regions: containingRegions,
      })
      .describe('Dosage sensitivity inventory.'),
    actionability: scope
      .extend({ pairs: z.array(action).describe('Adult and pediatric findings for this gene.') })
      .describe('Actionability inventory.'),
    variants: scope
      .extend({
        counts: variantCountsSchema.nullable().describe('Classification counts when available.'),
      })
      .describe('Evidence Repository inventory.'),
  })
  .describe('Resolved gene and track-specific coverage.');
const missing = z
  .object({
    found: z.literal(false).describe('Gene did not resolve uniquely.'),
    input: z.string().describe('Requested identifier.'),
    reason: z.enum(['unknown_gene', 'ambiguous_symbol']).describe('Why the lookup failed.'),
    candidates: z.array(z.string()).describe('HGNC IDs associated with an ambiguous symbol.'),
    candidate_details: z
      .array(
        z
          .object({
            hgnc_id: z.string().describe('Stable HGNC ID.'),
            symbol: z.string().describe('Approved HGNC symbol.'),
          })
          .describe('One possible match for an ambiguous symbol.'),
      )
      .describe('Approved symbols and IDs for the same candidates.'),
    hint: z.string().describe('How to resolve this gene.'),
  })
  .describe('Unresolved gene with follow-up guidance.');

const sourceSymbolHits = z.array(
  z.object({ input: z.string(), id: z.string(), symbol: z.string() }),
);

function coverage(n: number, complete: boolean) {
  const status = n
    ? ('curated' as const)
    : complete
      ? ('not_curated' as const)
      : ('unavailable' as const);
  return { status, complete };
}

export const lookupGenes = tool('clingen_lookup_genes', {
  description:
    'Look up HGNC symbols or IDs across ClinGen validity, dosage sensitivity, actionability and variant classifications. Get a per-gene inventory with published findings, including negative assertions, and coverage for each curation track.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  input: z.object({
    genes: z
      .array(z.string().trim().min(1))
      .min(1)
      .describe(
        'HGNC symbols or IDs. Each call processes the first 50 and returns the remaining inputs as deferred.',
      ),
  }),
  output: z.object({
    items: z
      .array(
        z.discriminatedUnion('found', [found, missing]).describe('Lookup result for one input.'),
      )
      .describe('Gene inventories in input order.'),
    deferred: z.array(z.string()).describe('Remaining genes to submit in another call.'),
    ...metadataShape,
  }),
  errors: [
    {
      reason: 'mirror_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The HGNC identity snapshot is unavailable.',
      recovery:
        'Call clingen_list_reference with topic sources. Retry after the HGNC snapshot is available.',
    },
    {
      reason: 'mirror_database',
      code: JsonRpcErrorCode.DatabaseError,
      thrownBy: 'service',
      when: 'The local curation data could not be opened or queried.',
      recovery: 'Check the mirror directory and run clingen-mcp-server mirror:verify.',
    },
  ],
  handler({ genes }) {
    return readView((view) => {
      if (!view.ready(['hgnc']))
        throw mirrorUnavailable(view, 'The HGNC identity snapshot is unavailable.');
      const requested = genes.slice(0, 50);
      const resolutions = view.resolveGenes(requested);
      const unresolved = requested.filter((_, i) => resolutions[i] === null);
      if (unresolved.length) {
        const hits = sourceSymbolHits.parse(
          view.db
            .prepare(`
          WITH wanted(input) AS (SELECT DISTINCT value FROM json_each(?)), matches(input,id) AS (
            SELECT w.input,v.hgnc_id FROM wanted w JOIN validity_assertion v ON v.gene_key=lower(w.input)
            UNION SELECT w.input,d.hgnc_id FROM wanted w JOIN dosage_symbol s ON s.symbol=lower(w.input)
              JOIN dosage_entity d ON d.assembly=s.assembly AND d.entity_id=s.entity_id AND d.kind='gene'
            UNION SELECT w.input,p.hgnc FROM wanted w JOIN action_pair p ON p.gene=w.input
            UNION SELECT w.input,v.hgnc_id FROM wanted w JOIN variant_classification v ON v.gene=upper(w.input)
          ) SELECT DISTINCT m.input,g.id,g.symbol FROM matches m JOIN hgnc_genes g ON g.id=m.id ORDER BY g.id
        `)
            .all(JSON.stringify(unresolved)),
        );
        const hitsByInput = Map.groupBy(hits, (hit) => hit.input);
        for (const [i, input] of requested.entries()) {
          if (resolutions[i] !== null) continue;
          const candidates = hitsByInput.get(input);
          if (!candidates) continue;
          const [candidate] = candidates;
          if (candidates.length === 1 && candidate) resolutions[i] = candidate;
          else resolutions[i] = { candidates };
        }
      }
      const ids = [...new Set(resolutions.flatMap((r) => (r && 'id' in r ? [r.id] : [])))];
      const validity = geneValidity(view.db, ids),
        dosages = geneDosage(view.db, ids),
        variants = geneVariantCounts(view, ids);
      const [geneSource, regionSource, webSource] = dosageSources('GRCh38');
      const containing = view.ready([geneSource, regionSource])
        ? readContainingRegions(
            view.db,
            'GRCh38',
            [...dosages.values()].flatMap(({ mappedEntityId }) =>
              mappedEntityId ? [mappedEntityId] : [],
            ),
          )
        : null;
      const actions = new Map<string, z.infer<typeof action>[]>();
      if (ids.length) {
        const rows = view.db
          .prepare(
            `SELECT p.hgnc AS hgnc_id,p.context,p.doc AS curation_id,p.mondo,
                NULLIF(n.disease,'') AS disease,p.consensus,c.withdrawn,
                json_extract(c.data,'$.release') AS release,
                json_extract(c.data,'$.release_date') AS release_date
              FROM action_pair p
              JOIN action_curation c ON c.context=p.context AND c.doc=p.doc
              LEFT JOIN action_names n ON n.rowid=p.rowid
              WHERE p.hgnc IN (${ids.map(() => '?').join(',')}) ORDER BY p.context,p.doc,p.rowid`,
          )
          .all(...ids);
        for (const row of rows) {
          const fact = action.parse({ ...row, retracted: row.withdrawn === 1 });
          const pairs = actions.get(fact.hgnc_id);
          if (pairs) pairs.push(fact);
          else actions.set(fact.hgnc_id, [fact]);
        }
      }
      const ready = {
        validity: view.ready(['validity']),
        dosage: view.ready([geneSource, webSource]),
        actionability: view.ready(['actionability_adult', 'actionability_pediatric']),
        variants: view.ready(['classifications']),
      };
      const items = requested.map((input, index) => {
        const r = resolutions[index];
        if (!r || 'candidates' in r)
          return {
            input,
            found: false as const,
            reason: r ? ('ambiguous_symbol' as const) : ('unknown_gene' as const),
            ...geneChoices(r?.candidates ?? []),
            hint: 'Check the current symbol or retry with an explicit HGNC ID.',
          };
        const v = validity.get(r.id) ?? [],
          d = dosages.get(r.id),
          a = actions.get(r.id) ?? [],
          vc = variants.get(r.id);
        return {
          input,
          found: true as const,
          hgnc_id: r.id,
          symbol: r.symbol,
          validity: { ...coverage(v.length, ready.validity), assertions: v },
          dosage: {
            ...coverage(d?.assertions.length ?? 0, ready.dosage),
            assembly: 'GRCh38' as const,
            assertions: d?.assertions ?? [],
            containing_regions:
              containing && d?.mappedEntityId ? (containing.get(d.mappedEntityId) ?? []) : null,
          },
          actionability: { ...coverage(a.length, ready.actionability), pairs: a },
          variants: {
            ...coverage(vc?.total ?? 0, ready.variants),
            counts:
              vc ?? (ready.variants ? { total: 0, by_classification: [], by_vcep: [] } : null),
          },
        };
      });
      return { items, deferred: genes.slice(50), ...sourceMeta(view) };
    });
  },
});
