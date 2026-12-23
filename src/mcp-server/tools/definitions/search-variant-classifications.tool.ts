/** src/mcp-server/tools/definitions/search-variant-classifications.tool.ts — Evidence Repository discovery. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { metadataShape, optionalText } from '../../../shared/query.js';
import type { ReadView } from '../../../store/contracts.js';
import { mirrorUnavailable, readView } from '../../../store/mirror-store.js';
import { normalizeMondoAlias } from '../../../tracks/curation-query.js';
import {
  classificationsSources,
  variantHeaderSchema,
} from '../../../tracks/variants/classifications.js';
import { isRegistryHgvs } from '../../../tracks/variants/hgvs.js';
import { resolveHgvs } from '../../../tracks/variants/live-evidence.js';
import {
  hasHgvs,
  resolutionSchema,
  resolveVariantGene,
  type VariantFilters,
  variantFields,
  variants,
} from '../../../tracks/variants/variant-queries.js';

const classification = z.enum([
  'Pathogenic',
  'Likely Pathogenic',
  'Uncertain Significance',
  'Likely Benign',
  'Benign',
]);
const classificationAliases = new Map([
  ['vus', classification.enum['Uncertain Significance'].toLowerCase()],
  ['lp', classification.enum['Likely Pathogenic'].toLowerCase()],
  ['lb', classification.enum['Likely Benign'].toLowerCase()],
]);
const digits = /^\d+$/;
const clinvarGuidance =
  'Use a digits-only ClinVar Variation ID or an unversioned VCV accession with nine digits. The mirror cannot select a ClinVar accession version.';
const text = z.string().optional();
const filterShape = {
  gene: optionalText.describe('HGNC symbol or ID.'),
  clinvar_variation_id: optionalText.describe(
    'ClinVar Variation ID as digits or an unversioned VCV accession with nine digits, such as VCV000142423.',
  ),
  caid: optionalText.describe('Canonical Allele Registry ID, such as CA229778.'),
  hgvs: text.describe(
    'An exact accession-qualified HGVS expression, with its reference version where applicable. On a mirror miss, a standalone expression is sent as the hgvs parameter to the ClinGen Allele Registry.',
  ),
  condition: optionalText.describe(
    'MONDO ID in MONDO: or MONDO_ form, or literal condition name tokens.',
  ),
  classification: optionalText.describe(
    'Pathogenic, Likely Pathogenic (LP), Uncertain Significance (VUS), Likely Benign (LB) or Benign. Case-insensitive.',
  ),
  criterion_met: optionalText.describe(
    'Exact applied ACMG/AMP criterion code, including any strength suffix.',
  ),
  criterion_not_met: optionalText.describe(
    'Exact unapplied ACMG/AMP criterion code, including any strength suffix.',
  ),
  any_strength: z
    .boolean()
    .optional()
    .describe(
      'Expand bare criterion_met and criterion_not_met codes to all observed strengths. Defaults to exact matching. Suffixed codes stay exact. Use the criterion_codes reference topic for observed codes.',
    ),
  vcep: optionalText.describe(
    'Exact Variant Curation Expert Panel name from clingen_list_reference with topic vceps. Case-insensitive.',
  ),
  published_since: z.iso
    .date()
    .optional()
    .describe('Earliest publication date, inclusive. Use YYYY-MM-DD.'),
  exclude_retracted: z
    .boolean()
    .default(false)
    .describe(
      'Exclude explicitly retracted classifications. Defaults to false and always retains rows with unknown status.',
    ),
  fields: z
    .array(variantFields)
    .default([])
    .describe('Additional fields to include. Defaults to an empty list.'),
};

/** Search classification headers with optional exact allele, gene, condition and evidence criteria selectors. */
export const searchVariantClassifications = tool('clingen_search_variant_classifications', {
  description:
    'Search ClinGen Evidence Repository variant classifications by gene, allele, condition, assertion, evidence code, expert panel or publication date. Exact HGVS uses a live Allele Registry lookup when absent from the classification snapshot. Pass returned UUIDs to clingen_get_variant_classifications for live criterion assessments.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.strictObject({
    ...filterShape,
    limit: z
      .number()
      .optional()
      .describe('Positive integer page size. Defaults to 25. Values above 500 are reduced to 500.'),
    cursor: z
      .string()
      .optional()
      .describe('The previous page’s next_cursor with the same selectors.'),
  }),
  output: z.object({
    items: z
      .array(variantHeaderSchema)
      .describe(
        'Page of matching classifications, newest publication first and UUID ascending for ties.',
      ),
    total: z.number().describe('Number of classifications matching all filters across pages.'),
    limit: z.number().describe('Effective maximum rows per page.'),
    has_more: z.boolean().describe('Whether another page is available.'),
    next_cursor: z
      .string()
      .nullable()
      .describe('Continuation for the next page, or null on the last page.'),
    filters: z
      .object({
        gene: text.describe('Gene symbol or HGNC ID supplied for the search.'),
        clinvar_variation_id: text.describe('Normalized ClinVar Variation ID used for the search.'),
        caid: text.describe(
          'CAid supplied for the search. A CAid inferred from HGVS appears in resolution.',
        ),
        hgvs: text.describe('Exact HGVS expression supplied for the search.'),
        condition: text.describe('MONDO ID or normalized condition text supplied for the search.'),
        classification: text.describe(
          'Normalized pathogenicity assertion supplied for the search.',
        ),
        criterion_met: text.describe('Normalized criterion code to match among criteria met.'),
        criterion_not_met: text.describe(
          'Normalized criterion code to match among criteria not met.',
        ),
        any_strength: z
          .literal(true)
          .optional()
          .describe('Whether the search expanded at least one bare criterion code.'),
        vcep: text.describe('Normalized expert panel name supplied for the search.'),
        published_since: filterShape.published_since,
        exclude_retracted: z.boolean().describe('Whether explicitly retracted rows were excluded.'),
        fields: z.array(variantFields).describe('Additional fields selected for this page.'),
      })
      .describe('Normalized selectors and field selection used to produce the page.'),
    resolution: resolutionSchema
      .optional()
      .describe('Lookup outcome when the search included HGVS.'),
    empty_filters: z
      .array(z.string())
      .describe(
        'Selectors that individually matched zero rows when the combined search was empty.',
      ),
    notices: z
      .array(z.string())
      .describe(
        'Criterion expansions, protein link interpretation, invalid published disease IDs, clamping or empty-search guidance.',
      ),
    coverage: z
      .object({
        gene_count: z
          .number()
          .describe('Distinct published gene symbols in the full classification snapshot.'),
        complete: z
          .boolean()
          .describe('Whether classification and HGNC snapshots were both available.'),
      })
      .describe('Classification snapshot breadth and availability of HGNC gene resolution.'),
    follow_up: z
      .string()
      .optional()
      .describe(
        'How to retrieve criterion evidence and version history when classifications matched.',
      ),
    ...metadataShape,
  }),
  errors: [
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A selector is missing or invalid, a gene symbol is ambiguous, or the Allele Registry rejects HGVS or resolves it to a protein allele without usable ClinVar links.',
      recovery: 'Check the accepted selector forms in the tool input schema.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The continuation is invalid for the current filters, resolution or snapshot.',
      recovery: 'Repeat the same search without a cursor to start a new page sequence.',
    },
    {
      reason: 'mirror_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The variant mirror has no active classification snapshot.',
      recovery:
        'Call clingen_list_reference with topic sources to inspect readiness and initialize the mirror if needed.',
    },
    {
      reason: 'mirror_database',
      code: JsonRpcErrorCode.DatabaseError,
      thrownBy: 'service',
      when: 'The variant mirror could not be opened or queried.',
      recovery: 'Check the mirror data directory and run the mirror verification command.',
    },
    {
      reason: 'allele_resolution_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'An HGVS expression could not be resolved locally and the Allele Registry lookup failed.',
      recovery:
        'Retry clingen_search_variant_classifications, or search by CAid or ClinVar Variation ID if available.',
    },
  ],
  async handler(input, ctx) {
    const { limit, cursor, any_strength, ...supplied } = input;
    const gene =
      supplied.gene &&
      (digits.test(supplied.gene) ? `HGNC:${supplied.gene}` : supplied.gene.toUpperCase());
    const caid = supplied.caid?.toUpperCase();
    const conditionInput = normalizeMondoAlias(supplied.condition);
    const condition =
      conditionInput &&
      (/^mondo:/i.test(conditionInput)
        ? conditionInput.toUpperCase()
        : conditionInput.toLowerCase());
    const assertion = supplied.classification?.toLowerCase();
    let clinvar = supplied.clinvar_variation_id;
    if (clinvar && !digits.test(clinvar)) {
      const accession = clinvar.slice(3);
      if (
        clinvar.length !== 12 ||
        clinvar.slice(0, 3).toUpperCase() !== 'VCV' ||
        !digits.test(accession) ||
        Number(accession) === 0
      ) {
        throw ctx.fail('invalid_filter', 'The clinvar_variation_id selector is invalid.', {
          recovery: { hint: clinvarGuidance },
        });
      }
      clinvar = String(Number(accession));
    }
    const filters: VariantFilters = {
      ...supplied,
      gene,
      caid,
      condition,
      hgvs: supplied.hgvs?.trim() ? supplied.hgvs : undefined,
      clinvar_variation_id: clinvar,
      classification: assertion && (classificationAliases.get(assertion) ?? assertion),
      criterion_met: supplied.criterion_met?.toUpperCase(),
      criterion_not_met: supplied.criterion_not_met?.toUpperCase(),
      vcep: supplied.vcep?.toLowerCase(),
      fields: [...new Set(supplied.fields)].sort(),
    };
    if (
      any_strength &&
      [filters.criterion_met, filters.criterion_not_met].some((code) => code && !code.includes('_'))
    ) {
      filters.any_strength = true;
    }
    const { hgvs, classification: normalizedAssertion } = filters;
    if (
      ![
        gene,
        caid,
        condition,
        hgvs,
        clinvar,
        normalizedAssertion,
        filters.criterion_met,
        filters.criterion_not_met,
        filters.vcep,
        filters.published_since,
      ].some(Boolean) &&
      !filters.exclude_retracted
    )
      throw ctx.fail('invalid_filter', 'Provide at least one classification filter.');
    if (gene && !/^(?:HGNC:\d+|[A-Z][A-Z0-9_.-]*)$/.test(gene)) {
      throw ctx.fail('invalid_filter', 'For gene, provide an HGNC symbol or ID.');
    }
    if (caid && !/^CA\d+$/.test(caid)) {
      throw ctx.fail('invalid_filter', 'For caid, provide CA followed by digits.');
    }
    if (condition?.startsWith('MONDO:') && !/^MONDO:\d{7}$/.test(condition)) {
      throw ctx.fail('invalid_filter', 'For condition, provide MONDO: followed by seven digits.');
    }
    if (
      normalizedAssertion &&
      !classification.options.some((item) => item.toLowerCase() === normalizedAssertion)
    ) {
      throw ctx.fail(
        'invalid_filter',
        'For classification, provide Pathogenic, Likely Pathogenic (LP), Uncertain Significance (VUS), Likely Benign (LB), or Benign.',
      );
    }
    if (condition && !condition.startsWith('MONDO:') && !/[\p{L}\p{N}]/u.test(condition)) {
      throw ctx.fail('invalid_filter', 'Use at least one letter or number in a condition name.');
    }
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
      throw ctx.fail('invalid_filter', 'For limit, use a positive integer page size.');
    }
    const requireSnapshot = (view: ReadView, isReady: boolean) => {
      if (!isReady)
        throw mirrorUnavailable(
          view,
          'The Evidence Repository classification mirror is unavailable.',
        );
    };
    const local = readView((view) => {
      const ready = view.ready(['classifications']);
      if (hgvs !== undefined && (!ready || !hasHgvs(view, hgvs))) {
        if (!isRegistryHgvs(hgvs))
          throw ctx.fail(
            'invalid_filter',
            'For hgvs, use a standalone accession-qualified HGVS expression.',
          );
        requireSnapshot(view, ready);
        resolveVariantGene(view, gene);
        return {
          kind: 'registry' as const,
          hgvs,
          generation: view.generation(classificationsSources),
        };
      }
      requireSnapshot(view, ready);
      return {
        kind: 'local' as const,
        result: variants(view, filters, hgvs ? { resolved_via: 'mirror_hgvs' } : undefined, {
          limit,
          cursor,
        }),
      };
    });
    if (local.kind === 'local') return local.result;
    const resolved = await resolveHgvs(local.hgvs, ctx.signal);
    if ('rejected' in resolved) {
      const { errorType, message } = resolved.rejected;
      throw ctx.fail('invalid_filter', `Allele Registry rejected hgvs (${errorType}): ${message}`, {
        errorType,
        recovery: {
          hint: 'Correct the hgvs expression or search by CAid or ClinVar Variation ID.',
        },
      });
    }
    if ('proteinAllele' in resolved) {
      throw ctx.fail(
        'invalid_filter',
        `The Allele Registry resolved hgvs to protein allele ${resolved.proteinAllele} and returned no usable ClinVar Variation IDs.`,
        {
          recovery: { hint: 'Search by nucleotide HGVS, CAid or ClinVar Variation ID.' },
        },
      );
    }
    return readView((view) => {
      requireSnapshot(view, view.ready(['classifications']));
      if (cursor && local.generation !== view.generation(classificationsSources)) {
        throw ctx.fail(
          'invalid_cursor',
          'The classification snapshot changed. Restart without the cursor.',
        );
      }
      const resolution = hasHgvs(view, local.hgvs)
        ? { resolved_via: 'mirror_hgvs' as const }
        : resolved;
      return variants(view, filters, resolution, { limit, cursor });
    });
  },
});
