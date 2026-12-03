/** @fileoverview Actionability empty-selector diagnostics against a populated mirror. */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';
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
