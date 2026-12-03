/** tests/curations/selector-parity.test.ts — equivalent selectors and readable lookup results. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { type ZodType, z } from 'zod';
import { getActionability as actionability } from '@/mcp-server/tools/definitions/get-actionability.tool.js';
import { getDosageSensitivityTool as dosage } from '@/mcp-server/tools/definitions/get-dosage-sensitivity.tool.js';
import { getGeneValidityTool as validity } from '@/mcp-server/tools/definitions/get-gene-validity.tool.js';
import { listReference as reference } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { lookupGenes as lookup } from '@/mcp-server/tools/definitions/lookup-genes.tool.js';
import { searchVariantClassifications as variant } from '@/mcp-server/tools/definitions/search-variant-classifications.tool.js';
import { sourceUrls } from '@/store/download-source.js';
import { closeStore, configureStore, refreshMirror } from '@/store/mirror-store.js';
import { actionabilityCohorts } from '@/tracks/actionability/actionability.js';
import { sourceCurations } from '@/tracks/actionability/curation.js';
import { dosageCohorts } from '@/tracks/dosage/dosage.js';
import { validityCohort } from '@/tracks/validity/validity.js';
import { variantsCohort } from '@/tracks/variants/classifications.js';
import { sourceBodies } from './sources.js';

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'clingen-selector-parity-'));
  const sources = new Map(
    Object.entries(sourceBodies).map(([id, body]) => [
      sourceUrls[id as keyof typeof sourceUrls],
      body,
    ]),
  );
  const adult = sourceCurations.parse(JSON.parse(sourceBodies.actionability_adult));
  const withdrawal = adult.find(({ docId }) => docId === 'AC11')?.context.Adult?.genes?.[0]
    ?.diseases[0];
  if (!withdrawal)
    throw new Error('Expected the withdrawn actionability fixture to have a disease');
  delete withdrawal.label;
  sources.set(sourceUrls.actionability_adult, JSON.stringify(adult));
  configureStore([validityCohort, ...actionabilityCohorts, ...dosageCohorts, variantsCohort], {
    directory,
    fetch: async (input) => {
      const body = sources.get(String(input));
      if (!body) throw new Error(`Unexpected fixture URL: ${String(input)}`);
      return new Response(body);
    },
  });
  const { sources: status } = await refreshMirror();
  expect(status.filter(({ failure }) => failure)).toEqual([]);
});
afterAll(async () => {
  closeStore();
  await rm(directory, { recursive: true, force: true });
});

type Result = Awaited<ReturnType<typeof runToolContract>>;
function text(result: Result) {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}
function success<T>(result: Result, output: ZodType<T>) {
  expect(result.isError, text(result)).not.toBe(true);
  expect(JSON.parse(text(result))).toEqual(result.structuredContent);
  return output.parse(result.structuredContent);
}
function failure(result: Result, reason: string, hint: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.stringContaining(hint) } } },
  });
  expect(text(result)).toContain(hint);
}

it('preserves condition search forms, existing selectors and candidate ID order', async () => {
  for (const condition of ['mOnDo:0000001', '0000001', 'OMIM:600001', 'Alpha disorder']) {
    const first = success(
      await runToolContract(actionability, { condition, limit: 1 }),
      actionability.output,
    );
    expect(first.total).toBeGreaterThan(1);
    expect(first.next_cursor).toBeTruthy();
    const last = success(
      await runToolContract(actionability, { condition, limit: 100, cursor: first.next_cursor }),
      actionability.output,
    );
    expect(last.items).toHaveLength(first.total - 1);
    expect(last.has_more).toBe(false);
  }
  const inventory = success(
    await runToolContract(lookup, { genes: ['SHARED', 'hGnC:100', 'Unknown'] }),
    lookup.output,
  );
  expect(inventory.items).toMatchObject([
    { reason: 'ambiguous_symbol', candidates: ['HGNC:100', 'HGNC:200'] },
    { found: true, hgnc_id: 'HGNC:100' },
    { reason: 'unknown_gene', candidates: [] },
  ]);
  const exact = success(
    await runToolContract(validity, { disease: 'mOnDo:0000001', moi: ' aD ' }),
    validity.output,
  );
  expect(exact.total).toBe(2);
  expect(exact.filters).toMatchObject({ disease: 'MONDO:0000001', moi: 'AD' });
});

const page = z.object({
  items: z.array(z.unknown()),
  total: z.number(),
  limit: z.number(),
  next_cursor: z.string().nullable(),
  has_more: z.boolean(),
});
it.each([
  { tool: validity, key: 'disease', total: 2, cap: 500, hint: 'selector' },
  { tool: actionability, key: 'condition', total: 3, cap: 100, hint: 'clingen_list_reference' },
  { tool: variant, key: 'condition', total: 2, cap: 500, hint: 'accepted selector forms' },
] as const)(
  '$tool.name continues from colon-form and underscore-form MONDO IDs',
  async ({ tool, key, total, cap, hint }) => {
    const first = success(await runToolContract(tool, { [key]: 'MONDO:0000001', limit: 1 }), page);
    expect(first.total).toBe(total);
    expect(first.next_cursor).toBeTruthy();
    const mixedColon = success(
      await runToolContract(tool, { [key]: '  mOnDo:0000001  ', limit: 1 }),
      page,
    );
    expect(mixedColon.next_cursor).toBe(first.next_cursor);
    for (const selector of ['mOnDo_0000001', 'MONDO_0000001']) {
      const aliased = success(await runToolContract(tool, { [key]: selector, limit: 1 }), page);
      expect(aliased).toEqual(first);
      const next = success(
        await runToolContract(tool, { [key]: selector, limit: 1000, cursor: first.next_cursor }),
        page,
      );
      expect(next).toMatchObject({ total, limit: cap, has_more: false, next_cursor: null });
      expect(next.items).toHaveLength(total - 1);
    }
    const empty = success(await runToolContract(tool, { [key]: 'MONDO_9999999' }), page);
    expect(empty).toMatchObject({ total: 0, items: [] });
    failure(await runToolContract(tool, { [key]: 'MONDO:1' }), 'invalid_filter', hint);
  },
);

it('accepts every advertised MOI label and binds labels to the matching code', async () => {
  const { entries } = success(await runToolContract(reference, { topic: 'moi' }), reference.output);
  expect(entries).toHaveLength(6);
  for (const { code, label } of entries) {
    const byCode = success(
      await runToolContract(validity, { moi: code, limit: 1 }),
      validity.output,
    );
    const byLabel = success(
      await runToolContract(validity, { moi: label.toUpperCase(), limit: 1 }),
      validity.output,
    );
    expect(byLabel).toEqual(byCode);
    if (!byCode.next_cursor) continue;
    const next = success(
      await runToolContract(validity, { moi: label, cursor: byCode.next_cursor }),
      validity.output,
    );
    expect(next.items).toHaveLength(byCode.total - 1);
  }
  failure(
    await runToolContract(validity, { moi: 'Unknown mode' }),
    'invalid_filter',
    'clingen_list_reference',
  );
});

it('renders approved HGNC symbols across every ambiguity surface', async () => {
  const choices = [
    { hgnc_id: 'HGNC:100', symbol: 'ALPHA' },
    { hgnc_id: 'HGNC:200', symbol: 'BETA' },
  ];
  const inventory = success(
    await runToolContract(lookup, { genes: ['SHARED', 'HGNC:100', 'Nobody'] }),
    lookup.output,
  );
  expect(inventory.items).toMatchObject([
    {
      reason: 'ambiguous_symbol',
      candidates: ['HGNC:100', 'HGNC:200'],
      candidate_details: choices,
    },
    { found: true, symbol: 'ALPHA' },
    { reason: 'unknown_gene', candidates: [] },
  ]);
  const gene = await runToolContract(validity, { genes: ['SHARED', 'HGNC:100'] });
  const copyNumber = await runToolContract(dosage, { mode: 'gene', genes: ['SHARED', 'HGNC:100'] });
  for (const result of [gene, copyNumber]) {
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      notices: expect.arrayContaining([expect.stringContaining('ALPHA (HGNC:100)')]),
    });
    expect(text(result)).toContain('BETA (HGNC:200)');
  }
  for (const tool of [actionability, variant]) {
    const result = await runToolContract(tool, { gene: 'SHARED' });
    failure(
      result,
      'invalid_filter',
      tool === actionability ? 'clingen_list_reference' : 'Retry with an HGNC ID',
    );
    expect(result.structuredContent).toMatchObject({
      error: { data: { candidates: ['HGNC:100', 'HGNC:200'], candidate_details: choices } },
    });
    expect(text(result)).toContain('ALPHA (HGNC:100), BETA (HGNC:200)');
  }
});

it('omits a blank HGVS without calling the Registry', async () => {
  const fetch = vi.fn(() => {
    throw new Error('Unexpected Registry request');
  });
  vi.stubGlobal('fetch', fetch);
  try {
    const gene = { gene: 'ALPHA' };
    const baseline = success(await runToolContract(variant, gene), variant.output);
    for (const hgvs of ['', ' \t']) {
      expect(success(await runToolContract(variant, { ...gene, hgvs }), variant.output)).toEqual(
        baseline,
      );
      failure(
        await runToolContract(variant, { hgvs }),
        'invalid_filter',
        'accepted selector forms',
      );
    }
    failure(
      await runToolContract(variant, { ...gene, hgvs: 'bad HGVS' }),
      'invalid_filter',
      'accepted selector forms',
    );
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('returns the disease label for each actionability subject, independently of the curation title', async () => {
  const { items } = success(
    await runToolContract(lookup, { genes: ['ALPHA', 'BETA'] }),
    lookup.output,
  );
  expect(items).toMatchObject([
    {
      actionability: {
        pairs: expect.arrayContaining([
          expect.objectContaining({
            context: 'adult',
            curation_id: 'AC10',
            disease: 'Alpha disorder',
            mondo: 'MONDO:0000001',
          }),
          expect.objectContaining({
            context: 'adult',
            curation_id: 'AC11',
            disease: null,
            mondo: 'MONDO:0000001',
          }),
        ]),
      },
    },
    {
      actionability: {
        pairs: expect.arrayContaining([
          expect.objectContaining({
            context: 'adult',
            curation_id: 'AC10',
            disease: 'Beta syndrome',
            mondo: 'MONDO:0000002',
          }),
        ]),
      },
    },
  ]);
});
