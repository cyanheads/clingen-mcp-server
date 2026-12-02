/** @fileoverview ClinGen dosage evidence, provenance, and mapped coordinates. */

import { z } from '@cyanheads/mcp-ts-core';

/** Accepted reference assemblies. */
export const dosageAssemblies = ['GRCh37', 'GRCh38'] as const;
export type DosageAssembly = (typeof dosageAssemblies)[number];

/** One mapped, 1-based inclusive genomic location. */
export const dosageLocation = z
  .object({
    chromosome: z.string().describe('Chromosome with chr prefix.'),
    start: z.number().int().positive().describe('First base, 1-based inclusive.'),
    end: z.number().int().positive().describe('Last base, 1-based inclusive.'),
  })
  .describe('One location on the selected reference assembly.');
export type DosageLocation = z.infer<typeof dosageLocation>;

/** HI or TS evidence from one contributing source. */
export const dosageEvidence = z.object({
  code: z.string().nullable().describe('Categorical score code, if assigned.'),
  raw_score: z.string().nullable().describe('Raw score from the source export.'),
  raw_label: z.string().nullable().describe('Original score label as published.'),
  canonical_label: z.string().nullable().describe('Canonical label for recognized codes.'),
  pmids: z
    .array(z.string())
    .nullable()
    .describe(
      'Supporting canonical PMID identifiers. Null when the source does not provide references.',
    ),
  mondo_id: z.string().nullable().describe('Published MONDO disease ID.'),
  disease: z
    .string()
    .optional()
    .describe('Disease label when supplied by the MONDO title snapshot.'),
});

/** Score pair asserted by one ClinGen export and evaluated together. */
export const dosageAssertion = z
  .object({
    source: z
      .enum([
        'dosage_web',
        'dosage_gene_grch37',
        'dosage_gene_grch38',
        'dosage_region_grch37',
        'dosage_region_grch38',
      ])
      .describe('Source snapshot that published these scores.'),
    gene: z.string().optional().describe('Gene symbol as spelled in this snapshot.'),
    hi: dosageEvidence.describe('Haploinsufficiency evidence.'),
    ts: dosageEvidence.describe('Triplosensitivity evidence.'),
    evaluation_date: z.string().nullable().describe('Date of evaluation as published.'),
  })
  .describe('An HI and TS score pair from one source.');
export type DosageAssertion = z.infer<typeof dosageAssertion>;

/** Deduplicated gene or region and every associated location and source score pair. */
export const dosageRow = z
  .object({
    kind: z.enum(['gene', 'region']).describe('Curated entity kind.'),
    gene: z.string().optional().describe('Source gene symbol for a gene record.'),
    hgnc_id: z.string().nullable().optional().describe('Canonical HGNC identifier where resolved.'),
    ncbi_gene_id: z.string().optional().describe('NCBI Gene ID where available.'),
    isca_id: z.string().optional().describe('ISCA identifier of a curated region.'),
    region_name: z.string().optional().describe('ClinGen region name.'),
    cytoband: z.string().nullable().describe('Published cytogenetic band.'),
    report_url: z.string().optional().describe('ClinGen dosage report link where available.'),
    locations: z
      .array(dosageLocation)
      .nullable()
      .describe('All mapped locations on the selected assembly, or null when unmapped.'),
    hi: dosageEvidence.describe(
      'Haploinsufficiency evidence from the selected assembly export, or web when absent.',
    ),
    ts: dosageEvidence.describe(
      'Triplosensitivity evidence from the selected assembly export, or web when absent.',
    ),
    evaluation_date: z
      .string()
      .nullable()
      .describe('Evaluation date for the top-level evidence pair.'),
    assertions: z
      .array(dosageAssertion)
      .describe('Published score pairs with their individual source provenance.'),
  })
  .describe('One curated gene or region with all contributing evidence.');
export type DosageRecord = z.infer<typeof dosageRow>;

/** Normalize one optional chr prefix and accept canonical human chromosomes. */
export function dosageChromosome(value: string): string | null {
  const chromosome = value.trim().replace(/^chr/i, '').toUpperCase();
  return /^(?:[1-9]|1[0-9]|2[0-2]|X|Y|M|MT)$/.test(chromosome)
    ? `chr${chromosome === 'MT' ? 'M' : chromosome}`
    : null;
}
