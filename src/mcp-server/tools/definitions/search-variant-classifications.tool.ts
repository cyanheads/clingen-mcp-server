/** src/mcp-server/tools/definitions/search-variant-classifications.tool.ts — Evidence Repository discovery. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { metadataShape, optionalText } from '../../../shared/query.js';
import { readView } from '../../../store/mirror-store.js';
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
const text = z.string().optional();
const filterShape = {
  gene: optionalText.describe('HGNC symbol or ID.'),
  clinvar_variation_id: optionalText.describe('ClinVar Variation ID as digits.'),
  caid: optionalText.describe('Canonical Allele Registry ID, such as CA229778.'),
  hgvs: text.describe(
    'An exact accession-qualified HGVS expression, with its reference version where applicable. On a mirror miss, a standalone expression is sent as the hgvs parameter to the ClinGen Allele Registry.',
  ),
  condition: optionalText.describe('Exact MONDO ID or literal condition name tokens.'),
  classification: optionalText.describe(
    'Pathogenic, Likely Pathogenic, Uncertain Significance, Likely Benign or Benign. Case-insensitive.',
  ),
  criterion_met: optionalText.describe(
    'Exact applied ACMG/AMP criterion code, including any strength suffix.',
  ),
  criterion_not_met: optionalText.describe(
    'Exact unapplied ACMG/AMP criterion code, including any strength suffix.',
  ),
  vcep: optionalText.describe(
    'Exact Variant Curation Expert Panel name from clingen_list_reference with topic vceps. Case-insensitive.',
  ),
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
    'Search ClinGen Evidence Repository variant classifications by gene, allele, condition, assertion, evidence code or expert panel. Exact HGVS uses a live Allele Registry lookup when absent from the classification snapshot. Pass returned UUIDs to clingen_get_variant_classifications for live criterion assessments.',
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
        clinvar_variation_id: text.describe('ClinVar Variation ID supplied for the search.'),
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
        vcep: text.describe('Normalized expert panel name supplied for the search.'),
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
    notices: z.array(z.string()).describe('Clamping notes or guidance for an empty search.'),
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
      .describe('How to retrieve criterion evidence when classifications matched.'),
    ...metadataShape,
  }),
  errors: [
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A classification selector is missing or invalid, or a gene symbol is ambiguous.',
      recovery:
        "Check the tool's selector schema. Call clingen_list_reference for accepted curation codes.",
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
    const { limit, cursor, ...supplied } = input;
    const gene =
      supplied.gene &&
      (/^\d+$/.test(supplied.gene) ? `HGNC:${supplied.gene}` : supplied.gene.toUpperCase());
    const caid = supplied.caid?.toUpperCase();
    const condition =
      supplied.condition &&
      (/^mondo:/i.test(supplied.condition)
        ? supplied.condition.toUpperCase()
        : supplied.condition.toLowerCase());
    const filters: VariantFilters = {
      ...supplied,
      gene,
      caid,
      condition,
      classification: supplied.classification?.toLowerCase(),
      criterion_met: supplied.criterion_met?.toUpperCase(),
      criterion_not_met: supplied.criterion_not_met?.toUpperCase(),
      vcep: supplied.vcep?.toLowerCase(),
      fields: [...new Set(supplied.fields)].sort(),
    };
    const { hgvs, clinvar_variation_id: clinvar, classification: assertion } = filters;
    if (
      ![
        gene,
        caid,
        condition,
        hgvs,
        clinvar,
        assertion,
        filters.criterion_met,
        filters.criterion_not_met,
        filters.vcep,
      ].some(Boolean) &&
      !filters.exclude_retracted
    )
      throw ctx.fail('invalid_filter', 'Provide at least one classification filter.');
    if (
      (gene && !/^(?:HGNC:\d+|[A-Z][A-Z0-9_.-]*)$/.test(gene)) ||
      (caid && !/^CA\d+$/.test(caid)) ||
      (condition?.startsWith('MONDO:') && !/^MONDO:\d{7}$/.test(condition)) ||
      (clinvar && !/^\d+$/.test(clinvar)) ||
      (assertion && !classification.options.some((item) => item.toLowerCase() === assertion))
    ) {
      throw ctx.fail(
        'invalid_filter',
        'A gene, allele, condition or classification selector is invalid.',
      );
    }
    if (condition && !condition.startsWith('MONDO:') && !/[\p{L}\p{N}]/u.test(condition)) {
      throw ctx.fail('invalid_filter', 'Use at least one letter or number in a condition name.');
    }
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
      throw ctx.fail('invalid_filter', 'Use a positive integer page size.');
    }
    const requireSnapshot = (isReady: boolean) => {
      if (!isReady)
        throw serviceUnavailable('The Evidence Repository classification mirror is unavailable.', {
          reason: 'mirror_unavailable',
        });
    };
    const local = readView((view) => {
      const ready = view.ready(['classifications']);
      if (hgvs !== undefined && (!ready || !hasHgvs(view, hgvs))) {
        if (!isRegistryHgvs(hgvs))
          throw ctx.fail('invalid_filter', 'Use a standalone accession-qualified HGVS expression.');
        requireSnapshot(ready);
        resolveVariantGene(view, gene);
        return {
          kind: 'registry' as const,
          hgvs,
          generation: view.generation(classificationsSources),
        };
      }
      requireSnapshot(ready);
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
    return readView((view) => {
      requireSnapshot(view.ready(['classifications']));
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
