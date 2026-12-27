/** @fileoverview Actionability empty-selector diagnostics against a populated mirror. */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { getActionability } from '@/mcp-server/tools/definitions/get-actionability.tool.js';
import { sourceUrls } from '@/store/download-source.js';
import { closeStore, configureStore, readView, refreshMirror } from '@/store/mirror-store.js';
import { actionabilityCohorts } from '@/tracks/actionability/actionability.js';
import { sourceBodies } from './sources.js';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'clingen-actionability-filters-'));
  configureStore(actionabilityCohorts, {
    directory,
    fetch: async (input) => {
      const url = String(input);
      const source = Object.entries(sourceUrls).find(([, value]) => url === value)?.[0];
      if (source === 'actionability_pediatric') return new Response(null, { status: 404 });
      if (source === 'consensus_adult')
        return new Response(
          sourceBodies.consensus_adult.replace('\tStrong\t', '\tStrong Actionability\t'),
        );
      if (source && Object.hasOwn(sourceBodies, source))
        return new Response(sourceBodies[source as keyof typeof sourceBodies]);
      throw new Error(`Unexpected fixture request: ${url}`);
    },
  });
  await refreshMirror();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  closeStore();
  await rm(directory, { recursive: true, force: true });
});

async function search(input: Record<string, unknown>) {
  const result = await runToolContract(getActionability, input);
  expect(result.isError).not.toBe(true);
  const [block] = result.content;
  if (block?.type !== 'text') throw new Error('Expected text content');
  expect(JSON.parse(block.text)).toEqual(result.structuredContent);
  return getActionability.output.parse(result.structuredContent);
}

const report = {
  '@id': 'https://actionability.clinicalgenome.org/ac/Adult/api/sepio/doc/AC10',
  id: 'CG-AC:AC10',
  type: 'ClinicalActionabilityReport',
  clinicalActionabilityProfile: { releaseNum: '2', releaseDate: 'Wed, 01 Jan 2025 00:00:00 -0000' },
};

it('keeps ordinary AC lookups entirely local', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const result = await search({ curation_id: 'AC10' });
  expect(result.items[0]).toMatchObject({
    context_iri: report['@id'],
    release: '2',
    release_date: '2025-01-01',
  });
  expect(result.items[0]).not.toHaveProperty('evidence');
  expect(request).not.toHaveBeenCalled();
});

it('applies the release cutoff to counts, tied pages, and retraction diagnostics', async () => {
  const first = await search({ released_since: '2025-01-01', limit: 1 });
  expect(first).toMatchObject({
    total: 3,
    complete: false,
    items: [{ curation_id: 'AC10', latest_search_date: '2019-03-11' }],
    filters: { released_since: '2025-01-01' },
  });
  const cursor = z.string().parse(first.next_cursor);
  expect((await search({ released_since: '2025-01-01', cursor })).items).toMatchObject([
    { curation_id: 'AC12', latest_search_date: null },
    { curation_id: 'AC13', latest_search_date: null },
  ]);
  const mismatch = await runToolContract(getActionability, {
    released_since: '2024-12-31',
    cursor,
  });
  expect(mismatch.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_cursor' } },
  });
  const excluded = await search({ curation_id: 'AC11', released_since: '2025-01-02' });
  expect(excluded.notices.join(' ')).toContain('released_since');
  expect(excluded.notices.join(' ')).not.toContain('was retracted');
  expect((await search({ curation_id: 'AC10', released_since: '  ' })).total).toBe(1);
  for (const released_since of ['2025-02-29', '2025-01-01T00:00:00Z']) {
    const bad = await runToolContract(getActionability, { released_since });
    expect(bad.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_arguments' } },
    });
    expect(JSON.stringify(bad.content)).toContain('released_since');
  }
});

it('fetches only matching contexts and keeps full narratives, recommendations and shared citations', async () => {
  const statement = { evidenceDomainTag: 'History', publication: ['CG-AC:RF1'] };
  const request = vi.fn(async () =>
    Response.json({
      ...report,
      evidenceStatements: {
        evidenceNarratives: [{ ...statement, narrative: 'Line 1\nLine 2' }],
        tieredEvidenceNarratives: [
          { evidenceDomainTag: 'Risk', evidenceSourceTier: 'Not provided', narrative: 'Tiered' },
        ],
        tieredRecommendations: [
          { ...statement, evidenceSourceTier: '1', recommendation: 'Guideline' },
        ],
      },
      references: [
        { id: 'CG-AC:RF1', citation: 'Reference', xdbref: ['GeneReview:ABC', 'PMID:123'] },
      ],
    }),
  );
  vi.stubGlobal('fetch', request);
  const invalid = await runToolContract(getActionability, {
    gene: 'ALPHA',
    include_evidence: true,
  });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_filter' } },
  });
  expect(JSON.stringify(invalid.content)).toContain('curation_id');
  const filters = {
    include_evidence: true,
    curation_id: 'ac10',
    released_since: '2025-01-01',
    consensus: 'Strong Actionability',
  };
  expect((await search({ ...filters, gene: 'BETA' })).total).toBe(0);
  expect(request).not.toHaveBeenCalled();
  const result = await search({ ...filters, gene: 'ALPHA' });
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(
    new URL(report['@id']),
    expect.objectContaining({ redirect: 'error' }),
  );
  expect(result.items[0]).toMatchObject({
    curation_id: 'AC10',
    evidence: {
      status: 'available',
      narratives: [
        { domain: 'History', tier: null, text: 'Line 1\nLine 2', reference_ids: ['CG-AC:RF1'] },
        { domain: 'Risk', tier: 'Not provided', text: 'Tiered', reference_ids: [] },
      ],
      recommendations: [{ tier: '1', recommendation: 'Guideline', reference_ids: ['CG-AC:RF1'] }],
      references: [{ id: 'CG-AC:RF1', citation: 'Reference', pmid: 'PMID:123', url: null }],
    },
  });
});

it.each([
  [report, 'none_published', undefined],
  [{ ...report, id: 'CG-AC:AC11' }, 'unavailable', 'identity_mismatch'],
  [
    {
      ...report,
      clinicalActionabilityProfile: { ...report.clinicalActionabilityProfile, releaseNum: '3' },
    },
    'unavailable',
    'release_mismatch',
  ],
  [
    { ...report, evidenceStatements: { evidenceNarratives: [{}] } },
    'unavailable',
    'invalid_response',
  ],
  [null, 'unavailable', 'not_found'],
] as const)(
  'preserves the mirrored curation when evidence is absent or unverified (%s)',
  async (body, status, reason) => {
    vi.stubGlobal('fetch', async () =>
      body ? Response.json(body) : new Response(null, { status: 404 }),
    );
    const item = (await search({ curation_id: 'AC10', include_evidence: true })).items[0];
    expect(item).toMatchObject({
      curation_id: 'AC10',
      release: '2',
      evidence: { status, ...(reason && { reason }) },
    });
  },
);

it('keeps caller cancellation distinct from an evidence timeout', async () => {
  vi.useFakeTimers();
  const caller = new AbortController();
  vi.stubGlobal('fetch', async (_url: URL, init: RequestInit) => {
    caller.abort();
    init.signal?.throwIfAborted();
    throw new Error('Missing cancellation signal');
  });
  const pending = runToolContract(
    getActionability,
    { curation_id: 'AC10', include_evidence: true },
    { context: { signal: caller.signal } },
  );
  await vi.runAllTimersAsync();
  expect((await pending).structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
});

it('returns the mirrored release if the evidence read times out', async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    async (_url: URL, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        const signal = init.signal;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  );
  const pending = search({ curation_id: 'AC10', include_evidence: true });
  await vi.runAllTimersAsync();
  expect((await pending).items).toMatchObject([
    { release: '2', evidence: { status: 'unavailable', reason: 'timeout' } },
  ]);
});

it('names individually empty Actionability selectors in the available scope', async () => {
  const result = await search({ gene: 'ALPHA', curation_id: 'AC11', condition: 'MONDO:9999999' });
  expect(result).toMatchObject({ items: [], total: 0, complete: false });
  expect(result.notices).toEqual([
    expect.stringContaining('Partial coverage'),
    'Filters with no matches in the available summaries: curation_id, condition.',
    expect.stringContaining('include_retracted'),
  ]);
  const retracted = await search({ curation_id: 'AC11', include_retracted: true });
  expect(retracted).toMatchObject({ total: 1, items: [{ curation_id: 'AC11', retracted: true }] });
});

it('explains an empty intersection when the individual selectors match different pairs', async () => {
  const result = await search({ gene: 'ALPHA', condition: 'Beta syndrome', context: 'adult' });
  expect(result).toMatchObject({ items: [], total: 0, complete: true });
  expect(result.notices).toEqual([
    'The selected filters have no matches in combination in the available summaries.',
    expect.stringContaining('include_retracted'),
  ]);
});

it('preserves every subject when gene and disease select one pair', async () => {
  const result = await search({ gene: 'ALPHA', condition: 'MONDO:0000001', context: 'adult' });
  expect(result.items[0]?.subjects.map(({ gene }) => gene)).toEqual(['OLDALPHA', 'BETA']);
});

it('selects consensus on the same pair and emits a working-group report URL', async () => {
  const filters = { consensus: 'Strong Actionability', context: 'adult' };
  const result = await search(filters);
  expect(result).toMatchObject({
    total: 1,
    filters,
    items: [
      {
        curation_id: 'AC10',
        report_url: 'https://actionability.clinicalgenome.org/ac/Adult/ui/stg2SummaryRpt?doc=AC10',
      },
    ],
  });
  expect(result.items[0]?.subjects).toHaveLength(2);
  expect((await search({ ...filters, gene: 'BETA' })).total).toBe(0);
  expect((await search({ ...filters, condition: 'MONDO:0000002' })).total).toBe(0);
  expect((await search({ ...filters, condition: 'Alpha disorder' })).total).toBe(1);
  const title = { context: 'adult', condition: 'Combined disorder review', gene: 'ALPHA' };
  expect((await search(title)).total).toBe(1);
  const byTitle = await search({ ...title, consensus: filters.consensus });
  expect(byTitle.total).toBe(0);
  expect(byTitle.notices).toContain(
    'With a consensus filter, use the subject’s disease name, or select the curation directly with curation_id.',
  );
  const invalid = await runToolContract(getActionability, { consensus: 'unknown' });
  expect(invalid.isError).toBe(true);
  expect(JSON.stringify(invalid.content)).toContain('actionability_assertions');
});

it('identifies a withdrawn match only when the requested selectors reach it', async () => {
  const withdrawn = await search({ curation_id: 'AC11', context: 'adult' });
  expect(withdrawn.notices.join(' ')).toMatch(/AC11.*retracted.*include_retracted/);
  expect((await search({ curation_id: 'AC99', context: 'adult' })).notices.join(' ')).not.toContain(
    'was retracted',
  );
});

it('canonicalizes case and whitespace before matching a consensus', async () => {
  const query = { context: 'adult', consensus: 'Strong Actionability' };
  const exact = await search(query);
  expect(exact.total).toBe(1);
  expect(exact.filters.consensus).toBe('Strong Actionability');
  expect(await search({ ...query, consensus: '  sTrOnG\t  ACTIONABILITY ' })).toEqual(exact);
});

it('requires a restart for a cursor signed with the 0.2.0 lowercase MONDO selector', async () => {
  const filters = {
    condition: 'mondo:0000001',
    context: 'adult',
    include_retracted: true,
  } as const;
  const first = await search({ ...filters, limit: 1 });
  expect(first.total).toBe(3);
  const current = z.string().parse(first.next_cursor);
  const [, , position] = z
    .tuple([z.literal(1), z.string(), z.array(z.union([z.string(), z.number()]))])
    .parse(JSON.parse(Buffer.from(current, 'base64url').toString()));
  const generation = readView((view) =>
    view.generation(['actionability_adult', 'consensus_adult', 'hgnc']),
  );
  const signature = createHash('sha256')
    .update(JSON.stringify(['actionability', filters, generation]))
    .digest('base64url');
  const legacy = Buffer.from(JSON.stringify([1, signature, position])).toString('base64url');
  const oldPage = await runToolContract(getActionability, { ...filters, cursor: legacy });
  expect(oldPage.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_cursor' } },
  });
  expect(JSON.stringify(oldPage.content)).toContain('without the cursor');
  const next = await search({ ...filters, condition: 'MONDO_0000001', cursor: current });
  expect(next.items).toHaveLength(2);
});

it('keeps a clamped page and a terminal page distinct from an empty search', async () => {
  const filters = { gene: 'ALPHA', context: 'adult', include_retracted: true };
  const capped = await search({ ...filters, limit: 101 });
  expect(capped).toMatchObject({ total: 2, limit: 100 });
  expect(capped.notices).toEqual([expect.stringContaining('100')]);
  const first = await search({ ...filters, limit: 1 });
  const decoded = Buffer.from(z.string().parse(first.next_cursor), 'base64url').toString();
  const [version, binding] = z
    .tuple([z.literal(1), z.string(), z.unknown()])
    .parse(JSON.parse(decoded));
  const cursor = Buffer.from(JSON.stringify([version, binding, [0, 'adult', 'AC99']])).toString(
    'base64url',
  );
  const last = await search({ ...filters, limit: 1, cursor });
  expect(last).toMatchObject({
    total: 2,
    items: [],
    has_more: false,
    next_cursor: null,
    notices: [],
  });
});
