/** src/tracks/variants/sepio.ts — parse validated SEPIO evidence and attribute contributions. */
import { z } from '@cyanheads/mcp-ts-core';
import { uuidPattern, type VariantHeader } from './classifications.js';

const nonempty = z.string().min(1);
const label = z.object({ label: nonempty });
const contribution = z.object({
  contributionDate: z.object({ date: nonempty }).optional(),
  comments: z.union([z.string(), z.array(z.string())]).optional(),
});
const evidenceItem = z.object({
  id: nonempty.optional(),
  '@id': nonempty.optional(),
  type: nonempty,
  contribution: z.array(contribution).optional(),
  evidenceLine: z.array(z.unknown()).optional(),
});
const evidenceLine = z.object({
  evidenceItem: z.array(z.unknown()),
});
const assessment = z.object({
  id: nonempty,
  criterion: z.object({
    label: nonempty,
    defaultStrength: label.optional(),
  }),
  strength: label.optional(),
  statementOutcome: z.object({ label: z.enum(['Met', 'Not Met']) }),
});
const document = z.object({
  type: z.literal('VariantPathogenicityInterpretation'),
  uuid: z.string().regex(uuidPattern),
  evidenceLine: z.array(z.unknown()),
  condition: z.object({ id: nonempty.optional(), label: nonempty.optional() }).optional(),
  variant: z
    .object({
      id: nonempty.optional(),
      relatedIdentifier: z
        .array(z.object({ id: nonempty.optional(), label: nonempty.optional() }))
        .optional(),
    })
    .optional(),
  statementOutcome: label.optional(),
  assertionMethod: z
    .object({
      '@id': nonempty.optional(),
      label: z.unknown().optional(),
      version: z.unknown().optional(),
    })
    .nullish(),
});
/** The guideline cited by this assertion, independent of the classification's own version. */
export const specificationSchema = z
  .object({
    label: z.string().nullable().describe('Guideline name as cited by the panel, if supplied.'),
    version: z
      .string()
      .nullable()
      .describe('Specification version for clingen_get_criteria_specification, if supplied.'),
    url: z
      .string()
      .nullable()
      .describe('Published assertion method identifier or URL, if supplied.'),
  })
  .nullable()
  .describe('Live assertion method. Null when the record or its guideline is unavailable.');
const attribution = {
  evidence_item_id: z
    .string()
    .nullable()
    .describe('Identifier of the evidence item carrying the contribution, if supplied.'),
  evidence_item_type: z
    .string()
    .describe('Published type of the evidence item carrying the contribution.'),
};
export const assessmentSchema = z
  .object({
    assessment_id: z.string().describe('Published identifier of the criterion assessment.'),
    criterion: z.string().describe('ACMG/AMP criterion label as published.'),
    strength: z.string().optional().describe('Strength applied in this assessment, when supplied.'),
    outcome: z.enum(['Met', 'Not Met']).describe('Expert panel determination for this criterion.'),
    contribution_dates: z
      .array(
        z
          .object({ ...attribution, date: z.string().describe('Contribution date as published.') })
          .describe('One dated contribution and its evidence item.'),
      )
      .describe('Published dates on the assessment and its evidence items.'),
    comments: z
      .array(
        z
          .object({
            ...attribution,
            comment: z.string().describe('Verbatim contribution comment.'),
          })
          .describe('One contribution comment and its evidence item.'),
      )
      .describe('Published comments on the assessment and its evidence items.'),
  })
  .describe('One criterion assessment from the live Evidence Repository.');
export type Assessment = z.infer<typeof assessmentSchema>;

function* itemsIn(lines: readonly unknown[]): Generator<unknown, void> {
  for (const line of lines) yield* evidenceLine.parse(line).evidenceItem;
}

/** Returns undefined when the response identity or evidence graph is invalid. */
export function parseSepio(
  value: unknown,
  uuid: string,
):
  | {
      header: VariantHeader;
      assessments: Assessment[];
      specification: z.infer<typeof specificationSchema>;
    }
  | undefined {
  try {
    const root = document.parse(value);
    if (root.uuid.toLowerCase() !== uuid) return undefined;
    const assessments: Assessment[] = [];

    const stack: { items: Generator<unknown, void>; owner: Assessment | undefined }[] = [
      { items: itemsIn(root.evidenceLine), owner: undefined },
    ];
    for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
      const next = frame.items.next();
      if (next.done) {
        stack.pop();
        continue;
      }
      const raw = next.value;
      const item = evidenceItem.parse(raw);
      let current = frame.owner;
      if (item.type === 'CriterionAssessment') {
        const found = assessment.parse(raw);
        const outcome = found.statementOutcome.label;
        // SEPIO can put the applied strength in the criterion label metadata for a met assessment.
        const strength =
          found.strength?.label ??
          (outcome === 'Met' ? found.criterion.defaultStrength?.label : undefined);
        current = {
          assessment_id: found.id,
          criterion: found.criterion.label,
          ...(strength === undefined ? {} : { strength }),
          outcome,
          contribution_dates: [],
          comments: [],
        };
        assessments.push(current);
      }
      if (current) {
        for (const entry of item.contribution ?? []) {
          const identity = {
            evidence_item_id: item.id ?? item['@id'] ?? null,
            evidence_item_type: item.type,
          };
          if (entry.contributionDate)
            current.contribution_dates.push({ ...identity, date: entry.contributionDate.date });
          for (const comment of typeof entry.comments === 'string'
            ? [entry.comments]
            : (entry.comments ?? [])) {
            current.comments.push({ ...identity, comment });
          }
        }
      }
      if (item.evidenceLine) stack.push({ items: itemsIn(item.evidenceLine), owner: current });
    }
    const caid = /^CAR:(CA\d+)$/.exec(root.variant?.id ?? '')?.[1] ?? null;
    const mondo = /^MONDO:\d{7}$/.test(root.condition?.id ?? '')
      ? (root.condition?.id ?? null)
      : null;
    const clinvar =
      root.variant?.relatedIdentifier?.flatMap(({ id }) => {
        const match = /^(?:ClinVar|CV):(\d+)$/i.exec(id ?? '')?.[1];
        return match ? [match] : [];
      })[0] ?? null;
    const header: VariantHeader = {
      uuid,
      title:
        root.variant?.relatedIdentifier?.find(({ label }) => label !== undefined)?.label ?? null,
      caid,
      clinvar_variation_id: clinvar,
      gene: null,
      hgnc_id: null,
      condition: root.condition?.label ?? null,
      mondo_id: mondo,
      classification: root.statementOutcome?.label ?? null,
      moi: null,
      criteria_met: assessments
        .filter(({ outcome }) => outcome === 'Met')
        .map(({ criterion }) => criterion),
      criteria_not_met: assessments
        .filter(({ outcome }) => outcome === 'Not Met')
        .map(({ criterion }) => criterion),
      vcep: null,
      guideline_url: root.assertionMethod?.['@id'] ?? null,
      approval_date: null,
      published_date: null,
      retracted: null,
      report_url: `https://erepo.clinicalgenome.org/evrepo/ui/classification/${uuid}`,
    };
    const method = root.assertionMethod;
    const specification = method
      ? {
          label: nonempty.safeParse(method.label).data ?? null,
          version: nonempty.safeParse(method.version).data ?? null,
          url: method['@id'] ?? null,
        }
      : null;
    return { header, assessments, specification };
  } catch (error) {
    if (error instanceof z.ZodError) return undefined;
    throw error;
  }
}
