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

/** A disease ID that a source lists in place of a MONDO ID. Stored with the record and reported in notices. */
export const dosageAnomaly = z.object({
  source: dosageAssertion.shape.source,
  evidence: z.enum(['Haploinsufficiency', 'Triplosensitivity']),
  disease_id: z.string(),
});
export type DosageAnomaly = z.infer<typeof dosageAnomaly>;

const codePair = {
  hi_code: z.string().nullable().describe('Published haploinsufficiency code, if assigned.'),
  ts_code: z.string().nullable().describe('Published triplosensitivity code, if assigned.'),
};

/** Region evidence linked by geometry to a gene location on the same assembly. */
export const containingRegion = z
  .object({
    isca_id: z.string().describe('ClinGen region identifier.'),
    region_name: z.string().describe('Published ClinGen region name.'),
    ...codePair,
    evaluation_date: z
      .string()
      .nullable()
      .describe('Date the region was last evaluated, as published.'),
    report_url: z.string().describe('ClinGen dosage report for the region.'),
  })
  .describe('One curated region that fully contains a mapped gene location.');

/** Distinguish an empty containment result from a check that lacks coordinates. */
export const containingRegions = z
  .array(containingRegion)
  .nullable()
  .describe(
    'Curated regions that fully contain a gene location, or null if the gene lacks a mapped location or a coordinate feed is unavailable. Scores describe the regions.',
  );

const unmappedScore = z
  .object({
    source: dosageAssertion.shape.source,
    ...codePair,
    evaluation_date: dosageAssertion.shape.evaluation_date,
  })
  .describe('One qualifying published score pair and its source.');

/** An assembly-wide curation with qualifying evidence and no indexed coordinates. */
export const unmappedCuration = dosageRow
  .pick({ kind: true, gene: true, hgnc_id: true, isca_id: true, region_name: true })
  .extend({
    assertions: z.array(unmappedScore).describe('Source score pairs with HI or TS code 2 or 3.'),
  })
  .describe('One curated entity lacking indexed locations on the selected assembly.');

/** Normalize one optional chr prefix and accept canonical human chromosomes. */
export function dosageChromosome(value: string): string | null {
  const chromosome = value.trim().replace(/^chr/i, '').toUpperCase();
  return /^(?:[1-9]|1[0-9]|2[0-2]|X|Y|M|MT)$/.test(chromosome)
    ? `chr${chromosome === 'MT' ? 'M' : chromosome}`
    : null;
}
