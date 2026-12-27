/** src/tracks/variants/criteria-registry.ts — verify Registry identity, provenance and release state. */
import { z } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createLivePacer, getJson } from './live-request.js';

const base = 'https://cspec.genome.network/cspec/SequenceVariantInterpretation';
const pacer = createLivePacer('clingen-cspec');
const text = z.string().min(1);
const state = z.object({ current: z.boolean(), name: text });
const identity = {
  entId: z.string().regex(/^GN\d+$/),
  ldhId: z.string().regex(/^\d+$/),
  entType: z.literal('SequenceVariantInterpretation'),
  ldFor: z.object({ Organization: z.array(z.object({ entId: text })).min(1) }),
};
const link = z.object({ entId: text });
const genes = z.array(link).optional();
const listingEntry = z.object({
  ...identity,
  entContent: z.object({ states: z.array(state).optional(), version: text.optional() }),
  ld: z.object({ Gene: genes }).optional(),
});
const countSchema = z.object({ data: z.object({ entCount: z.int().positive() }) });
const pageSchema = z.object({ data: z.array(listingEntry).min(1) });
const instructions = z.union([z.string(), z.array(z.string())]).nullish();
const criterion = z.object({
  label: text,
  applicability: text.optional(),
  gene: z.array(text).optional(),
  disease: z.array(text).optional(),
  instructionsToUse: instructions,
  originalACMGSummary: z.string(),
  additionalComments: z.string().nullish(),
  additioanlComments: z.string().nullish(),
  additonalComments: z.string().nullish(),
  strengthDescriptor: z
    .array(
      z.object({
        strength: text,
        applicability: text,
        text: z.string(),
        instructionsToUse: instructions,
      }),
    )
    .min(1),
});
const released = z.object({
  data: z.object({
    ...identity,
    entContent: z.object({ title: text, approvedOn: text, version: text, states: z.array(state) }),
    ld: z.object({
      Gene: genes,
      Disease: z
        .array(
          link.extend({
            entContent: z.object({ MONDO: z.object({ lbl: text }).optional() }).optional(),
          }),
        )
        .optional(),
      CriteriaCode: z.array(z.object({ entContent: criterion })).min(1),
    }),
  }),
});

function current(states: z.infer<typeof state>[]) {
  const active = states.filter((s) => s.current);
  return active.length === 1 ? active[0]?.name : undefined;
}

function incomplete(): never {
  throw serviceUnavailable('The Criteria Specification Registry listing could not be verified.', {
    reason: 'registry_unavailable',
  });
}

type Read = (path: string) => Promise<unknown>;

/** Count and listing are independent. A short page or a repeated page cannot certify absence. */
async function catalog(read: Read) {
  const size = 300;
  const page = (pg: number) => read(`/id?detail=med&pgSize=${size}&pg=${pg}`);
  const [count, first] = await Promise.all([read(''), page(1)]);
  const total = countSchema.safeParse(count).data?.data.entCount;
  if (!total) incomplete();
  const entries = new Map<string, z.infer<typeof listingEntry>>();
  const numeric = new Set<string>();
  for (let pg = 1; entries.size < total; pg++) {
    const rows = pageSchema.safeParse(pg === 1 ? first : await page(pg)).data?.data;
    if (!rows) incomplete();
    for (const entry of rows) {
      const states = entry.entContent.states;
      if (
        entries.has(entry.entId) ||
        numeric.has(entry.ldhId) ||
        // The Registry's original ACMG guideline has no panel release history.
        (!states && entry.entId !== 'GN001') ||
        (states && !current(states))
      )
        incomplete();
      numeric.add(entry.ldhId);
      entries.set(entry.entId, entry);
    }
    if (entries.size > total || (rows.length < size && entries.size < total)) incomplete();
  }
  return [...entries.values()];
}

function rules(doc: z.infer<typeof released>['data'], codes: Set<string>) {
  return doc.ld.CriteriaCode.flatMap(({ entContent: c }) => {
    if (codes.size && !codes.has(c.label.toUpperCase())) return [];
    return [
      {
        code: c.label,
        applicability: c.applicability ?? null,
        genes: c.gene ?? null,
        diseases: c.disease ?? null,
        strengths: c.strengthDescriptor
          .filter((s) => s.applicability.toLowerCase().startsWith('applicable'))
          .map((s) => ({
            strength: s.strength,
            applicability: s.applicability,
            ...(codes.size ? { text: s.text, instructions: s.instructionsToUse ?? null } : {}),
          })),
        ...(codes.size
          ? {
              instructions: c.instructionsToUse ?? null,
              original_summary: c.originalACMGSummary,
              comments: c.additionalComments ?? c.additioanlComments ?? c.additonalComments ?? null,
            }
          : {}),
      },
    ];
  });
}

type Selection = {
  organization: string;
  gene: string | undefined;
  id: string | undefined;
  version: string | undefined;
  codes: Set<string>;
};

/** One shared deadline covers the catalog, every selected document and time spent in the queue. */
export async function registryRules(
  { organization, gene, id, version, codes }: Selection,
  signal: AbortSignal,
) {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  const read: Read = async (path) => {
    try {
      const value = await getJson(new URL(base + path), pacer, 8 * 1024 * 1024, budget);
      signal.throwIfAborted();
      return value.kind === 'response' ? value.json : undefined;
    } catch (error) {
      signal.throwIfAborted();
      if (!budget.aborted && !(error instanceof McpError)) throw error;
      return;
    }
  };
  const candidates = (await catalog(read)).filter(
    (x) =>
      x.ldFor.Organization.some((o) => o.entId === organization) &&
      x.entContent.states?.some((s) => s.name === 'Released') &&
      (!id || x.entId === id || x.ldhId === id) &&
      (!gene || x.ld?.Gene?.some((g) => g.entId.toUpperCase() === gene)),
  );
  const notices: string[] = [];
  if (!candidates.length)
    notices.push(
      'No published specification matches these selectors. Check the panel, gene and specification ID.',
    );
  if (version && candidates.length > 1) {
    notices.push(
      `Choose one specification_id before requesting a version: ${candidates.map((x) => x.entId).join(', ')}.`,
    );
    return { items: [], notices, unavailable_ids: [], coverage_complete: false };
  }
  const documents = await Promise.all(
    candidates.map(async (entry) => {
      const under_revision = current(entry.entContent.states ?? []) !== 'Released';
      const requested = version ?? entry.entContent.version;
      if (!requested) return;
      const path = `/id/${entry.entId}${version || under_revision ? `/version/${encodeURIComponent(requested)}` : ''}`;
      const doc = released.safeParse(await read(path)).data?.data;
      if (
        !doc ||
        doc.entId !== entry.entId ||
        doc.ldhId !== entry.ldhId ||
        !doc.ldFor.Organization.some((o) => o.entId === organization) ||
        current(doc.entContent.states) !== 'Released' ||
        doc.entContent.version !== requested ||
        (gene && !doc.ld.Gene?.some((g) => g.entId.toUpperCase() === gene))
      )
        return;
      return {
        specification_id: doc.entId,
        ldh_id: doc.ldhId,
        url: base + path,
        title: doc.entContent.title,
        approved_on: doc.entContent.approvedOn,
        version: doc.entContent.version,
        state: 'Released' as const,
        under_revision,
        genes: doc.ld.Gene?.map((g) => g.entId) ?? null,
        diseases:
          doc.ld.Disease?.map((d) => ({ id: d.entId, label: d.entContent?.MONDO?.lbl ?? null })) ??
          null,
        criteria: rules(doc, codes),
      };
    }),
  );
  signal.throwIfAborted();
  const items = documents.filter((d) => d !== undefined);
  const unavailable_ids = candidates.flatMap((x, i) => (documents[i] ? [] : [x.entId]));
  if (unavailable_ids.length)
    notices.push(
      'A released document could not be verified for each unavailable ID. Check the version or retry the individual ID.',
    );
  for (const item of items) {
    const missing = [...codes].filter(
      (code) => !item.criteria.some((c) => c.code.toUpperCase() === code),
    );
    if (missing.length)
      notices.push(`${item.specification_id} ${item.version} does not list ${missing.join(', ')}.`);
  }
  return { items, unavailable_ids, coverage_complete: !unavailable_ids.length, notices };
}
