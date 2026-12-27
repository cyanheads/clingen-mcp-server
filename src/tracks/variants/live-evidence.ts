/** src/tracks/variants/live-evidence.ts — fixed-host, paced requests for registry identities and SEPIO. */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createLivePacer, getJson } from './live-request.js';
import { parseSepio } from './sepio.js';
import type { AlleleResolution } from './variant-queries.js';

const evidencePacer = createLivePacer('clingen-evidence');
const registryPacer = createLivePacer('clingen-registry');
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
type Rejection = { rejected: z.infer<typeof registryRejection>; selector: 'hgvs' | 'gnomad_id' };
type RegistryResolution = AlleleResolution | Rejection | { proteinAllele: string };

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

function unavailable() {
  return serviceUnavailable('The Allele Registry lookup could not be confirmed.', {
    reason: 'allele_resolution_unavailable',
  });
}

const allelePage = z.array(registryIdentity);
const registryId = /^https?:\/\/reg\.genome\.network\/allele\/((?:CA|PA)\d+)$/;

async function resolveExternal(
  selector: 'rsid' | 'gnomad_id',
  value: string,
  signal: AbortSignal,
): Promise<string[] | Rejection> {
  const url = new URL('https://reg.clinicalgenome.org/alleles');
  if (selector === 'rsid') url.searchParams.set('dbSNP.rs', value.slice(2));
  else url.searchParams.set('gnomAD_4.id', value);
  url.searchParams.set('fields', 'none+@id');
  const pageSize = 100;
  url.searchParams.set('limit', String(pageSize));
  const ids = new Set<string>();
  for (let skip = 0; ; skip += pageSize) {
    url.searchParams.set('skip', String(skip));
    const response = await getJson(new URL(url), registryPacer, maxRegistryBytes, signal, true);
    if (response.kind !== 'response') throw unavailable();
    const page = allelePage.safeParse(response.json);
    if (!page.success || response.status !== 200) {
      const rejection = registryRejection.safeParse(response.json);
      if (
        !skip &&
        selector === 'gnomad_id' &&
        rejection.success &&
        rejection.data.errorType === 'IncorrectReferenceAllele'
      ) {
        return { rejected: rejection.data, selector };
      }
      throw unavailable();
    }
    if (page.data.length > pageSize) throw unavailable();
    for (const item of page.data) {
      const id = registryId.exec(item['@id'])?.[1];
      if (!id?.startsWith('CA')) throw unavailable();
      ids.add(id);
    }
    if (page.data.length < pageSize) return [...ids].sort();
  }
}

async function resolveHgvs(hgvs: string, signal: AbortSignal): Promise<RegistryResolution> {
  const url = new URL('https://reg.clinicalgenome.org/allele');
  url.searchParams.set('hgvs', hgvs);
  const response = await getJson(url, registryPacer, maxRegistryBytes, signal, true);
  if (response.kind !== 'response') throw unavailable();
  if (response.status === 400) {
    const rejected = registryRejection.safeParse(response.json);
    if (!rejected.success) throw unavailable();
    return { rejected: rejected.data, selector: 'hgvs' };
  }
  const id = registryIdentity.safeParse(response.json).data?.['@id'];
  if (!id) throw unavailable();
  if (id === '_:CA') return { resolved_via: 'unresolved' };
  const allele = registryId.exec(id)?.[1];
  if (!allele) throw unavailable();
  if (allele.startsWith('PA')) return proteinResolution(allele, response.json);
  return { resolved_via: 'allele_registry', caid: allele };
}

/** One deadline spans the shared Registry queue, retries and all pages for these selectors. */
export async function resolveAlleles(
  selectors: { hgvs: string | undefined; rsid: string | undefined; gnomad_id: string | undefined },
  signal: AbortSignal,
): Promise<RegistryResolution> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 45_000);
  const budget = AbortSignal.any([signal, stop.signal]);
  try {
    const [hgvs, rsid, gnomad] = await Promise.all([
      selectors.hgvs ? resolveHgvs(selectors.hgvs, budget) : undefined,
      selectors.rsid ? resolveExternal('rsid', selectors.rsid, budget) : undefined,
      selectors.gnomad_id ? resolveExternal('gnomad_id', selectors.gnomad_id, budget) : undefined,
    ]);
    budget.throwIfAborted();
    if (hgvs && ('rejected' in hgvs || 'proteinAllele' in hgvs)) return hgvs;
    if (rsid && 'rejected' in rsid) return rsid;
    if (gnomad && 'rejected' in gnomad) return gnomad;
    return {
      ...(hgvs ?? { resolved_via: 'allele_registry_ids' as const }),
      ...(rsid && { rsid }),
      ...(gnomad && { gnomad_id: gnomad }),
    };
  } catch (error) {
    signal.throwIfAborted();
    if (!budget.aborted && !(error instanceof McpError)) throw error;
    throw unavailable();
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

export const criteriaFailure = z.enum([
  'not_found_upstream',
  'upstream_timeout',
  'upstream_unavailable',
  'queue_full',
  'invalid_response',
]);
type CriteriaResult =
  | ({ kind: 'live' } & NonNullable<ReturnType<typeof parseSepio>>)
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
