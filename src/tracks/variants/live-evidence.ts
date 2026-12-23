/** src/tracks/variants/live-evidence.ts — fixed-host, paced requests for registry identities and SEPIO. */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import type { VariantHeader } from './classifications.js';
import { getJson } from './live-request.js';
import { type Assessment, parseSepio } from './sepio.js';
import type { HgvsResolution } from './variant-queries.js';

const evidencePacer = createPacer({
  name: 'clingen-evidence',
  maxConcurrent: 2,
  minStartGapMs: 150,
  maxQueueDepth: 40,
  cooldown: { baseMs: 500, maxMs: 3_000 },
});
const registryPacer = createPacer({
  name: 'clingen-registry',
  maxConcurrent: 2,
  minStartGapMs: 150,
  maxQueueDepth: 40,
  cooldown: { baseMs: 500, maxMs: 3_000 },
});
const maxRegistryBytes = 2 * 1024 * 1024;
const maxEvidenceBytes = 8 * 1024 * 1024;

const registryIdentity = z.object({ '@id': z.string(), errorType: z.never().optional() });
const registryProteinLinks = z.object({
  externalRecords: z.object({ ClinVarVariations: z.array(z.unknown()) }),
});
const registryClinvarLink = z.object({ variationId: z.int().positive() });
const registryRejection = z.object({
  errorType: z.string().trim().min(1),
  message: z.string().trim().min(1),
});
type RegistryResolution =
  HgvsResolution | { rejected: z.infer<typeof registryRejection> } | { proteinAllele: string };

/** Extract usable links without making optional external records part of identity validation. */
function proteinResolution(proteinAllele: string, json: unknown): RegistryResolution {
  const links = registryProteinLinks.safeParse(json);
  if (!links.success) return { proteinAllele };
  const ids = new Set<string>();
  for (const link of links.data.externalRecords.ClinVarVariations) {
    const parsed = registryClinvarLink.safeParse(link);
    if (parsed.success) ids.add(String(parsed.data.variationId));
  }
  if (!ids.size) return { proteinAllele };
  return {
    resolved_via: 'allele_registry_protein',
    protein_allele: proteinAllele,
    clinvar_variation_ids: [...ids].sort(),
  };
}

/** Resolves a local HGVS miss without treating unexpected responses as absent alleles. */
export async function resolveHgvs(hgvs: string, signal: AbortSignal): Promise<RegistryResolution> {
  const url = new URL('https://reg.clinicalgenome.org/allele');
  url.searchParams.set('hgvs', hgvs);
  try {
    const response = await getJson(url, registryPacer, maxRegistryBytes, signal, true);
    if (response.kind === 'response' && response.status === 400) {
      const rejected = registryRejection.safeParse(response.json);
      if (rejected.success) return { rejected: rejected.data };
    }
    if (response.kind === 'response' && response.status === 200) {
      const identity = registryIdentity.safeParse(response.json);
      if (identity.success) {
        if (identity.data['@id'] === '_:CA') return { resolved_via: 'unresolved' };
        const allele = /^https?:\/\/reg\.genome\.network\/allele\/((?:CA|PA)\d+)$/.exec(
          identity.data['@id'],
        )?.[1];
        if (allele?.startsWith('PA')) return proteinResolution(allele, response.json);
        if (allele) return { resolved_via: 'allele_registry', caid: allele };
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
  }
  throw serviceUnavailable('The Allele Registry lookup could not be confirmed.', {
    reason: 'allele_resolution_unavailable',
  });
}

export const criteriaFailure = z.enum([
  'not_found_upstream',
  'upstream_timeout',
  'upstream_unavailable',
  'queue_full',
  'invalid_response',
]);
type CriteriaResult =
  | { kind: 'live'; header: VariantHeader; assessments: Assessment[] }
  | { kind: 'unavailable'; reason: z.infer<typeof criteriaFailure> };

/** Retrieves and validates live evidence against one exact classification UUID. */
export async function criteria(uuid: string, signal: AbortSignal): Promise<CriteriaResult> {
  const url = new URL(
    `https://erepo.clinicalgenome.org/evrepo/api/classification/${encodeURIComponent(uuid)}`,
  );
  try {
    const response = await getJson(url, evidencePacer, maxEvidenceBytes, signal);
    if (response.kind === 'not_found') return { kind: 'unavailable', reason: 'not_found_upstream' };
    const parsed = response.kind === 'response' ? parseSepio(response.json, uuid) : undefined;
    return parsed
      ? { kind: 'live', ...parsed }
      : { kind: 'unavailable', reason: 'invalid_response' };
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
    if (error.data?.reason === 'pacer_shed') return { kind: 'unavailable', reason: 'queue_full' };
    return {
      kind: 'unavailable',
      reason: error.code === JsonRpcErrorCode.Timeout ? 'upstream_timeout' : 'upstream_unavailable',
    };
  }
}
