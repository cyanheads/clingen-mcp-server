/** tests/variants/criteria-specification.test.ts — Registry and assertion method contracts. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getCriteriaSpecification as tool } from '@/mcp-server/tools/definitions/get-criteria-specification.tool.js';
import { getVariantClassifications } from '@/mcp-server/tools/definitions/get-variant-classifications.tool.js';
import { closeStore, configureStore, refreshMirror } from '@/store/mirror-store.js';
import { variantsCohort } from '@/tracks/variants/classifications.js';

const uuid = '4424bcab-bb1a-4d11-bac2-48862c2e987b';
const panelUrl = 'https://cspec.clinicalgenome.org/cspec/ui/svi/affiliation/50013';
const vcep = 'TP53';
const base = 'https://cspec.genome.network/cspec/SequenceVariantInterpretation';
const classified = {
  type: 'VariantPathogenicityInterpretation',
  uuid,
  evidenceLine: [],
  assertionMethod: { '@id': `${base}/id/135637581`, label: 'Panel rules', version: '2.3.0' },
};
const tsv = [
  [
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
  ],
  [
    'Variant',
    '142536',
    'CA000010',
    '',
    'TP53',
    'Li-Fraumeni syndrome',
    'MONDO:0018875',
    '',
    'Pathogenic',
    'PS3',
    '',
    '',
    '',
    'TP53 VCEP',
    panelUrl,
    '2025-05-07',
    '2025-07-18',
    'false',
    `https://erepo.genome.network/evrepo/ui/classification/${uuid}`,
    uuid,
  ],
]
  .map((row) => row.join('\t'))
  .join('\n');
let directory: string;
let now = Date.now();
const live = vi.fn<typeof fetch>();
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'clingen-cspec-'));
  configureStore([variantsCohort], {
    directory,
    fetch: async (url) =>
      new Response(
        String(url).includes('hgnc')
          ? 'hgnc_id\tsymbol\tstatus\tprev_symbol\talias_symbol\tentrez_id\tomim_id\nHGNC:11998\tTP53\tApproved\t\t\t7157\t191170\n'
          : tsv,
      ),
  });
  live.mockReset();
  vi.stubGlobal('fetch', live);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  closeStore();
  await rm(directory, { recursive: true, force: true });
});

async function seed() {
  expect((await refreshMirror()).updated).toContain('classifications');
  now += 60_000;
  vi.useFakeTimers({ now });
}
async function success(pending: ReturnType<typeof runToolContract>) {
  await vi.runAllTimersAsync();
  const r = await pending;
  expect(r.isError).not.toBe(true);
  const block = r.content[0];
  if (block?.type !== 'text') throw new Error('Expected JSON text');
  expect(JSON.parse(block.text)).toEqual(r.structuredContent);
  return r.structuredContent;
}
it('keeps the panel link in a mirror header and the assertion link in a live header', async () => {
  await seed();
  const other = '0979bb04-570d-4e72-8888-0071c2bc5bd4';
  live.mockImplementation(async (url) =>
    String(url).includes('/summary/')
      ? new Response(null, { status: 404 })
      : Response.json({ ...classified, uuid: String(url).split('/').at(-1) }),
  );
  const result = await success(
    runToolContract(getVariantClassifications, { uuids: [uuid, other] }),
  );
  expect(result).toMatchObject({
    items: [
      { header_source: 'mirror', header: { guideline_url: panelUrl } },
      { header_source: 'live', header: { guideline_url: `${base}/id/135637581` } },
    ],
  });
  const specification = { label: 'Panel rules', url: `${base}/id/135637581`, version: '2.3.0' };
  expect(result).toMatchObject({ items: [{ specification }, { specification }] });
  live.mockImplementation(async (url) =>
    String(url).includes('/summary/')
      ? new Response(null, { status: 404 })
      : Response.json({ ...classified, assertionMethod: { '@id': panelUrl } }),
  );
  expect(
    await success(runToolContract(getVariantClassifications, { uuids: [uuid] })),
  ).toMatchObject({
    items: [
      { criteria_source: 'live', specification: { label: null, version: null, url: panelUrl } },
    ],
  });
});

it('keeps specification unknown without a live assertion method', async () => {
  await seed();
  for (const doc of [undefined, { ...classified, assertionMethod: undefined }]) {
    live.mockImplementation(async (url) =>
      String(url).includes('/summary/') || !doc
        ? new Response(null, { status: 404 })
        : Response.json(doc),
    );
    expect(
      await success(runToolContract(getVariantClassifications, { uuids: [uuid] })),
    ).toMatchObject({
      items: [{ found: true, specification: null, criteria_source: doc ? 'live' : 'unavailable' }],
    });
  }
});

function entry(entId = 'GN009', ldhId = '135637581', name = 'Released', released = true) {
  return {
    entId,
    ldhId,
    entType: 'SequenceVariantInterpretation',
    ldFor: { Organization: [{ entId: '50013' }] },
    entContent: {
      title: 'Guideline',
      approvedOn: '2025-05-07',
      version: '2.4',
      states: [
        { name, current: true },
        ...(released ? [{ name: 'Released', current: false }] : []),
      ],
    },
    ld: {
      Gene: [{ entId: 'TP53' }],
      Disease: [{ entId: 'MONDO:0018875', entContent: { MONDO: { lbl: 'Li-Fraumeni syndrome' } } }],
      CriteriaCode: ['PS3', 'PM1'].map((label) => ({
        entContent: {
          label,
          originalACMGSummary: 'Original text',
          instructionsToUse: ['First', 'Second'],
          gene: ['TP53'],
          strengthDescriptor: [
            { strength: 'Strong', applicability: 'Not applicable', text: '' },
            {
              strength: 'Moderate',
              applicability: 'Applicable with VCEP specification',
              text: 'Published text',
              instructionsToUse: 'Apply once',
            },
          ],
        },
      })),
    },
  };
}
const primary = entry();
const reopened = entry('GN081', '135637582', 'Pilot Rules In Prep');
const draft = entry('GN075', '135637583', 'Pilot Rules In Prep', false);
const release = (version: string, spec = primary) => ({
  ...spec,
  entContent: { ...spec.entContent, states: [{ name: 'Released', current: true }], version },
});
function registry(
  rows: ReturnType<typeof entry>[],
  reply: (path: string) => Response,
  total = rows.length,
) {
  live.mockImplementation(async (url) => {
    const u = new URL(String(url));
    if (u.href === base) return Response.json({ data: { entCount: total } });
    if (u.pathname.endsWith('/id')) {
      const pg = Number(u.searchParams.get('pg'));
      const size = Number(u.searchParams.get('pgSize'));
      return Response.json({ data: rows.slice((pg - 1) * size, pg * size) });
    }
    return reply(u.href.slice(base.length));
  });
}
const lookup = (input: Record<string, unknown> = {}) =>
  success(runToolContract(tool, { vcep, ...input }));
it('checks exact versions, both identifiers, case, combined filters and criterion-specific instructions', async () => {
  await seed();
  const paths: string[] = [];
  registry([primary, draft], (path) => {
    paths.push(path);
    return Response.json({ data: release(path.split('/').at(-1) ?? '') });
  });
  for (const [version, specification_id] of [
    ['2.3.0', '135637581'],
    ['2.3', 'gn009'],
    ['1.0.0', 'GN009'],
  ]) {
    const result = await lookup({
      vcep: 'tp53 variant curation expert panel',
      gene: 'tp53',
      criteria: ['ps3', ' PS3 '],
      version,
      specification_id,
    });
    expect(result).toMatchObject({
      vcep: 'TP53 VCEP',
      coverage_complete: true,
      items: [
        {
          specification_id: 'GN009',
          ldh_id: '135637581',
          version,
          state: 'Released',
          under_revision: false,
          genes: ['TP53'],
          diseases: [{ id: 'MONDO:0018875', label: 'Li-Fraumeni syndrome' }],
          criteria: [
            {
              code: 'PS3',
              instructions: ['First', 'Second'],
              strengths: [
                { strength: 'Moderate', text: 'Published text', instructions: 'Apply once' },
              ],
            },
          ],
        },
      ],
    });
  }
  expect(paths).toEqual([
    '/id/GN009/version/2.3.0',
    '/id/GN009/version/2.3',
    '/id/GN009/version/1.0.0',
  ]);
});
it('uses the same criterion spelling rules for returned text and missing-code notices', async () => {
  await seed();
  const mixed = entry();
  for (const { entContent } of mixed.ld.CriteriaCode)
    entContent.label = entContent.label.toLowerCase();
  registry([mixed], () => Response.json({ data: mixed }));
  expect(await lookup({ criteria: ['PS3', 'BS1'] })).toMatchObject({
    items: [{ criteria: [{ code: 'ps3' }] }],
    notices: ['GN009 2.4 does not list BS1.'],
  });
});

it('walks past a full page, omits never-released drafts, and returns summaries from verified releases only', async () => {
  await seed();
  const paths: string[] = [];
  registry(
    [
      ...Array.from({ length: 300 }, (_, i) =>
        entry(`GN${i + 400}`, String(i + 1000), 'In Prep', false),
      ),
      primary,
      reopened,
    ],
    (path) => {
      paths.push(path);
      return Response.json({ data: path === '/id/GN009' ? primary : release('2.4', reopened) });
    },
  );
  expect(await lookup({ gene: 'TP53', version: '2.3' })).toMatchObject({
    items: [],
    coverage_complete: false,
    notices: [expect.stringContaining('GN009, GN081')],
  });
  expect(paths).toEqual([]);
  const summary = tool.output.parse(await lookup());
  expect(summary.items).toMatchObject([
    { specification_id: 'GN009', under_revision: false },
    { specification_id: 'GN081', under_revision: true },
  ]);
  expect(paths).toEqual(['/id/GN009', '/id/GN081/version/2.4']);
  expect(summary.items[0]?.criteria[0]?.strengths).toEqual([
    { strength: 'Moderate', applicability: 'Applicable with VCEP specification' },
  ]);
  expect(summary.items[0]?.criteria[0]).not.toHaveProperty('instructions');
});
it('keeps verified siblings when a version is missing, malformed, still a draft or mismatched', async () => {
  await seed();
  for (const data of [
    reopened,
    release('2.3', reopened),
    primary,
    { ...primary, ldhId: '999' },
    null,
  ]) {
    registry([primary, reopened], (path) =>
      path === '/id/GN009'
        ? Response.json({ data: primary })
        : data
          ? Response.json({ data })
          : new Response(null, { status: 500 }),
    );
    expect(await lookup()).toMatchObject({
      items: [{ specification_id: 'GN009' }],
      coverage_complete: false,
      unavailable_ids: ['GN081'],
    });
  }
  registry([primary], () => Response.json({ data: primary }));
  expect(await lookup({ version: '2.4.0' })).toMatchObject({
    coverage_complete: false,
    items: [],
    unavailable_ids: ['GN009'],
  });
  expect(await lookup({ criteria: ['BA1'] })).toMatchObject({
    items: [{ criteria: [] }],
    notices: [expect.stringContaining('BA1')],
  });
});
async function failure(input: typeof tool.input._input, reason: string) {
  const pending = runToolContract(tool, input);
  if (vi.isFakeTimers()) await vi.runAllTimersAsync();
  const r = await pending;
  expect(r.isError).toBe(true);
  expect(r.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  expect(r.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(reason) });
}
it('distinguishes invalid filters, cold mirrors, incomplete listings, and verified empty selections', async () => {
  await failure({ vcep }, 'mirror_unavailable');
  for (const bad of [
    { vcep: ' ' },
    { version: '1.2.3.4' },
    { criteria: [] },
    { criteria: ['../'] },
    { specification_id: 'GN/1' },
  ])
    await failure({ vcep, ...bad }, 'invalid_filter');
  await seed();
  expect(await lookup({ vcep: 'Unknown' })).toMatchObject({
    items: [],
    notices: [expect.stringContaining('No unique panel')],
  });
  expect(live).not.toHaveBeenCalled();
  registry([primary], () => Response.error(), 2);
  await failure({ vcep }, 'registry_unavailable');
  registry([primary, primary], () => Response.error());
  await failure({ vcep }, 'registry_unavailable');
  registry([primary, draft], () => Response.error());
  for (const query of [{ gene: 'RIT1' }, { specification_id: 'GN075' }])
    expect(await lookup(query)).toMatchObject({
      items: [],
      coverage_complete: true,
      unavailable_ids: [],
    });
});

it('reports an unreadable mirror before making Registry requests', async () => {
  closeStore();
  const file = join(directory, 'not-a-directory');
  await writeFile(file, 'invalid');
  configureStore([variantsCohort], { directory: file });
  await failure({ vcep }, 'mirror_database');
  expect(live).not.toHaveBeenCalled();
});

it('lets caller cancellation interrupt the listing instead of reporting unavailable data', async () => {
  await seed();
  const caller = new AbortController();
  live.mockImplementation(async (_, init) => {
    caller.abort();
    init?.signal?.throwIfAborted();
    throw new Error('Expected cancelled fetch');
  });
  const pending = runToolContract(tool, { vcep }, { context: { signal: caller.signal } });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(result.content[0]).toMatchObject({
    type: 'text',
    text: expect.stringMatching(/cancel|abort/i),
  });
  expect(live).toHaveBeenCalledTimes(1);
});

it('shares one deadline across a large panel and retains successful siblings', async () => {
  await seed();
  const specs = Array.from({ length: 20 }, (_, i) => entry(`GN${i + 400}`, String(i + 1000)));
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(new DOMException('Fixture deadline', 'TimeoutError')), ms);
    return ctrl.signal;
  });
  const starts = vi.fn();
  live.mockImplementation(async (url, init) => {
    if (String(url) === base) return Response.json({ data: { entCount: specs.length } });
    if (String(url).includes('?')) return Response.json({ data: specs });
    starts();
    if (String(url).endsWith('GN400')) return Response.json({ data: specs[0] });
    const signal = init?.signal;
    if (!signal) throw new Error('Expected a cancellation signal');
    return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  });
  const result = tool.output.parse(await lookup());
  expect(result.items.map((i) => i.specification_id)).toEqual(['GN400']);
  expect(result.unavailable_ids).toHaveLength(19);
  expect(result.coverage_complete).toBe(false);
  expect(starts).toHaveBeenCalledTimes(5);
});
