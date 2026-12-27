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
import { hgvsCandidates, isRegistryHgvs } from '../../../tracks/variants/hgvs.js';
import { resolveAlleles } from '../../../tracks/variants/live-evidence.js';
import { normalizeGnomad, normalizeRsid } from '../../../tracks/variants/registry-ids.js';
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
  rsid: optionalText.describe(
    'dbSNP rsID, such as rs5030858. Sends the digits to the ClinGen Allele Registry and matches any returned CAid.',
  ),
  gnomad_id: optionalText.describe(
    'GRCh38 gnomAD v4 variant ID, such as 12-102840493-G-A, with optional chr prefix. Sends the normalized ID to the ClinGen Allele Registry.',
  ),
  hgvs: optionalText.describe(
    'Accession-qualified HGVS or a ClinVar-style label, including the reference version where applicable. Checks the exact label before normalizing the accession and annotations. Only a standalone expression is sent to the ClinGen Allele Registry on a mirror miss.',
  ),
  condition: optionalText.describe(
    'Condition name words or seven MONDO digits, alone, after MONDO followed by a colon, underscore, dash or space, or in an OBO PURL.',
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
    'Full or short panel name from clingen_list_reference topic vceps. The VCEP or Variant Curation Expert Panel suffix is optional.',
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
    'Search ClinGen Evidence Repository variant classifications by gene, allele, condition, assertion, evidence code, expert panel or publication date. Filters intersect. rsIDs, gnomAD v4 IDs and HGVS absent from the snapshot require live Allele Registry lookups. Pass returned UUIDs to clingen_get_variant_classifications for live criterion assessments.',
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
        hgvs: text.describe('Effective HGVS expression used for the search.'),
        rsid: text.describe('Normalized dbSNP rsID.'),
        gnomad_id: text.describe('Normalized GRCh38 gnomAD v4 variant ID.'),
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
      .describe('HGVS outcome and Registry mappings for rsid and gnomad_id when supplied.'),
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
      when: 'A selector is missing or invalid, a gene symbol is ambiguous, or the Allele Registry rejects an input or resolves HGVS to a protein allele without usable ClinVar links.',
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
      when: 'The Allele Registry lookup for HGVS, rsid or gnomad_id failed or returned incomplete data.',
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
    const rsid = supplied.rsid && normalizeRsid(supplied.rsid);
    const gnomad_id = supplied.gnomad_id && normalizeGnomad(supplied.gnomad_id);
    if (supplied.rsid && !rsid)
      throw ctx.fail(
        'invalid_filter',
        'For rsid, use rs followed by a dbSNP number from 1 through 4294967295.',
      );
    if (supplied.gnomad_id && !gnomad_id)
      throw ctx.fail(
        'invalid_filter',
        'For gnomad_id, use GRCh38 chromosome-position-ref-alt with distinct DNA alleles, such as 12-102840493-G-A.',
      );
    const condition = normalizeMondoAlias(supplied.condition, 'condition');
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
      rsid,
      gnomad_id,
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
        rsid,
        gnomad_id,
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
    const selectHgvs = (view: ReadView) => {
      if (!hgvs) return;
      const ready = view.ready(['classifications']);
      if (ready && hasHgvs(view, hgvs)) return { expression: hgvs, mirrored: true };
      const candidates = hgvsCandidates(hgvs);
      if (ready && candidates && candidates.label !== hgvs && hasHgvs(view, candidates.label))
        return { expression: candidates.label, mirrored: true };
      const expression = candidates?.expression;
      if (!expression || !isRegistryHgvs(expression))
        throw ctx.fail(
          'invalid_filter',
          'For hgvs, use an accession-qualified HGVS expression or a ClinVar-style label.',
        );
      return { expression, mirrored: ready && expression !== hgvs && hasHgvs(view, expression) };
    };
    const local = readView((view) => {
      const selected = selectHgvs(view);
      requireSnapshot(view, view.ready(['classifications']));
      if (rsid || gnomad_id || (selected && !selected.mirrored)) {
        resolveVariantGene(view, gene);
        return {
          kind: 'registry' as const,
          selected,
          generation: view.generation(classificationsSources),
        };
      }
      return {
        kind: 'local' as const,
        result: variants(
          view,
          filters,
          hgvs ? { resolved_via: 'mirror_hgvs' } : undefined,
          { limit, cursor },
          selected?.expression,
        ),
      };
    });
    if (local.kind === 'local') return local.result;
    const resolved = await resolveAlleles(
      { hgvs: local.selected?.mirrored ? undefined : local.selected?.expression, rsid, gnomad_id },
      ctx.signal,
    );
    if ('rejected' in resolved) {
      const { errorType, message } = resolved.rejected;
      if (resolved.selector === 'gnomad_id') {
        throw ctx.fail(
          'invalid_filter',
          `Allele Registry rejected gnomad_id (${errorType}): ${message}`,
          {
            errorType,
            recovery: { hint: 'Check the GRCh38 position and reference allele in gnomad_id.' },
          },
        );
      }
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
      const changed = local.generation !== view.generation(classificationsSources);
      if (cursor && changed) {
        throw ctx.fail(
          'invalid_cursor',
          'The classification snapshot changed. Restart without the cursor.',
        );
      }
      const selected = changed ? selectHgvs(view) : local.selected;
      if (local.selected?.mirrored && !selected?.mirrored)
        throw ctx.fail(
          'allele_resolution_unavailable',
          'The mirrored HGVS match disappeared during the lookup. Retry the search.',
        );
      const resolution = selected?.mirrored
        ? {
            resolved_via: 'mirror_hgvs' as const,
            rsid: resolved.rsid,
            gnomad_id: resolved.gnomad_id,
          }
        : resolved;
      return variants(view, filters, resolution, { limit, cursor }, selected?.expression);
    });
  },
});
