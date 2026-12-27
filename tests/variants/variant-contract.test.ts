/**
 * @fileoverview Variant contracts against a real mirror with synthetic ClinGen responses.
 * @module tests/variants/variant-contract.test
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { getVariantClassifications } from '@/mcp-server/tools/definitions/get-variant-classifications.tool.js';
import { listReference } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { searchVariantClassifications } from '@/mcp-server/tools/definitions/search-variant-classifications.tool.js';
import { closeStore, configureStore, refreshMirror } from '@/store/mirror-store.js';
import { variantsCohort } from '@/tracks/variants/classifications.js';

const search = searchVariantClassifications;
const detail = getVariantClassifications;
const first = '12345678-abcd-4000-8000-000000000001';
const second = '12345678-abcd-4000-8000-000000000002';
const third = '12345678-abcd-4000-8000-000000000003';
const fourth = '12345678-abcd-4000-8000-000000000004';
const fifth = '12345678-abcd-4000-8000-000000000005';
const exactHgvs = 'NM_012345.2:c.12A>G';
const alternateHgvs = 'NC_012345.1:g.456A>G';
const registryHgvs = 'NM_012345.1:c.12-2A>G';
const report = 'https://erepo.clinicalgenome.org/evrepo/ui/classification/';
const guideline = 'https://cspec.genome.network/cspec/ui/svi/doc/GN123';
const summary = 'Two observations support the assertion. Panel note: "reviewed".';
const baseColumns = [
  'Variation',
  'ClinVar Variation Id',
  'Allele Registry Id',
  'HGVS Expressions',
  'HGNC Gene Symbol',
  'Disease',
  'Mondo Id',
  'Mode of Inheritance',
  'Assertion',
  'Applied Evidence Codes (Met)',
  'Applied Evidence Codes (Not Met)',
  'Summary of interpretation',
  'PubMed Articles',
  'Expert Panel',
  'Guideline',
  'Approval Date',
  'Published Date',
  'Retracted',
  'Evidence Repo Link',
  'Uuid',
];
const tsv = (rows: string[][]) => rows.map((row) => row.join('\t')).join('\n');
const mirrorBody = (interpretation = summary) =>
  tsv([
    baseColumns,
    [
      'Transcript allele',
      '12345',
      'CA123',
      `${exactHgvs},${alternateHgvs}`,
      'OLDGENE',
      'Example cardiac disorder',
      'MONDO:0001234',
      'Autosomal dominant',
      'Pathogenic',
      'PS3_Strong,PP1',
      'BS1',
      interpretation,
      '12345678,23456789',
      'Example Cardiac VCEP',
      guideline,
      '2025-01-01',
      '2025-02-01',
      'false',
      report + first,
      first,
    ],
    [
      '',
      '12345',
      'CA123',
      exactHgvs,
      'NEWGENE',
      'Example cardiac disorder',
      'MONDO:0001234',
      'Autosomal dominant',
      'Likely Pathogenic',
      '',
      '',
      '',
      '',
      'Example Cardiac VCEP',
      '',
      '',
      '2025-02-01',
      '',
      report + second,
      second,
    ],
    [
      'Earlier assertion',
      '12345',
      'CA123',
      exactHgvs,
      'NEWGENE',
      'Example cardiac disorder',
      'MONDO:0001234',
      '',
      'Pathogenic',
      'PS3',
      '',
      '',
      '',
      'Example Cardiac VCEP',
      '',
      '',
      '2024-02-01',
      'true',
      report + third,
      third,
    ],
  ]);

let directory: string;
let classifications: string;
let classificationHeaders: Record<string, string> | undefined;
let liveTime = Date.now();
const live = vi.fn<typeof fetch>();
/** Version history requests, kept apart so `live` counts only criteria and Registry traffic. */
const history = vi.fn<typeof fetch>();
const download: typeof fetch = async (input) => {
  switch (String(input)) {
    case 'https://erepo.clinicalgenome.org/evrepo/api/summary/classifications/download?type=csv':
      return new Response(
        classifications,
        classificationHeaders ? { headers: classificationHeaders } : undefined,
      );
    case 'https://storage.googleapis.com/public-download-files/hgnc/tsv/tsv/hgnc_complete_set.txt':
      return new Response(
        'hgnc_id\tsymbol\tstatus\tprev_symbol\talias_symbol\tentrez_id\tomim_id\nHGNC:12345\tNEWGENE\tApproved\tOLDGENE\tALTGENE|SHARED\t123\t123456\nHGNC:23456\tOTHERGENE\tApproved\t\tSHARED\t\t\n',
      );
    default:
      throw new Error(`Unexpected mirror request ${input}`);
  }
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'clingen-variants-'));
  classifications = mirrorBody();
  classificationHeaders = undefined;
  configureStore([variantsCohort], { directory, fetch: download });
  live.mockReset().mockImplementation(async (input) => {
    throw new Error(`Unexpected live request ${input}`);
  });
  history.mockReset().mockImplementation(async () => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', ((input, init) =>
    (String(input).includes('/evrepo/api/summary/') ? history : live)(
      input,
      init,
    )) satisfies typeof fetch);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  closeStore();
  await rm(directory, { recursive: true, force: true });
});

async function seed() {
  expect((await refreshMirror()).updated).toEqual(['classifications', 'hgnc']);
}

function useLiveClock() {
  // Move past the previous test's retry budget before reusing the shared pacers.
  liveTime += 60_000;
  vi.useFakeTimers({ now: liveTime });
}

function onlyText(result: Awaited<ReturnType<typeof runToolContract>>) {
  expect(result.content).toHaveLength(1);
  const block = result.content[0];
  if (block?.type !== 'text') throw new Error('Expected a text result');
  return block.text;
}

async function searchResult(input: Record<string, unknown>) {
  const result = await runToolContract(search, input);
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(onlyText(result))).toEqual(result.structuredContent);
  return search.output.parse(result.structuredContent);
}

function requireCursor(value: string | null) {
  if (value === null) throw new Error('Expected another results page');
  return value;
}

function expectError(
  result: Awaited<ReturnType<typeof runToolContract>>,
  code: JsonRpcErrorCode,
  reason: string,
  recovery: string,
) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code, data: { reason, recovery: { hint: expect.stringContaining(recovery) } } },
  });
  expect(onlyText(result)).toContain(recovery);
}

it('preserves exact annotated HGVS over the broader standalone match', async () => {
  const title = 'NM_012345.2(NEWGENE):c.12A>G (p.Lys4Arg)';
  classifications = classifications.replace(alternateHgvs, title);
  await seed();
  expect(await searchResult({ hgvs: title })).toMatchObject({ total: 1, items: [{ uuid: first }] });
  expect(await searchResult({ hgvs: exactHgvs })).toMatchObject({ total: 3 });
  expect(live).not.toHaveBeenCalled();
});

it('searches condition names independently of gene and protein tokens in titles', async () => {
  classifications = classifications.replace(
    'Transcript allele',
    'NM_012345.2(NEWGENE):c.12A>G (p.Lys4Arg) cardiac',
  );
  await seed();
  for (const condition of ['NEWGENE', 'Lys4Arg']) {
    expect(await searchResult({ condition, gene: 'NEWGENE' })).toMatchObject({
      total: 0,
      empty_filters: ['condition'],
      notices: expect.arrayContaining(['Filters with no matches: condition.']),
    });
  }
  const page = await searchResult({ condition: 'cardiac', limit: 1 });
  expect(page.total).toBe(3);
  expect(
    await searchResult({ condition: 'cardiac', cursor: requireCursor(page.next_cursor) }),
  ).toMatchObject({ items: [{ uuid: second }, { uuid: third }] });
});

it('normalizes ClinVar labels only after a trimmed exact miss', async () => {
  const title = 'NM_012345.2(NEWGENE):c.12A>G (p.Lys4Arg)';
  classifications = classifications.replace(alternateHgvs, title);
  await seed();
  expect(await searchResult({ hgvs: ` ${title}\n` })).toMatchObject({
    total: 1,
    filters: { hgvs: title },
  });
  for (const hgvs of [
    ' nm_012345.2:c.12A>G\n',
    'NM_012345.2(NEWGENE):c.12A>G',
    'NM_012345.2:c.12A>G(p.Lys4Arg)',
    'NC_000012.12(NM_012345.2):c.12A>G',
  ]) {
    expect(await searchResult({ hgvs })).toMatchObject({
      total: 3,
      filters: { hgvs: exactHgvs },
      resolution: { resolved_via: 'mirror_hgvs' },
    });
  }
  expect(live).not.toHaveBeenCalled();
});

it('intersects multiple Registry mappings with exact HGVS and explicit selectors', async () => {
  await seed();
  useLiveClock();
  live.mockImplementation(async (input) => {
    const url = new URL(String(input));
    const ids =
      url.searchParams.get('dbSNP.rs') === '5030858'
        ? ['CA999', 'CA123', 'CA123']
        : url.searchParams.get('gnomAD_4.id') === '12-102840493-G-A'
          ? ['CA123']
          : [];
    return Response.json(ids.map((id) => ({ '@id': `http://reg.genome.network/allele/${id}` })));
  });
  const pending = runToolContract(search, {
    rsid: ' RS5030858 ',
    gnomad_id: 'chr12-102840493-g-a',
    hgvs: exactHgvs,
    caid: 'ca123',
    gene: 'altgene',
  });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({
    total: 3,
    resolution: { resolved_via: 'mirror_hgvs', rsid: ['CA123', 'CA999'], gnomad_id: ['CA123'] },
  });
  expect(JSON.parse(onlyText(result))).toEqual(result.structuredContent);
  expect(live).toHaveBeenCalledTimes(2);
});

it('validates every selector before a Registry lookup', async () => {
  await seed();
  for (const invalid of [
    { rsid: 'rs0' },
    { rsid: 'rs4294967296' },
    { rsid: 'rs123 note' },
    { rsid: '123' },
    { gnomad_id: '12-0-G-A' },
    { gnomad_id: 'chrMT-16569-AC-A' },
    { gnomad_id: '23-100-G-A' },
    { gnomad_id: '12-1-A-a' },
    { gnomad_id: '12-1-A-G note' },
    { gnomad_id: '12-1-A-Z' },
    { hgvs: 'c.12A>G' },
    { hgvs: 'p.Lys4Arg' },
    { hgvs: 'NM_012345.2(extra text):c.12A>G' },
    { hgvs: `${exactHgvs} (p.Lys4Arg) extra` },
    { hgvs: `${exactHgvs} (p.unfinished)` },
    { hgvs: `${exactHgvs} (p.Lys4Arg` },
    { hgvs: `${exactHgvs} (p.Lys4Arg) (p.Ala1Gly)` },
  ]) {
    expectError(
      await runToolContract(search, { rsid: 'rs1', hgvs: registryHgvs, ...invalid }),
      JsonRpcErrorCode.ValidationError,
      'invalid_filter',
      'accepted selector forms',
    );
  }
  expect(live).not.toHaveBeenCalled();
});

it('sends only the standalone edit after a normalized miss, preserving reference context', async () => {
  await seed();
  useLiveClock();
  live.mockImplementation(async () => Response.json({ '@id': '_:CA' }));
  for (const [hgvs, expected] of [
    ['nm_012345.1(NEWGENE):c.12-2A>G (p.(Lys4Arg))', registryHgvs],
    ['lrg_199T1:c.12A>G', 'LRG_199t1:c.12A>G'],
    ['lrg_199P1:p.(Arg408Trp)', 'LRG_199p1:p.(Arg408Trp)'],
    ['p04637-2:p.(Arg175His)', 'P04637-2:p.(Arg175His)'],
    ['NC_000012.12(NM_000277.3):g.123A>G', 'NC_000012.12(NM_000277.3):g.123A>G'],
    ['NC_000012.12(NM_000277.3):c.1222C>T', 'NM_000277.3:c.1222C>T'],
    ['NM_001754.5(RUNX1):c.1092CGGCAT[1] (p.364IG[1])', 'NM_001754.5:c.1092CGGCAT[1]'],
  ] as const) {
    const pending = searchResult({ hgvs });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.filters.hgvs).toBe(expected);
    if (hgvs !== expected) expect(result.notices.join(' ')).toContain(expected);
    expect(new URL(String(live.mock.lastCall?.[0])).searchParams.get('hgvs')).toBe(expected);
  }
});

function idsReply(...ids: string[]) {
  return Response.json(ids.map((id) => ({ '@id': `https://reg.genome.network/allele/${id}` })));
}

it('walks all Registry pages and invalidates continuations when a mapping changes', async () => {
  await seed();
  useLiveClock();
  const skips: number[] = [];
  let changed = false;
  live.mockImplementation(async (input) => {
    const params = new URL(String(input)).searchParams;
    expect(params.get('dbSNP.rs')).toBe('334');
    const limit = Number(params.get('limit'));
    const skip = Number(params.get('skip'));
    skips.push(skip);
    if (skip === 2 * limit) return idsReply('CA123', changed ? 'CA988' : 'CA989', 'CA123');
    return idsReply(...Array.from({ length: limit }, (_, i) => `CA${1000 + i + skip}`));
  });
  const pending = searchResult({ rsid: 'rs334', limit: 1 });
  await vi.runAllTimersAsync();
  const page = await pending;
  expect(skips).toEqual([0, 100, 200]);
  expect(page).toMatchObject({
    total: 3,
    items: [{ uuid: first }],
    resolution: { resolved_via: 'allele_registry_ids' },
  });
  expect(page.resolution?.rsid).toHaveLength(202);
  const continuation = { rsid: 'RS00334', cursor: requireCursor(page.next_cursor) };
  const next = searchResult(continuation);
  await vi.runAllTimersAsync();
  expect((await next).items.map((row) => row.uuid)).toEqual([second, third]);
  changed = true;
  const invalid = runToolContract(search, continuation);
  await vi.runAllTimersAsync();
  expectError(
    await invalid,
    JsonRpcErrorCode.ValidationError,
    'invalid_cursor',
    'without a cursor',
  );
});

it('distinguishes absent mappings, missing mirrored classifications and incompatible filters', async () => {
  classifications = classifications.replace('CA123', 'CA456');
  await seed();
  useLiveClock();
  live
    .mockResolvedValueOnce(idsReply())
    .mockResolvedValueOnce(idsReply('CA999'))
    .mockResolvedValueOnce(idsReply('CA456'));
  const absent = searchResult({ gnomad_id: ' chrM-73-A-AG ' });
  await vi.runAllTimersAsync();
  expect(await absent).toMatchObject({
    total: 0,
    filters: { gnomad_id: 'MT-73-A-AG' },
    resolution: { gnomad_id: [] },
    empty_filters: ['gnomad_id'],
    notices: expect.arrayContaining([
      expect.stringContaining('GRCh38'),
      expect.stringContaining('no mapping'),
    ]),
  });
  const missing = searchResult({ gnomad_id: 'X-123-AC-A' });
  await vi.runAllTimersAsync();
  expect(await missing).toMatchObject({
    total: 0,
    resolution: { gnomad_id: ['CA999'] },
    empty_filters: ['gnomad_id'],
    notices: expect.arrayContaining([expect.stringContaining('No mirrored classifications')]),
  });
  const intersection = searchResult({ caid: 'CA123', rsid: 'rs334' });
  await vi.runAllTimersAsync();
  expect(await intersection).toMatchObject({
    total: 0,
    empty_filters: [],
    notices: expect.arrayContaining(['The selected filters have no matches in combination.']),
  });
});

it('intersects protein links with Registry identifiers and preserves linked evidence notices', async () => {
  await seed();
  useLiveClock();
  live.mockImplementation(async (input) =>
    new URL(String(input)).pathname === '/allele'
      ? Response.json({
          '@id': 'http://reg.genome.network/allele/PA254256',
          externalRecords: { ClinVarVariations: [{ variationId: 12345 }] },
        })
      : idsReply('CA123'),
  );
  const query = searchResult({
    rsid: 'rs334',
    gnomad_id: '12-102840493-G-A',
    hgvs: 'NP_000305.3:p.Glu256Ter',
    classification: 'LP',
  });
  await vi.runAllTimersAsync();
  expect(await query).toMatchObject({
    total: 1,
    items: [{ uuid: second }],
    resolution: {
      resolved_via: 'allele_registry_protein',
      clinvar_variation_ids: ['12345'],
      rsid: ['CA123'],
      gnomad_id: ['CA123'],
    },
    notices: expect.arrayContaining([expect.stringContaining('linked by ClinVar')]),
  });
});

it('rejects typed gnomAD errors and fails closed on malformed or partial Registry responses', async () => {
  await seed();
  useLiveClock();
  const query = { gnomad_id: '12-102840493-C-T' };
  live.mockResolvedValueOnce(
    Response.json({ errorType: 'IncorrectReferenceAllele', message: 'Wrong reference' }),
  );
  const pending = runToolContract(search, query);
  await vi.runAllTimersAsync();
  const result = await pending;
  expectError(result, JsonRpcErrorCode.ValidationError, 'invalid_filter', 'GRCh38');
  expect(onlyText(result)).toContain('IncorrectReferenceAllele');
  for (const response of [
    Response.json({ errorType: 'InternalServerError', message: 'Unavailable' }),
    Response.json({ errorType: 'IncorrectReferenceAllele' }),
    idsReply('CA123', 'PA123'),
    Response.json([{ '@id': 'http://reg.genome.network/allele/CA123' }, {}]),
    new Response(null, { status: 404 }),
  ]) {
    live.mockResolvedValueOnce(response);
    const failed = runToolContract(search, query);
    await vi.runAllTimersAsync();
    expectError(
      await failed,
      JsonRpcErrorCode.ServiceUnavailable,
      'allele_resolution_unavailable',
      'ClinVar Variation ID',
    );
  }
});

it('discards incomplete mappings on a late page failure and bounds the whole page walk', async () => {
  await seed();
  useLiveClock();
  const full = () => idsReply(...Array.from({ length: 100 }, (_, i) => `CA${100 + i}`));
  live.mockResolvedValueOnce(full()).mockResolvedValueOnce(new Response(null, { status: 404 }));
  const failed = runToolContract(search, { rsid: 'rs334' });
  await vi.runAllTimersAsync();
  expectError(
    await failed,
    JsonRpcErrorCode.ServiceUnavailable,
    'allele_resolution_unavailable',
    'ClinVar Variation ID',
  );
  expect(live).toHaveBeenCalledTimes(2);
  live.mockImplementation(async (_, init) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 12_000);
      const signal = init?.signal;
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
    return full();
  });
  const timeout = runToolContract(search, { rsid: 'rs334' });
  await vi.advanceTimersByTimeAsync(46_000);
  expectError(
    await timeout,
    JsonRpcErrorCode.ServiceUnavailable,
    'allele_resolution_unavailable',
    'ClinVar Variation ID',
  );
  expect(live).toHaveBeenCalledTimes(6);
});

it('cancels an external mapping in progress without using a partial result', async () => {
  await seed();
  useLiveClock();
  const caller = new AbortController();
  live.mockImplementationOnce(async (_, init) => {
    caller.abort(new Error('Stop mapping'));
    init?.signal?.throwIfAborted();
    throw new Error('Missing abort signal');
  });
  const pending = runToolContract(
    search,
    { rsid: 'rs334' },
    { context: { signal: caller.signal } },
  );
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(onlyText(result)).toContain('Stop mapping');
  expect(live).toHaveBeenCalledTimes(1);
});

it('projects selected TSV fields while preserving complete headers and HGNC evidence', async () => {
  await seed();
  const result = await searchResult({
    gene: 'altgene',
    condition: 'cardiac disorder',
    classification: 'pathogenic',
    clinvar_variation_id: '12345',
    caid: 'ca123',
    criterion_met: 'ps3_strong',
    criterion_not_met: 'bs1',
    vcep: 'example cardiac vcep',
    fields: ['pmids', 'hgvs', 'interpretation_summary'],
  });
  expect(result.items).toEqual([
    {
      uuid: first,
      title: 'Transcript allele',
      caid: 'CA123',
      clinvar_variation_id: '12345',
      gene: 'OLDGENE',
      hgnc_id: 'HGNC:12345',
      condition: 'Example cardiac disorder',
      mondo_id: 'MONDO:0001234',
      moi: 'Autosomal dominant',
      classification: 'Pathogenic',
      criteria_met: ['PS3_Strong', 'PP1'],
      criteria_not_met: ['BS1'],
      vcep: 'Example Cardiac VCEP',
      guideline_url: guideline,
      approval_date: '2025-01-01',
      published_date: '2025-02-01',
      retracted: false,
      report_url: report + first,
      hgvs: [exactHgvs, alternateHgvs],
      interpretation_summary: summary,
      pmids: ['PMID:12345678', 'PMID:23456789'],
    },
  ]);
  expect(result).toMatchObject({
    coverage: { gene_count: 2, complete: true },
    sources: [
      { id: 'classifications', count: 3 },
      { id: 'hgnc', count: 2 },
    ],
    follow_up: expect.stringContaining('clingen_get_variant_classifications'),
  });
  const sparse = await searchResult({ classification: 'Likely Pathogenic', gene: '' });
  expect(sparse.items[0]).toMatchObject({ uuid: second, title: null, retracted: null });
  expect(sparse.items[0]).not.toHaveProperty('hgvs');
  expect(sparse.items[0]).not.toHaveProperty('interpretation_summary');
  expect(sparse.items[0]).not.toHaveProperty('pmids');
  expect(live).not.toHaveBeenCalled();
});

it.each(['OMIM:1', 'mondo:0001234', 'MONDO:000123', ' '])(
  'loads a feed with the disease ID "%s" and reports the published value',
  async (diseaseId) => {
    classifications = mirrorBody().replace('\tMONDO:0001234\t', `\t${diseaseId}\t`);
    await seed();
    const result = await searchResult({ gene: 'NEWGENE' });
    expect(result).toMatchObject({
      total: 3,
      items: [
        { uuid: first, condition: 'Example cardiac disorder', mondo_id: null },
        { uuid: second, mondo_id: 'MONDO:0001234' },
        { uuid: third, mondo_id: 'MONDO:0001234' },
      ],
      notices: [
        `classifications lists "${diseaseId}" as the disease ID for ${first}. It is not a valid MONDO ID, so mondo_id is null for that classification.`,
      ],
    });
    expect((await searchResult({ gene: 'NEWGENE', limit: 1 })).notices).toHaveLength(1);
    const unaffected = await searchResult({ condition: 'MONDO:0001234' });
    expect(unaffected).toMatchObject({ total: 2, notices: [] });
  },
);

it.each([
  '"Likely" pathogenic by the panel\'s criteria.',
  '"Likely pathogenic without a closing quote.',
  '"Likely pathogenic by the panel\'s criteria."',
  '"Panel note: ""Likely pathogenic""."',
])(
  'preserves interpretation summaries with leading or wrapped quotes verbatim: %s',
  async (text) => {
    classifications = mirrorBody(text);
    await seed();
    const searched = await searchResult({ gene: 'NEWGENE', fields: ['interpretation_summary'] });
    expect(searched.total).toBe(3);
    expect(searched.items[0]).toMatchObject({ uuid: first, interpretation_summary: text });
    live.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const detailed = await runToolContract(detail, { uuids: [first] });
    expect(JSON.parse(onlyText(detailed))).toEqual(detailed.structuredContent);
    expect(detail.output.parse(detailed.structuredContent).items[0]).toMatchObject({
      uuid: first,
      found: true,
      header: { interpretation_summary: text },
    });
  },
);

it('rejects a feed with a disease ID in another identifier column', async () => {
  await seed();
  classifications = mirrorBody().replace('\tCA123\t', '\tMONDO:0001234\t');
  expect(await refreshMirror()).toMatchObject({ status: 'partial', updated: [] });
  expect(await searchResult({ caid: 'CA123' })).toMatchObject({ total: 3 });
});

it('matches criterion codes exactly and reports standalone misses', async () => {
  await seed();
  const bare = await searchResult({ criterion_met: 'PS3' });
  expect(bare.items.map(({ uuid }) => uuid)).toEqual([third]);
  const suffixed = await searchResult({ criterion_met: 'ps3_strong' });
  expect(suffixed.items.map(({ uuid }) => uuid)).toEqual([first]);
  expect(await searchResult({ criterion_not_met: 'PS3' })).toMatchObject({
    items: [],
    total: 0,
    empty_filters: ['criterion_not_met'],
  });
});

it('expands observed criterion codes by direction and keeps exact continuations compatible', async () => {
  classifications = mirrorBody()
    .replace('\tPS3_Strong,PP1\t', '\tPS3,PS3_Strong,PS30_Strong,PP1\t')
    .replace('\tLikely Pathogenic\t\t\t', '\tLikely Pathogenic\tPS3_Very Strong\tPS3_Moderate\t');
  await seed();
  const input = { criterion_met: 'ps3', limit: 1 };
  const exact = await searchResult(input);
  expect(exact.total).toBe(2);
  const exactCursor = requireCursor(exact.next_cursor);
  expect((await searchResult({ ...input, any_strength: false })).next_cursor).toBe(exactCursor);
  const lastExact = await searchResult({ ...input, any_strength: false, cursor: exactCursor });
  expect(lastExact.items.map(({ uuid }) => uuid)).toEqual([third]);
  expect(lastExact.next_cursor).toBeNull();

  const expanded = { ...input, any_strength: true };
  const page1 = await searchResult(expanded);
  expect(page1).toMatchObject({
    total: 3,
    filters: { any_strength: true },
    notices: ['criterion_met PS3 matched these codes: PS3, PS3_STRONG, PS3_VERY STRONG.'],
  });
  expect(page1.items.map(({ uuid }) => uuid)).toEqual([first]);
  const cursor = requireCursor(page1.next_cursor);
  const page2 = await searchResult({ ...expanded, cursor });
  expect(page2.items.map(({ uuid }) => uuid)).toEqual([second]);
  const page3 = await searchResult({ ...expanded, cursor: requireCursor(page2.next_cursor) });
  expect(page3.items.map(({ uuid }) => uuid)).toEqual([third]);
  expect(page3.next_cursor).toBeNull();
  const capped = await searchResult({ ...expanded, exclude_retracted: true, limit: 501 });
  expect(capped.limit).toBe(500);
  expect(capped.items.map(({ uuid }) => uuid)).toEqual([first, second]);
  const intersected = await searchResult({ ...expanded, criterion_not_met: 'PS3' });
  expect(intersected.items.map(({ uuid }) => uuid)).toEqual([second]);
  expect(intersected.notices).toContain('criterion_not_met PS3 matched these codes: PS3_MODERATE.');
  const suffixed = await searchResult({ ...expanded, criterion_met: 'ps3_very strong' });
  expect(suffixed.items.map(({ uuid }) => uuid)).toEqual([second]);
  expect(suffixed.notices).toEqual([]);
  const miss = await searchResult({ ...expanded, criterion_not_met: 'PS4' });
  expect(miss.empty_filters).toEqual(['criterion_not_met']);
  expect(miss.notices).toContain(
    'Call clingen_list_reference with topic criterion_codes for observed codes.',
  );
  const disjoint = await searchResult({
    ...expanded,
    classification: 'Pathogenic',
    criterion_not_met: 'PS3',
  });
  expect(disjoint).toMatchObject({ items: [], total: 0, empty_filters: [] });
  expectError(
    await runToolContract(search, { ...input, cursor }),
    JsonRpcErrorCode.ValidationError,
    'invalid_cursor',
    'without a cursor',
  );
  classifications = classifications.replace('Example cardiac disorder', 'Renamed condition');
  expect((await refreshMirror()).updated).toEqual(['classifications']);
  expectError(
    await runToolContract(search, { ...expanded, cursor }),
    JsonRpcErrorCode.ValidationError,
    'invalid_cursor',
    'without a cursor',
  );
});

it('lists observed criterion codes with exact directional counts and unchanged static vocabulary', async () => {
  expectError(
    await runToolContract(listReference, { topic: 'criterion_codes' }),
    JsonRpcErrorCode.ServiceUnavailable,
    'mirror_unavailable',
    'Inspect the sources topic',
  );
  classifications = mirrorBody().replace('\tPS3_Strong,PP1\t', '\tPS3_Very Strong,PP1,PP1\t');
  await seed();
  const criteria = await runToolContract(listReference, { topic: 'criterion_codes' });
  const expected = [
    { code: 'BS1', label: 'BS1', met_count: 0, not_met_count: 1 },
    { code: 'PP1', label: 'PP1', met_count: 1, not_met_count: 0 },
    { code: 'PS3', label: 'PS3', met_count: 1, not_met_count: 0 },
    { code: 'PS3_VERY STRONG', label: 'PS3_VERY STRONG', met_count: 1, not_met_count: 0 },
  ];
  expect(listReference.output.parse(criteria.structuredContent).entries).toEqual(expected);
  expect(JSON.parse(onlyText(criteria))).toEqual(criteria.structuredContent);
  for (const { code, met_count, not_met_count } of expected) {
    expect((await searchResult({ criterion_met: code })).total).toBe(met_count);
    expect((await searchResult({ criterion_not_met: code })).total).toBe(not_met_count);
  }
  const vocabulary = await runToolContract(listReference, { topic: 'acmg_criteria' });
  expect(listReference.output.parse(vocabulary.structuredContent).entries).toContainEqual({
    code: 'PS',
    label: 'Pathogenic, strong',
  });
  expectError(
    await runToolContract(search, { any_strength: true }),
    JsonRpcErrorCode.ValidationError,
    'invalid_filter',
    'Check the accepted selector forms',
  );
});

it('pages all exact HGVS matches by date and UUID, then excludes only explicit retractions', async () => {
  await seed();
  const input = { hgvs: exactHgvs, condition: 'mondo:0001234', limit: 1 };
  const page1 = await searchResult(input);
  expect(page1).toMatchObject({
    total: 3,
    has_more: true,
    resolution: { resolved_via: 'mirror_hgvs' },
  });
  expect(page1.items.map(({ uuid }) => uuid)).toEqual([first]);
  const page2 = await searchResult({ ...input, cursor: page1.next_cursor });
  expect(page2.items.map(({ uuid }) => uuid)).toEqual([second]);
  const page3 = await searchResult({ ...input, cursor: page2.next_cursor });
  expect(page3).toMatchObject({ total: 3, has_more: false, next_cursor: null });
  expect(page3.items.map(({ uuid, retracted }) => [uuid, retracted])).toEqual([[third, true]]);
  // Keep the valid binding and set the key to the final row to exercise an exhausted read.
  const position: unknown = JSON.parse(
    Buffer.from(requireCursor(page2.next_cursor), 'base64url').toString('utf8'),
  );
  if (!Array.isArray(position)) throw new Error('Expected a keyset position');
  const beyond = Buffer.from(
    JSON.stringify([position[0], position[1], ['2024-02-01', third]]),
  ).toString('base64url');
  expect(await searchResult({ ...input, cursor: beyond })).toMatchObject({
    items: [],
    total: 3,
    has_more: false,
    next_cursor: null,
  });
  const capped = await searchResult({ ...input, limit: 501, exclude_retracted: true });
  expect(capped).toMatchObject({
    total: 2,
    limit: 500,
    has_more: false,
    notices: [expect.stringContaining('500')],
  });
  expect(capped.items.map(({ uuid, retracted }) => [uuid, retracted])).toEqual([
    [first, false],
    [second, null],
  ]);
  expect(live).not.toHaveBeenCalled();
});

it('reports an upstream timeout as unavailable evidence with and without a mirror header', async () => {
  await seed();
  useLiveClock();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Fixture deadline', 'TimeoutError')), ms);
    return controller.signal;
  });
  live.mockImplementation(async (_input, init) => {
    const signal = init?.signal;
    if (!signal) throw new Error('Expected a fetch deadline');
    signal.throwIfAborted();
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const pending = runToolContract(detail, { uuids: [first, fourth] });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(onlyText(result))).toEqual(result.structuredContent);
  expect(detail.output.parse(result.structuredContent).items).toMatchObject([
    { uuid: first, found: true, criteria_source: 'unavailable', reason: 'upstream_timeout' },
    {
      uuid: fourth,
      status: 'unavailable',
      reason: 'upstream_timeout',
      guidance: expect.stringContaining('Retry the UUID'),
    },
  ]);
});

it.each(['caid', 'protein HGVS'] as const)(
  'paginates a %s result above the 500-row cap without losing the final row',
  async (selector) => {
    const rows = Array.from({ length: 498 }, (_, offset) => {
      const uuid = `12345678-abcd-4000-8001-${String(offset).padStart(12, '0')}`;
      return [
        '',
        '12345',
        'CA123',
        '',
        'NEWGENE',
        'Example cardiac disorder',
        'MONDO:0001234',
        '',
        'Pathogenic',
        '',
        '',
        '',
        '',
        'Example Cardiac VCEP',
        '',
        '',
        '2025-02-01',
        '',
        report + uuid,
        uuid,
      ];
    });
    classifications = `${mirrorBody()}\n${tsv(rows)}`;
    expect((await refreshMirror()).updated).toEqual(['classifications', 'hgnc']);
    if (selector === 'protein HGVS') {
      useLiveClock();
      live.mockImplementation(async () =>
        Response.json({
          '@id': 'http://reg.genome.network/allele/PA254256',
          externalRecords: { ClinVarVariations: [{ variationId: 12345 }] },
        }),
      );
    }
    const query =
      selector === 'caid'
        ? { caid: 'CA123', limit: 501 }
        : { hgvs: 'NP_000305.3:p.Glu256Ter', limit: 501 };
    const page = await searchResult(query);
    expect(page).toMatchObject({ total: 501, limit: 500, has_more: true });
    expect(page.items).toHaveLength(500);
    expect(page.items.at(-1)?.uuid).toBe('12345678-abcd-4000-8001-000000000497');
    const continuation = searchResult({ ...query, cursor: requireCursor(page.next_cursor) });
    if (selector === 'protein HGVS') await vi.runAllTimersAsync();
    const end = await continuation;
    expect(end).toMatchObject({ total: 501, has_more: false, next_cursor: null });
    expect(end.items.map(({ uuid }) => uuid)).toEqual([third]);
  },
);

it('propagates caller cancellation instead of returning partial evidence', async () => {
  await seed();
  useLiveClock();
  const caller = new AbortController();
  live.mockImplementation(async (_input, init) => {
    caller.abort();
    init?.signal?.throwIfAborted();
    throw new Error('Expected cancellation to reach the fetch signal');
  });
  const pending = runToolContract(
    detail,
    { uuids: [first, second, third] },
    {
      context: { signal: caller.signal },
    },
  );
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(onlyText(result)).toMatch(/cancel|abort/i);
  expect(live).toHaveBeenCalledTimes(1);
});

it('distinguishes empty scopes from an empty filter intersection without live fallback', async () => {
  await seed();
  const empty = await searchResult({ gene: 'OTHERGENE', hgvs: exactHgvs });
  expect(empty).toMatchObject({
    items: [],
    total: 0,
    next_cursor: null,
    has_more: false,
    empty_filters: ['gene'],
    notices: [
      expect.stringContaining('no classifications for the selected gene'),
      expect.stringContaining('gene'),
      expect.stringContaining('CAid'),
    ],
  });
  const intersection = await searchResult({
    hgvs: exactHgvs,
    criterion_met: 'PS3',
    exclude_retracted: true,
  });
  expect(intersection).toMatchObject({
    items: [],
    total: 0,
    empty_filters: [],
    notices: [
      expect.stringContaining('no matches in combination'),
      expect.stringContaining('CAid'),
    ],
  });
  expect(live).not.toHaveBeenCalled();
});

it('rejects an ambiguous variant gene alias with candidates before trying live HGVS resolution', async () => {
  await seed();
  for (const hgvs of [exactHgvs, registryHgvs]) {
    const result = await runToolContract(search, { gene: 'shared', hgvs });
    expectError(
      result,
      JsonRpcErrorCode.ValidationError,
      'invalid_filter',
      'Retry with an HGNC ID',
    );
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          candidates: ['HGNC:12345', 'HGNC:23456'],
          candidate_details: [
            { hgnc_id: 'HGNC:12345', symbol: 'NEWGENE' },
            { hgnc_id: 'HGNC:23456', symbol: 'OTHERGENE' },
          ],
        },
      },
    });
    expect(onlyText(result)).toContain('NEWGENE (HGNC:12345), OTHERGENE (HGNC:23456)');
  }
  const resolved = await searchResult({ gene: 'HGNC:12345', hgvs: exactHgvs });
  expect(resolved.total).toBe(3);
  expect(live).not.toHaveBeenCalled();
});

it('uses an exact published gene symbol when HGNC has no match', async () => {
  classifications = mirrorBody().replace('\tOLDGENE\t', '\tSOURCEGENE\t');
  await seed();
  const result = await searchResult({ gene: 'sourcegene' });
  expect(result).toMatchObject({
    total: 1,
    items: [{ uuid: first, gene: 'SOURCEGENE', hgnc_id: null }],
  });
});

it('binds a continuation to its filters and snapshot while accepting unchanged refreshes', async () => {
  await seed();
  const query = { hgvs: exactHgvs, limit: 1 };
  const cursor = requireCursor((await searchResult(query)).next_cursor);
  expectError(
    await runToolContract(search, { ...query, fields: ['pmids'], cursor }),
    JsonRpcErrorCode.ValidationError,
    'invalid_cursor',
    'without a cursor',
  );
  expectError(
    await runToolContract(search, { ...query, cursor: 'malformed' }),
    JsonRpcErrorCode.ValidationError,
    'invalid_cursor',
    'without a cursor',
  );
  expect((await refreshMirror()).updated).toEqual([]);
  expect((await searchResult({ ...query, cursor })).items[0]?.uuid).toBe(second);
  classifications = mirrorBody('Updated source summary.');
  expect((await refreshMirror()).updated).toEqual(['classifications']);
  expectError(
    await runToolContract(search, { ...query, cursor }),
    JsonRpcErrorCode.ValidationError,
    'invalid_cursor',
    'without a cursor',
  );
});

it('resolves an exact index miss via the Registry, encodes HGVS and rechecks the mapping on continuation', async () => {
  await seed();
  useLiveClock();
  live
    .mockResolvedValueOnce(
      Response.json({
        '@id': 'http://reg.genome.network/allele/CA123',
        externalRecords: { ClinVarVariations: [{ variationId: 99999 }] },
      }),
    )
    .mockResolvedValueOnce(Response.json({ '@id': 'http://reg.genome.network/allele/CA456' }));
  const query = { hgvs: registryHgvs, caid: 'CA123', limit: 1 };
  const page = await searchResult(query);
  expect(page).toMatchObject({
    total: 3,
    resolution: { resolved_via: 'allele_registry', caid: 'CA123' },
  });
  expect(page.items[0]?.uuid).toBe(first);
  expect(live).toHaveBeenCalledWith(
    new URL('https://reg.clinicalgenome.org/allele?hgvs=NM_012345.1%3Ac.12-2A%3EG'),
    expect.objectContaining({ redirect: 'error' }),
  );
  const continuation = runToolContract(search, {
    ...query,
    cursor: requireCursor(page.next_cursor),
  });
  await vi.runAllTimersAsync();
  expectError(
    await continuation,
    JsonRpcErrorCode.ValidationError,
    'invalid_cursor',
    'without a cursor',
  );
  expect(live).toHaveBeenCalledTimes(2);
});

it('distinguishes a confirmed Registry miss from an unavailable resolution', async () => {
  await seed();
  useLiveClock();
  live
    .mockResolvedValueOnce(Response.json({ '@id': '_:CA' }))
    .mockResolvedValueOnce(Response.json({ '@id': '_:CA', errorType: 'InternalServerError' }));
  const query = { hgvs: registryHgvs };
  const result = searchResult(query);
  await vi.runAllTimersAsync();
  expect(await result).toMatchObject({
    items: [],
    empty_filters: ['hgvs'],
    resolution: { resolved_via: 'unresolved' },
  });
  const failed = runToolContract(search, query);
  await vi.runAllTimersAsync();
  expectError(
    await failed,
    JsonRpcErrorCode.ServiceUnavailable,
    'allele_resolution_unavailable',
    'ClinVar Variation ID',
  );
});

it('joins protein Registry links and binds their normalized set to the cursor', async () => {
  classifications = classifications.replace('Earlier assertion\t12345', 'Earlier assertion\t23456');
  await seed();
  useLiveClock();
  const hgvs = 'NP_000305.3:p.Glu256Ter';
  const reply = (variationIds: unknown[]) =>
    Response.json({
      '@id': 'http://reg.genome.network/allele/PA254256',
      type: 'amino-acid',
      externalRecords: {
        ClinVarVariations: variationIds.map((variationId) => ({ variationId })),
      },
    });
  live
    .mockResolvedValueOnce(reply([23456, 12345, 23456, 99999, 0, '1', null]))
    .mockResolvedValueOnce(reply([99999, 12345, 23456]))
    .mockResolvedValueOnce(reply([12345, 23456, 99999]))
    .mockResolvedValueOnce(reply([23456, 12345, 88888]))
    .mockResolvedValueOnce(reply([12345, 23456, 99999]))
    .mockResolvedValueOnce(reply([12345, 23456]))
    .mockResolvedValueOnce(reply([12345, 23456]))
    .mockResolvedValueOnce(reply([99999]));

  const page = await searchResult({ hgvs, limit: 1 });
  expect(page).toMatchObject({
    total: 3,
    items: [{ uuid: first }],
    has_more: true,
    resolution: {
      resolved_via: 'allele_registry_protein',
      protein_allele: 'PA254256',
      clinvar_variation_ids: ['12345', '23456', '99999'],
    },
  });
  expect(page.notices).toContain(
    'Matches are nucleotide classifications linked by ClinVar to the protein change.',
  );
  expect(live).toHaveBeenCalledTimes(1);

  const continuation = searchResult({ hgvs, limit: 1, cursor: requireCursor(page.next_cursor) });
  await vi.runAllTimersAsync();
  const next = await continuation;
  expect(next).toMatchObject({ total: 3, items: [{ uuid: second }] });
  const lastCall = searchResult({ hgvs, limit: 1, cursor: requireCursor(next.next_cursor) });
  await vi.runAllTimersAsync();
  expect(await lastCall).toMatchObject({
    total: 3,
    items: [{ uuid: third }],
    has_more: false,
    next_cursor: null,
  });
  const changed = runToolContract(search, { hgvs, cursor: requireCursor(page.next_cursor) });
  await vi.runAllTimersAsync();
  expectError(
    await changed,
    JsonRpcErrorCode.ValidationError,
    'invalid_cursor',
    'without a cursor',
  );

  const [version, binding] = JSON.parse(
    Buffer.from(requireCursor(page.next_cursor), 'base64url').toString('utf8'),
  );
  const pastEnd = Buffer.from(JSON.stringify([version, binding, ['2024-02-01', third]])).toString(
    'base64url',
  );
  const exhausted = searchResult({ hgvs, cursor: pastEnd });
  await vi.runAllTimersAsync();
  expect(await exhausted).toMatchObject({ total: 3, items: [], next_cursor: null });

  const intersection = searchResult({ hgvs, clinvar_variation_id: '23456', limit: 501 });
  await vi.runAllTimersAsync();
  expect(await intersection).toMatchObject({ total: 1, items: [{ uuid: third }], limit: 500 });
  const disjoint = searchResult({ hgvs, clinvar_variation_id: '99999' });
  await vi.runAllTimersAsync();
  expect(await disjoint).toMatchObject({ total: 0, items: [], next_cursor: null });
  const noRows = searchResult({ hgvs });
  await vi.runAllTimersAsync();
  expect(await noRows).toMatchObject({
    total: 0,
    items: [],
    empty_filters: ['hgvs'],
    resolution: { resolved_via: 'allele_registry_protein', clinvar_variation_ids: ['99999'] },
  });
  expectError(
    await runToolContract(search, { hgvs: `${hgvs} note` }),
    JsonRpcErrorCode.ValidationError,
    'invalid_filter',
    'accepted selector forms',
  );
  expect(live).toHaveBeenCalledTimes(8);
});

it('rechecks exact HGVS after the Registry reply', async () => {
  await seed();
  useLiveClock();
  const hgvs = 'NP_000305.3:p.Glu256Ter';
  live.mockImplementationOnce(async () => {
    classifications = classifications.replace(alternateHgvs, hgvs);
    expect((await refreshMirror()).updated).toContain('classifications');
    return Response.json({
      '@id': 'http://reg.genome.network/allele/PA254256',
      externalRecords: { ClinVarVariations: [{ variationId: 99999 }] },
    });
  });
  expect(await searchResult({ hgvs })).toMatchObject({
    total: 1,
    items: [{ uuid: first }],
    resolution: { resolved_via: 'mirror_hgvs' },
  });
  expect(live).toHaveBeenCalledTimes(1);
});

it('cancels the Registry lookup without retrying or returning a page', async () => {
  await seed();
  useLiveClock();
  const caller = new AbortController();
  live.mockImplementationOnce(async (_input, init) => {
    caller.abort();
    init?.signal?.throwIfAborted();
    throw new Error('Expected cancellation to reach the fetch signal');
  });
  const result = await runToolContract(
    search,
    { hgvs: 'NP_000305.3:p.Glu256Ter' },
    { context: { signal: caller.signal } },
  );
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(onlyText(result)).toMatch(/cancel|abort/i);
  expect(live).toHaveBeenCalledTimes(1);
});

it.each([
  undefined,
  { ClinVarVariations: { variationId: 12345 } },
  { ClinVarVariations: [null, { variationId: -1 }] },
])(
  'reports a confirmed Registry protein identity without usable links (%j) with nucleotide search guidance',
  async (externalRecords) => {
    await seed();
    useLiveClock();
    live.mockResolvedValueOnce(
      Response.json({
        '@id': 'http://reg.genome.network/allele/PA254256',
        type: 'amino-acid',
        externalRecords,
      }),
    );
    const pending = runToolContract(search, { hgvs: 'NP_000305.3:p.Glu256Ter' });
    await vi.runAllTimersAsync();
    const result = await pending;
    expectError(result, JsonRpcErrorCode.ValidationError, 'invalid_filter', 'nucleotide HGVS');
    expect(onlyText(result)).toMatch(/PA254256.*no usable ClinVar Variation IDs/);
    expect(onlyText(result)).toContain('CAid or ClinVar Variation ID');
    expect(live).toHaveBeenCalledTimes(1);
  },
);

it('reports a typed Registry 400 as an HGVS input error without retrying', async () => {
  await seed();
  useLiveClock();
  live.mockResolvedValueOnce(
    Response.json(
      {
        errorType: 'IncorrectReferenceAllele',
        message: 'Reference allele does not match.',
        region: 'upstream-only data',
      },
      { status: 400 },
    ),
  );
  const pending = runToolContract(search, { hgvs: registryHgvs });
  await vi.runAllTimersAsync();
  const result = await pending;
  expectError(
    result,
    JsonRpcErrorCode.ValidationError,
    'invalid_filter',
    'Correct the hgvs expression',
  );
  expect(result.structuredContent).toMatchObject({
    error: {
      message: expect.stringContaining('Reference allele does not match.'),
      data: { errorType: 'IncorrectReferenceAllele' },
    },
  });
  expect(onlyText(result)).toContain('IncorrectReferenceAllele');
  expect(onlyText(result)).toContain('Reference allele does not match.');
  expect(live).toHaveBeenCalledTimes(1);
});

it('keeps malformed Registry 400 replies and transient 5xx replies as service failures', async () => {
  await seed();
  useLiveClock();
  live
    .mockResolvedValueOnce(Response.json({ errorType: 'HgvsParsingError' }, { status: 400 }))
    .mockImplementation(async () =>
      Response.json({ errorType: 'InternalServerError', message: 'Unavailable' }, { status: 500 }),
    );
  for (const calls of [1, 4]) {
    const pending = runToolContract(search, { hgvs: registryHgvs });
    await vi.runAllTimersAsync();
    expectError(
      await pending,
      JsonRpcErrorCode.ServiceUnavailable,
      'allele_resolution_unavailable',
      'ClinVar Variation ID',
    );
    expect(live).toHaveBeenCalledTimes(calls);
  }
});

it('accepts classification aliases and unversioned VCV accessions', async () => {
  await seed();
  for (const [alias, full] of [
    ['VUS', 'Uncertain Significance'],
    ['LP', 'Likely Pathogenic'],
    ['LB', 'Likely Benign'],
  ] as const) {
    expect(await searchResult({ classification: alias })).toEqual(
      await searchResult({ classification: full }),
    );
  }
  expect(await searchResult({ clinvar_variation_id: 'vcv000012345' })).toEqual(
    await searchResult({ clinvar_variation_id: '12345' }),
  );
  expectError(
    await runToolContract(search, { clinvar_variation_id: 'VCV000012345.1' }),
    JsonRpcErrorCode.ValidationError,
    'invalid_filter',
    'unversioned VCV',
  );
  expect(live).not.toHaveBeenCalled();
});

it.each([' sample note', '\tmetadata', '\u0000', 'extra', 'AC'])(
  'rejects an HGVS selector with suffix %j before consulting the Allele Registry',
  async (suffix) => {
    await seed();
    live.mockImplementation(async () => Response.json({ '@id': '_:CA' }));
    expectError(
      await runToolContract(search, { hgvs: registryHgvs + suffix }),
      JsonRpcErrorCode.ValidationError,
      'invalid_filter',
      'accepted selector forms',
    );
    expect(live).not.toHaveBeenCalled();
  },
);

it('uses an exact HGVS match with the published protein annotation only from the mirror', async () => {
  const hgvs = 'NM_012345.2(NEWGENE):c.12A>G (p.Lys4Arg)';
  classifications = classifications.replace(alternateHgvs, hgvs);
  await seed();
  expect(await searchResult({ hgvs })).toMatchObject({
    total: 1,
    resolution: { resolved_via: 'mirror_hgvs' },
  });
  expect(live).not.toHaveBeenCalled();
});

it('forwards standalone accessions, isoforms, uncertain positions and compound alleles verbatim', async () => {
  await seed();
  useLiveClock();
  live.mockImplementation(async () => Response.json({ '@id': '_:CA' }));
  for (const hgvs of [
    'NC_000021.9:g.(?_34787801)_(35048958_?)del',
    'LRG_199t1:c.[2376G>C];[3103del]',
    'CM000674.2:g.102917087_102917088del',
    'J02448.1:g.230A>G',
    'ENST00000288602.10:c.740T>C',
    'NC_000023.11(NM_004006.2):c.93+1G>T',
    'P04637-2:p.(Arg175His)',
  ]) {
    const pending = searchResult({ hgvs });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ items: [], resolution: { resolved_via: 'unresolved' } });
    expect(new URL(String(live.mock.lastCall?.[0])).searchParams.get('hgvs')).toBe(hgvs);
  }
});

it('retains the mirrored header if a complete-looking evidence body is incomplete in transit', async () => {
  await seed();
  useLiveClock();
  live.mockImplementation(async () =>
    Response.json(document(first), { headers: { 'content-length': '100000' } }),
  );
  const pending = runToolContract(detail, { uuids: [first] });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(JSON.parse(onlyText(result))).toEqual(result.structuredContent);
  expect(detail.output.parse(result.structuredContent).items).toMatchObject([
    {
      uuid: first,
      found: true,
      header_source: 'mirror',
      criteria_source: 'unavailable',
      reason: 'upstream_unavailable',
    },
  ]);
});

it('retains page counts and continuations after an oversized replacement snapshot', async () => {
  await seed();
  const query = { hgvs: exactHgvs, limit: 1 };
  const page = await searchResult(query);
  classificationHeaders = { 'content-length': String(129 * 1024 * 1024) };
  classifications = mirrorBody('Replacement discussion');
  expect(await refreshMirror()).toMatchObject({ status: 'partial', updated: [] });
  const continued = await searchResult({ ...query, cursor: requireCursor(page.next_cursor) });
  expect(continued.total).toBe(page.total);
  expect(continued.items[0]?.uuid).toBe(second);
  expect(continued.sources).toContainEqual(
    expect.objectContaining({
      id: 'classifications',
      count: 3,
      failure: 'invalid_snapshot',
      generation: 1,
    }),
  );
  expect(live).not.toHaveBeenCalled();
});

it('reports oversized live evidence as invalid while retaining the published header', async () => {
  await seed();
  useLiveClock();
  live.mockImplementation(async () =>
    Response.json(document(first), { headers: { 'content-length': String(9 * 1024 * 1024) } }),
  );
  const pending = runToolContract(detail, { uuids: [first] });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(JSON.parse(onlyText(result))).toEqual(result.structuredContent);
  expect(detail.output.parse(result.structuredContent).items).toMatchObject([
    {
      uuid: first,
      found: true,
      header_source: 'mirror',
      criteria_source: 'unavailable',
      reason: 'invalid_response',
    },
  ]);
  expect(live).toHaveBeenCalledOnce();
});

it('reports invalid inputs and an uninitialized mirror as recoverable tool errors', async () => {
  for (const [input, message] of [
    [{ gene: '' }, 'at least one classification filter'],
    [{ gene: 'HGNC:BAD' }, 'For gene'],
    [{ caid: 'a1' }, 'For caid'],
    [{ condition: 'MONDO:1' }, 'For condition'],
    [{ classification: 'unknown' }, 'For classification'],
    [{ hgvs: 'invalid' }, 'For hgvs'],
    [{ gene: 'NEWGENE', limit: 0 }, 'For limit'],
  ] as const) {
    const result = await runToolContract(search, input);
    expectError(
      result,
      JsonRpcErrorCode.ValidationError,
      'invalid_filter',
      'accepted selector forms',
    );
    expect(onlyText(result)).toContain(message);
  }
  expectError(
    await runToolContract(detail, { uuids: [] }),
    JsonRpcErrorCode.ValidationError,
    'invalid_filter',
    'clingen_search_variant_classifications',
  );
  const invalid = await runToolContract(detail, { uuids: ['invalid'] });
  expect(JSON.parse(onlyText(invalid))).toEqual(invalid.structuredContent);
  expect(detail.output.parse(invalid.structuredContent).items).toMatchObject([
    { input: 'invalid', status: 'invalid', reason: 'invalid_uuid' },
  ]);
  expectError(
    await runToolContract(search, { gene: 'NEWGENE' }),
    JsonRpcErrorCode.ServiceUnavailable,
    'mirror_unavailable',
    'clingen_list_reference',
  );
  expect(live).not.toHaveBeenCalled();
});

it('gives both tools the mirror database recovery when the configured path cannot be opened', async () => {
  const file = join(directory, 'file');
  await writeFile(file, '');
  configureStore([variantsCohort], { directory: file, fetch: download });
  expectError(
    await runToolContract(search, { gene: 'NEWGENE' }),
    JsonRpcErrorCode.DatabaseError,
    'mirror_database',
    'mirror verification command',
  );
  expectError(
    await runToolContract(detail, { uuids: [first] }),
    JsonRpcErrorCode.DatabaseError,
    'mirror_database',
    'mirror verification command',
  );
});

const document = (uuid: string, evidenceLine: unknown[] = []) => ({
  type: 'VariantPathogenicityInterpretation',
  uuid,
  evidenceLine,
  condition: { id: 'MONDO:0001234', label: 'Live condition' },
  variant: { id: 'CAR:CA777', relatedIdentifier: [{ id: 'ClinVar:777', label: 'Live title' }] },
  statementOutcome: { label: 'Likely Pathogenic' },
  assertionMethod: { '@id': guideline },
});

it('reports applied strength from live evidence without a mirror header', async () => {
  await seed();
  useLiveClock();
  live.mockResolvedValueOnce(
    Response.json(
      document(fourth, [
        {
          evidenceItem: [
            {
              id: 'assessment',
              type: 'CriterionAssessment',
              criterion: { label: 'BS1', defaultStrength: { label: 'Benign Supporting' } },
              statementOutcome: { label: 'Met' },
            },
          ],
        },
      ]),
    ),
  );
  const result = await runToolContract(detail, { uuids: [fourth] });
  expect(JSON.parse(onlyText(result))).toEqual(result.structuredContent);
  expect(detail.output.parse(result.structuredContent).items[0]).toMatchObject({
    header_source: 'live',
    assessments: [
      {
        assessment_id: 'assessment',
        criterion: 'BS1',
        strength: 'Benign Supporting',
      },
    ],
  });
  expect(onlyText(result)).not.toContain('default_strength');
});

it('attributes nested evidence, preserves input order, deduplicates UUIDs and defers entries above the budget', async () => {
  await seed();
  useLiveClock();
  const assessments = document(first, [
    {
      evidenceItem: [
        {
          type: 'EvidenceGroup',
          evidenceLine: [
            {
              evidenceItem: [
                {
                  id: 'assessment-a',
                  type: 'CriterionAssessment',
                  criterion: { label: 'PS3_Strong', defaultStrength: { label: 'Strong' } },
                  strength: { label: 'Moderate' },
                  statementOutcome: { label: 'Met' },
                  contribution: [{ contributionDate: { date: '2025-01-01' } }],
                  evidenceLine: [
                    {
                      evidenceItem: [
                        {
                          '@id': 'observation-a',
                          type: 'FunctionalEvidence',
                          contribution: [
                            {
                              comments: ['Observed effect.', 'Repeated independently.'],
                              contributionDate: { date: '2025-01-02' },
                            },
                          ],
                          evidenceLine: [
                            {
                              evidenceItem: [
                                {
                                  type: 'SupportingObservation',
                                  contribution: [{ comments: 'Nested annotation.' }],
                                },
                                {
                                  id: 'assessment-nested',
                                  type: 'CriterionAssessment',
                                  criterion: {
                                    label: 'PM2',
                                    defaultStrength: { label: 'Pathogenic Supporting' },
                                  },
                                  statementOutcome: { label: 'Met' },
                                  contribution: [{ comments: 'Belongs to the nested assessment.' }],
                                },
                              ],
                            },
                          ],
                        },
                        {
                          id: 'observation-b',
                          type: 'FunctionalEvidence',
                          contribution: [{ contributionDate: { date: '2025-01-03' } }],
                        },
                      ],
                    },
                  ],
                },
                {
                  id: 'assessment-b',
                  type: 'CriterionAssessment',
                  criterion: { label: 'BS1', defaultStrength: { label: 'Benign Strong' } },
                  statementOutcome: { label: 'Not Met' },
                },
              ],
            },
          ],
        },
      ],
    },
  ]);
  live.mockImplementation(async (input) => {
    if (String(input).endsWith(`/${first}`)) return Response.json(assessments);
    if (String(input).endsWith(`/${fourth}`)) return Response.json(document(fourth));
    throw new Error(`Unexpected evidence request ${input}`);
  });
  const uppercase = `  ${first.toUpperCase()}  `;
  const uuids = [fourth, 'bad', uppercase, ...Array<string>(7).fill(first), 'deferred'];
  const pending = runToolContract(detail, { uuids });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(onlyText(result))).toEqual(result.structuredContent);
  const { items, deferred } = detail.output.parse(result.structuredContent);
  expect(deferred).toEqual(['deferred']);
  expect(items.map((item) => ['uuid' in item ? item.uuid : undefined, item.input])).toEqual([
    [fourth, fourth],
    [undefined, 'bad'],
    [first, uppercase],
    ...Array(7).fill([first, first]),
  ]);
  expect(items[0]).toMatchObject({
    found: true,
    criteria_source: 'live',
    header_source: 'live',
    assessments: [],
    header: {
      uuid: fourth,
      caid: 'CA777',
      clinvar_variation_id: '777',
      condition: 'Live condition',
      title: 'Live title',
      retracted: null,
    },
  });
  expect(items[1]).toEqual({
    input: 'bad',
    status: 'invalid',
    reason: 'invalid_uuid',
    guidance: expect.stringContaining('clingen_search_variant_classifications'),
  });
  expect(items[2]).toMatchObject({
    found: true,
    criteria_source: 'live',
    header_source: 'mirror',
    header: { caid: 'CA123', title: 'Transcript allele', interpretation_summary: summary },
    assessments: [
      {
        assessment_id: 'assessment-a',
        criterion: 'PS3_Strong',
        strength: 'Moderate',
        outcome: 'Met',
        contribution_dates: [
          {
            evidence_item_id: 'assessment-a',
            evidence_item_type: 'CriterionAssessment',
            date: '2025-01-01',
          },
          {
            evidence_item_id: 'observation-a',
            evidence_item_type: 'FunctionalEvidence',
            date: '2025-01-02',
          },
          {
            evidence_item_id: 'observation-b',
            evidence_item_type: 'FunctionalEvidence',
            date: '2025-01-03',
          },
        ],
        comments: [
          {
            evidence_item_id: 'observation-a',
            evidence_item_type: 'FunctionalEvidence',
            comment: 'Observed effect.',
          },
          {
            evidence_item_id: 'observation-a',
            evidence_item_type: 'FunctionalEvidence',
            comment: 'Repeated independently.',
          },
          {
            evidence_item_id: null,
            evidence_item_type: 'SupportingObservation',
            comment: 'Nested annotation.',
          },
        ],
      },
      {
        assessment_id: 'assessment-nested',
        criterion: 'PM2',
        strength: 'Pathogenic Supporting',
        outcome: 'Met',
        contribution_dates: [],
        comments: [
          {
            evidence_item_id: 'assessment-nested',
            evidence_item_type: 'CriterionAssessment',
            comment: 'Belongs to the nested assessment.',
          },
        ],
      },
      {
        assessment_id: 'assessment-b',
        criterion: 'BS1',
        outcome: 'Not Met',
        contribution_dates: [],
        comments: [],
      },
    ],
  });
  expect(onlyText(result)).not.toContain('default_strength');
  const mirrored = items[2];
  expect(mirrored && 'assessments' in mirrored && mirrored.assessments[2]).not.toHaveProperty(
    'strength',
  );
  expect(live).toHaveBeenCalledTimes(2);
});

it('keeps mirrored data through live failures and distinguishes a 404 from unavailable evidence', async () => {
  await seed();
  useLiveClock();
  live.mockImplementation(async (input) => {
    const uuid = new URL(String(input)).pathname.split('/').at(-1);
    switch (uuid) {
      case first:
      case fourth:
        return new Response(null, { status: 404 });
      case second:
        return Response.json(
          document(second, [{ evidenceItem: [{ type: 'CriterionAssessment', id: 'incomplete' }] }]),
        );
      case third:
        return Response.json(document(second));
      case fifth:
        return new Response(null, { status: 403 });
      default:
        throw new Error(`Unexpected evidence request ${input}`);
    }
  });
  const pending = runToolContract(detail, { uuids: [first, second, third, fourth, fifth] });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(onlyText(result))).toEqual(result.structuredContent);
  expect(detail.output.parse(result.structuredContent).items).toMatchObject([
    {
      uuid: first,
      found: true,
      criteria_source: 'unavailable',
      header_source: 'mirror',
      reason: 'not_found_upstream',
      header: { interpretation_summary: summary },
    },
    { uuid: second, found: true, criteria_source: 'unavailable', reason: 'invalid_response' },
    {
      uuid: third,
      found: true,
      criteria_source: 'unavailable',
      reason: 'invalid_response',
      header: { retracted: true },
    },
    {
      uuid: fourth,
      found: false,
      reason: 'not_found_upstream',
      guidance: expect.stringContaining('clingen_search_variant_classifications'),
    },
    {
      uuid: fifth,
      status: 'unavailable',
      reason: 'upstream_unavailable',
      guidance: expect.stringContaining('clingen_search_variant_classifications'),
    },
  ]);
});

const historyUrl = (uuid: string) =>
  `https://erepo.clinicalgenome.org/evrepo/ui/summary/classification/${uuid}/version`;

it('adds version history to every found item, with and without live criteria', async () => {
  await seed();
  useLiveClock();
  live.mockImplementation(async (input) =>
    String(input).endsWith(`/${fourth}`)
      ? Response.json(document(fourth))
      : new Response(null, { status: 404 }),
  );
  history.mockImplementation(async (input) =>
    String(input).includes('/doc/sepio/')
      ? Response.json({
          data: {
            uuid: first,
            metadata: { version: '1.0.0' },
            statementOutcome: { label: 'Uncertain Significance' },
          },
        })
      : Response.json({
          data: [
            {
              uuid: first,
              docVersion: '2.0.0',
              classification: 'Benign',
              versionsList: ['2.0.0', '1.0.0'],
            },
            {
              uuid: fourth,
              docVersion: '1.0.0',
              classification: 'Likely Pathogenic',
              versionsList: ['1.0.0'],
            },
          ],
        }),
  );
  const pending = runToolContract(detail, { uuids: [first, first, fourth, second, fifth, 'bad'] });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(onlyText(result))).toEqual(result.structuredContent);
  const { items } = detail.output.parse(result.structuredContent);
  const revised = {
    found: true,
    criteria_source: 'unavailable',
    header: { classification: 'Pathogenic' },
    version: '2.0.0',
    version_classification: 'Benign',
    versions: ['2.0.0', '1.0.0'],
    previous_classification: {
      status: 'found',
      version: '1.0.0',
      classification: 'Uncertain Significance',
    },
    history_url: historyUrl(first),
  };
  expect(items.slice(0, 4)).toMatchObject([
    revised,
    revised,
    {
      criteria_source: 'live',
      version: '1.0.0',
      previous_classification: { status: 'none' },
      history_url: historyUrl(fourth),
    },
    {
      criteria_source: 'unavailable',
      version: null,
      version_classification: null,
      versions: null,
      previous_classification: { status: 'unknown', reason: 'not_listed' },
      history_url: historyUrl(second),
    },
  ]);
  for (const item of items.slice(4)) expect(item).not.toHaveProperty('history_url');
  expect(history).toHaveBeenCalledTimes(2);
});

it('returns the same headers and criteria when every history request fails', async () => {
  await seed();
  const criteriaOnly = async (respond: typeof fetch) => {
    useLiveClock();
    live.mockImplementation(async (input) =>
      Response.json(document(z.string().parse(String(input).split('/').at(-1)))),
    );
    history.mockImplementation(respond);
    const pending = runToolContract(detail, { uuids: [first, second, fourth] });
    await vi.runAllTimersAsync();
    const { items } = detail.output.parse((await pending).structuredContent);
    return items.map((item) => {
      if (!('history_url' in item)) throw new Error('Expected a found item');
      const {
        version: _version,
        version_classification: _classification,
        versions: _versions,
        previous_classification,
        history_url: _url,
        ...rest
      } = item;
      expect(previous_classification.status).toBe('unknown');
      return rest;
    });
  };
  const unlisted = await criteriaOnly(async () => new Response(null, { status: 404 }));
  expect(unlisted).toHaveLength(3);
  for (const status of [429, 500, 403])
    expect(await criteriaOnly(async () => new Response(null, { status }))).toEqual(unlisted);
});

it('names a full local queue instead of an unavailable repository', async () => {
  await seed();
  useLiveClock();
  live.mockImplementation(async (input) =>
    Response.json(document(z.string().parse(String(input).split('/').at(-1)))),
  );
  const calls = Array.from({ length: 5 }, (_call, call) =>
    runToolContract(detail, {
      uuids: Array.from(
        { length: 10 },
        (_item, item) => `12345678-abcd-4000-8002-0000000000${call}${item}`,
      ),
    }),
  );
  await vi.runAllTimersAsync();
  const items = (await Promise.all(calls)).flatMap(
    (result) => detail.output.parse(result.structuredContent).items,
  );
  const shed = items.filter((item) => 'reason' in item);
  expect(items).toHaveLength(50);
  expect(shed.length).toBeGreaterThan(0);
  for (const item of shed)
    expect(item).toMatchObject({
      status: 'unavailable',
      reason: 'queue_full',
      guidance: expect.stringContaining('Retry the UUID'),
    });
  expect(live).toHaveBeenCalledTimes(50 - shed.length);
});

it('reports the upstream failure of a sent request whose retry finds the queue full', async () => {
  await seed();
  useLiveClock();
  const requested = (input: Parameters<typeof fetch>[0]) => String(input).split('/').at(-1);
  live.mockImplementation(async (input) => {
    if (requested(input) === first) return new Response(null, { status: 503 });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    return Response.json(document(z.string().parse(requested(input))));
  });
  const callOfTen = (call: number) =>
    runToolContract(detail, {
      uuids: Array.from(
        { length: 10 },
        (_item, item) => `12345678-abcd-4000-8003-0000000000${call}${item}`,
      ),
    });
  const failed = runToolContract(detail, { uuids: [first] });
  const others = [1, 2, 3, 4, 5].map(callOfTen);
  // The first retry waits at least 375 ms. By then two requests are in flight and this call refills the queue.
  await vi.advanceTimersByTimeAsync(350);
  others.push(callOfTen(6));
  await vi.runAllTimersAsync();
  const result = await failed;
  expect(JSON.parse(onlyText(result))).toEqual(result.structuredContent);
  expect(detail.output.parse(result.structuredContent).items).toMatchObject([
    {
      uuid: first,
      found: true,
      criteria_source: 'unavailable',
      header: { classification: 'Pathogenic' },
      reason: 'upstream_unavailable',
      guidance: 'Retry this UUID to retrieve live criterion evidence.',
    },
  ]);
  expect(live.mock.calls.filter(([input]) => requested(input) === first)).toHaveLength(1);
  const shed = (await Promise.all(others))
    .flatMap((other) => detail.output.parse(other.structuredContent).items)
    .filter((item) => 'reason' in item && item.reason === 'queue_full');
  expect(shed.length).toBeGreaterThan(0);
});
