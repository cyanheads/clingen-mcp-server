/** src/tracks/actionability/evidence.ts — read a release-matched ClinGen actionability report. */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createLivePacer, getJson } from '../variants/live-request.js';
import type { Curation } from './curation.js';

const pacer = createLivePacer('clingen-actionability');
const maxReportBytes = 8 * 1024 * 1024;
const statement = z.object({
  evidenceDomainTag: z.string(),
  evidenceSourceTier: z.string().optional(),
  publication: z.array(z.string()).optional(),
});
const narrative = statement.extend({ narrative: z.string().optional() });
const recommendation = statement.extend({ recommendation: z.string().optional() });
const reportSchema = z.object({
  '@id': z.string(),
  id: z.string(),
  type: z.literal('ClinicalActionabilityReport'),
  clinicalActionabilityProfile: z.object({
    releaseNum: z.string().optional(),
    releaseDate: z.string(),
  }),
  evidenceStatements: z
    .strictObject({
      evidenceNarratives: z.array(narrative).optional(),
      tieredEvidenceNarratives: z.array(narrative).optional(),
      tieredRecommendations: z.array(recommendation).optional(),
    })
    .optional(),
  references: z
    .array(
      z.object({
        id: z.string(),
        citation: z.string().optional(),
        webUrl: z.string().optional(),
        xdbref: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});

const fields = z.object({
  domain: z.string().describe('Evidence domain as published.'),
  tier: z
    .string()
    .nullable()
    .describe('Source tier as published, or null for an untiered statement.'),
  reference_ids: z.array(z.string()).describe('Publication IDs cited by this statement.'),
});
const reference = z.object({
  id: z.string().describe('ClinGen publication identifier.'),
  citation: z.string().nullable().describe('Published citation, when supplied.'),
  pmid: z.string().nullable().describe('PMID-prefixed PubMed identifier, when supplied.'),
  url: z.string().nullable().describe('Source publication URL, when supplied.'),
});
const unavailable = z
  .object({
    status: z.literal('unavailable').describe('The live report could not be read or verified.'),
    reason: z
      .enum([
        'not_found',
        'invalid_response',
        'identity_mismatch',
        'release_mismatch',
        'timeout',
        'queue_full',
        'rate_limited',
        'service_unavailable',
      ])
      .describe('Why this context has no verified evidence.'),
  })
  .describe('Unverified evidence. Keep the mirrored curation and retry or inspect its report URL.');

/** The absence of published statements is meaningful only after verifying the report. */
export const actionEvidence = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available').describe('The report contains evidence statements.'),
      narratives: z
        .array(
          fields
            .extend({
              text: z
                .string()
                .nullable()
                .describe('Full narrative, or null if only the domain is published.'),
            })
            .describe('One narrative and the publications supporting it.'),
        )
        .describe('Narratives from both untiered and tiered sections.'),
      recommendations: z
        .array(
          fields
            .extend({
              recommendation: z
                .string()
                .nullable()
                .describe('Full recommendation, or null if the statement has no text.'),
            })
            .describe('One recommendation and the publications supporting it.'),
        )
        .describe('Tiered guideline recommendations.'),
      references: z
        .array(reference.describe('A publication from the working group’s evidence report.'))
        .describe('Unique references in this context’s report.'),
    })
    .describe('Live evidence matching this release.'),
  z
    .object({
      status: z.literal('none_published').describe('This report has no evidence statements.'),
    })
    .describe('Verified report without statements.'),
  unavailable,
]);
type Evidence = z.infer<typeof actionEvidence>;

function statementFields(item: z.infer<typeof statement>) {
  return {
    domain: item.evidenceDomainTag,
    tier: item.evidenceSourceTier ?? null,
    reference_ids: item.publication ?? [],
  };
}

function parseEvidence(raw: unknown, item: Curation): Evidence {
  const parsed = reportSchema.safeParse(raw);
  if (!parsed.success) return { status: 'unavailable', reason: 'invalid_response' };
  const report = parsed.data;
  if (report['@id'] !== item.context_iri || report.id !== `CG-AC:${item.curation_id}`)
    return { status: 'unavailable', reason: 'identity_mismatch' };
  const profile = report.clinicalActionabilityProfile;
  if (
    (profile.releaseNum ?? null) !== item.release ||
    Date.parse(profile.releaseDate) !== Date.parse(item.release_date)
  )
    return { status: 'unavailable', reason: 'release_mismatch' };
  const sections = report.evidenceStatements;
  const narratives = [
    ...(sections?.evidenceNarratives ?? []),
    ...(sections?.tieredEvidenceNarratives ?? []),
  ].map((row) => ({ ...statementFields(row), text: row.narrative ?? null }));
  // AC127 includes a tier and domain with no recommendation text.
  const recommendations = (sections?.tieredRecommendations ?? []).map((row) => ({
    ...statementFields(row),
    recommendation: row.recommendation ?? null,
  }));
  if (!narratives.length && !recommendations.length) return { status: 'none_published' };
  const references = new Map<string, z.infer<typeof reference>>();
  for (const row of report.references ?? []) {
    const pmid = row.xdbref?.find((id) => /^PMID:\d+$/.test(id)) ?? null;
    const entry = { id: row.id, citation: row.citation ?? null, pmid, url: row.webUrl ?? null };
    const previous = references.get(row.id);
    if (
      previous &&
      (entry.citation !== previous.citation ||
        entry.pmid !== previous.pmid ||
        entry.url !== previous.url)
    )
      return { status: 'unavailable', reason: 'invalid_response' };
    references.set(row.id, entry);
  }
  return { status: 'available', narratives, recommendations, references: [...references.values()] };
}

/** Fetch the fixed ClinGen endpoint after the mirror read transaction has closed. */
export async function readActionEvidence(item: Curation, signal: AbortSignal): Promise<Evidence> {
  const group = item.context === 'adult' ? 'Adult' : 'Pediatric';
  const url = new URL(
    `https://actionability.clinicalgenome.org/ac/${group}/api/sepio/doc/${encodeURIComponent(item.curation_id)}`,
  );
  if (url.href !== item.context_iri) return { status: 'unavailable', reason: 'identity_mismatch' };
  try {
    const result = await getJson(url, pacer, maxReportBytes, signal);
    signal.throwIfAborted();
    if (result.kind !== 'response') return { status: 'unavailable', reason: result.kind };
    return parseEvidence(result.json, item);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
    if (error.data?.reason === 'pacer_shed') return { status: 'unavailable', reason: 'queue_full' };
    if (error.code === JsonRpcErrorCode.Timeout)
      return { status: 'unavailable', reason: 'timeout' };
    if (error.code === JsonRpcErrorCode.RateLimited)
      return { status: 'unavailable', reason: 'rate_limited' };
    if (error.code === JsonRpcErrorCode.ServiceUnavailable)
      return { status: 'unavailable', reason: 'service_unavailable' };
    throw error;
  }
}
