/** src/tracks/actionability/curation.ts — source schemas and normalized Actionability records. */
import { z } from '@cyanheads/mcp-ts-core';

const text = z.string();
const maybe = text.optional();
const nullable = text.nullable();
export const contextSchema = z.enum(['adult', 'pediatric']);
export type Context = z.infer<typeof contextSchema>;
const disease = z.object({ label: maybe, preferredMondo: maybe, omim: maybe });
const member = z
  .object({
    preferredMondo: maybe.describe('Source MONDO disease number.'),
    disOmim: maybe.describe('Source OMIM disease number.'),
    geneOmim: maybe.describe('Source OMIM gene number.'),
    gene: maybe.describe('Published gene symbol.'),
    variantId: maybe.describe('Registry variant identifier.'),
    descriptor: z.array(text).optional().describe('Published genomic descriptions of the variant.'),
    description: maybe.describe('Human-readable variant description.'),
    vuuid: maybe.describe('ClinGen variant subject UUID.'),
  })
  .describe('Subject and disease covered by this scoring group.');
const interventionGroup = z.object({
  label: maybe,
  geneDiseaseMembers: z.array(member).optional(),
  natureOfIntervention: maybe,
  effectiveness: maybe,
  overall: maybe,
});
const intervention = interventionGroup.extend({
  scoringGroups: z.array(interventionGroup).optional(),
});
const outcomeGroup = z.object({
  label: maybe,
  geneDiseaseMembers: z.array(member).optional(),
  severity: maybe,
  likelihood: maybe,
  interventions: z.array(intervention).optional(),
});
const outcome = outcomeGroup.extend({ scoringGroups: z.array(outcomeGroup).optional() });
const sourceContext = z.object({
  '@id': text,
  release: z.object({ number: maybe, date: text }),
  searchDates: z.array(text).optional(),
  status: z.record(text, text),
  genes: z.array(z.object({ gene: text, geneOmim: maybe, diseases: z.array(disease) })).optional(),
  variants: z
    .array(
      z.object({
        id: text,
        descriptor: z.array(text),
        description: maybe,
        variantType: maybe,
        diseases: z.array(disease),
      }),
    )
    .optional(),
  outcomes: z.array(outcome).optional(),
});
export const sourceCurations = z.array(
  z.object({
    docId: text,
    iri: text,
    disease: text,
    curationType: text,
    metadata: z.object({ lastUpdated: maybe }).optional(),
    context: z.record(text, sourceContext),
  }),
);

export const subjectSchema = z
  .object({
    kind: z.enum(['gene', 'variant']).describe('Type of curated subject.'),
    gene: nullable.describe('Gene symbol as curated.'),
    hgnc_id: nullable.describe('Resolved HGNC gene ID.'),
    gene_omim: nullable.describe('OMIM gene identifier.'),
    variant_id: nullable.describe('Variant identifier as supplied by ClinGen.'),
    descriptors: z
      .array(text)
      .nullable()
      .describe('Ordered genomic descriptors for a variant subject.'),
    description: nullable.describe('ClinGen variant description.'),
    disease: nullable.describe('Condition label used for this pair.'),
    disease_omim: nullable.describe('OMIM condition identifier.'),
    mondo: nullable.describe('MONDO condition identifier.'),
    consensus: nullable.describe('Working-group consensus assertion for this pair.'),
    consensus_status: z
      .enum(['matched', 'unavailable', 'ambiguous', 'tsv_only'])
      .describe('How the consensus row matched the curation.'),
    assertion_status: nullable.describe('Assertion stage in the consensus export.'),
    consensus_release: nullable.describe('Release number associated with the consensus.'),
    consensus_overall_status: nullable.describe('Overall status in the consensus export.'),
    consensus_stage1_status: nullable.describe('Stage-one status in the consensus export.'),
  })
  .describe('Subject–disease pair with its consensus provenance.');
export type Subject = z.infer<typeof subjectSchema>;
const groupFields = {
  label: nullable.describe('Published scoring group label, absent on legacy scores.'),
  members: z.array(member).nullable().describe('Subject–disease membership as published.'),
};
const interventionScores = z
  .object({
    ...groupFields,
    nature_of_intervention: nullable.describe('Burden and intensity rating.'),
    effectiveness: nullable.describe('Effectiveness score with evidence grade.'),
    overall: nullable.describe('Composite outcome/intervention score with evidence grades.'),
  })
  .describe('Intervention scores for one scoring group.');
const normalizedIntervention = z
  .object({
    label: nullable.describe('Published intervention name.'),
    scoring_groups: z.array(interventionScores).describe('Scores by intervention group.'),
  })
  .describe('One intervention assessed for this outcome.');
const outcomeScores = z
  .object({
    ...groupFields,
    severity: nullable.describe('Severity of the health outcome.'),
    likelihood: nullable.describe('Outcome likelihood and evidence grade.'),
    interventions: z
      .array(normalizedIntervention)
      .describe('Interventions assessed for this outcome group.'),
  })
  .describe('Outcome scores and interventions for a scoring group.');
const normalizedOutcome = z
  .object({
    label: nullable.describe('Published health outcome.'),
    scoring_groups: z
      .array(outcomeScores)
      .describe('Severity and likelihood across scoring groups.'),
  })
  .describe('One health outcome assessed for actionability.');
export const curationSchema = z
  .object({
    context: contextSchema.describe('ClinGen working-group context.'),
    curation_id: text.describe('Stable Actionability curation ID.'),
    curation_type: text.describe('Gene–Condition or Variant–Condition.'),
    title: text.describe('Curation title.'),
    iri: text.describe('Original curation IRI.'),
    context_iri: text.describe('Context-specific SEPIO document IRI.'),
    release: nullable.describe('Published release number when provided.'),
    release_date: text.describe('Published release date.'),
    latest_search_date: nullable.describe(
      'Most recent evidence search by this panel, as a UTC calendar date (YYYY-MM-DD), or null when unpublished.',
    ),
    status: z.record(text, text).describe('Original stage statuses from the curation summary.'),
    retracted: z.boolean().describe('Whether the working group retracted this curation.'),
    subjects: z.array(subjectSchema).describe('All subject–disease pairs in this curation.'),
    outcomes: z
      .array(normalizedOutcome)
      .describe('Scored outcomes, including all intervention groups.'),
  })
  .describe('Complete clinical actionability curation in one context.');
export type Curation = z.infer<typeof curationSchema>;

/** Flat records predate named scoring groups. Keep scores attached to the level that supplied them. */
export function normalizeOutcomes(outcomes: z.infer<typeof outcome>[]) {
  return outcomes.map((item) => ({
    label: item.label ?? null,
    scoring_groups: (item.scoringGroups ?? [item]).map((group) => ({
      label: item.scoringGroups ? (group.label ?? null) : null,
      members: group.geneDiseaseMembers ?? null,
      severity: group.severity ?? null,
      likelihood: group.likelihood ?? null,
      interventions: (group.interventions ?? []).map((inter) => ({
        label: inter.label ?? null,
        scoring_groups: (inter.scoringGroups ?? [inter]).map((score) => ({
          label: inter.scoringGroups ? (score.label ?? null) : null,
          members: score.geneDiseaseMembers ?? null,
          nature_of_intervention: score.natureOfIntervention ?? null,
          effectiveness: score.effectiveness ?? null,
          overall: score.overall ?? null,
        })),
      })),
    })),
  }));
}
