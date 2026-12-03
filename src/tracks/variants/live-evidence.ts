/** src/tracks/variants/live-evidence.ts — fixed-host, paced requests for registry identities and SEPIO. */
import { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import { createPacer, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { DocumentReadError, readDocument } from '../../shared/read-document.js';
import type { VariantHeader } from './classifications.js';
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

type FetchResult =
  | { kind: 'response'; status: 200 | 400; json: unknown }
  | { kind: 'not_found' | 'invalid_response' };

function getJson(
  url: URL,
  pacer: typeof evidencePacer,
  maxBytes: number,
  signal: AbortSignal,
  acceptBadRequest = false,
): Promise<FetchResult> {
  return withRetry(
    ({ signal: attemptSignal }) =>
      pacer.run(
        async (pacedSignal): Promise<FetchResult> => {
          const deadline = AbortSignal.any([pacedSignal, AbortSignal.timeout(5_000)]);
          try {
            const response = await fetch(url, {
              signal: deadline,
              redirect: 'error',
              headers: { accept: 'application/json' },
            });
            const status = response.status;
            if (!response.ok && !(acceptBadRequest && status === 400)) {
              await response.body?.cancel();
              if (response.status === 404) return { kind: 'not_found' };
              const retryAfter = response.headers.get('retry-after');
              if (status === 429)
                throw rateLimited('ClinGen live endpoint throttled the request.', { retryAfter });
              throw serviceUnavailable('ClinGen live endpoint did not return data.', {
                retryAfter,
                retryable: [408, 500, 502, 503, 504].includes(status),
              });
            }
            if (status !== 200 && status !== 400) {
              await response.body?.cancel();
              return { kind: 'invalid_response' };
            }
            const body = await readDocument(response, maxBytes, deadline);
            try {
              const json: unknown = JSON.parse(body);
              return { kind: 'response', status, json };
            } catch (error) {
              if (error instanceof SyntaxError) return { kind: 'invalid_response' };
              throw error;
            }
          } catch (error) {
            pacedSignal.throwIfAborted();
            if (deadline.aborted)
              throw new McpError(JsonRpcErrorCode.Timeout, 'ClinGen live endpoint timed out.');
            if (error instanceof DocumentReadError) {
              if (error.reason !== 'incomplete') return { kind: 'invalid_response' };
              throw serviceUnavailable('ClinGen live endpoint returned an incomplete document.');
            }
            if (error instanceof McpError) throw error;
            if (error instanceof TypeError)
              throw serviceUnavailable(
                'Could not connect to the ClinGen live endpoint.',
                {},
                { cause: error },
              );
            throw error;
          }
        },
        { signal: attemptSignal ?? signal, maxWaitMs: 10_000 },
      ),
    {
      signal,
      deadlineMs: 15_000,
      baseDelayMs: 500,
      maxDelayMs: 3_000,
      maxRetries: 2,
      operation: 'clingen_live_read',
    },
  );
}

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
  | HgvsResolution
  | { rejected: z.infer<typeof registryRejection> }
  | { proteinAllele: string };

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
    return {
      kind: 'unavailable',
      reason: error.code === JsonRpcErrorCode.Timeout ? 'upstream_timeout' : 'upstream_unavailable',
    };
  }
}
