/** @fileoverview Publisher download through SQLite and MCP result tests for ClinGen curations. */

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ZodType, z } from 'zod';
import { getActionability as actionability } from '../../src/mcp-server/tools/definitions/get-actionability.tool.js';
import { getDosageSensitivityTool as dosage } from '../../src/mcp-server/tools/definitions/get-dosage-sensitivity.tool.js';
import { getGeneValidityTool as validity } from '../../src/mcp-server/tools/definitions/get-gene-validity.tool.js';
import { lookupGenes as lookup } from '../../src/mcp-server/tools/definitions/lookup-genes.tool.js';
import type { SourceId } from '../../src/store/contracts.js';
import { sourceUrls } from '../../src/store/download-source.js';
import { closeStore, configureStore, refreshMirror } from '../../src/store/mirror-store.js';
import { actionabilityCohorts } from '../../src/tracks/actionability/actionability.js';
import { dosageCohorts } from '../../src/tracks/dosage/dosage.js';
import { validityCohort } from '../../src/tracks/validity/validity.js';
import { variantsCohort } from '../../src/tracks/variants/classifications.js';
import { sourceBodies, validityCsv } from './sources.js';

const cohorts = [validityCohort, ...dosageCohorts, ...actionabilityCohorts, variantsCohort];
type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

let directory: string;
let bodies: Partial<Record<SourceId, string>>;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'clingen-curations-'));
  bodies = { ...sourceBodies };
  configureStore(cohorts, {
    directory,
    fetch: async (input) => {
      const url = String(input);
      const id = (Object.keys(sourceUrls) as SourceId[]).find(
        (source) => sourceUrls[source] === url,
      );
      if (!id) throw new Error(`Unexpected fixture request: ${url}`);
      const body = bodies[id];
      return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
    },
  });
});

afterEach(() => {
  closeStore();
  rmSync(directory, { recursive: true, force: true });
});

function textContent(result: ToolResult) {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

function success<T>(result: ToolResult, output: ZodType<T>): T {
  expect(result.isError, textContent(result)).not.toBe(true);
  expect(JSON.parse(textContent(result))).toEqual(result.structuredContent);
  return output.parse(result.structuredContent);
}

function failure(result: ToolResult, code: number, reason: string, hint: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code, data: { reason, recovery: { hint: expect.stringContaining(hint) } } },
  });
  expect(textContent(result)).toContain(hint);
}

/** Replace one named cell in every row of a dosage TSV fixture that starts with the given key. */
function withCell(tsv: string, key: string, column: string, value: string) {
  const lines = tsv.split('\n').map((line) => line.split('\t'));
  const index = lines[1]?.indexOf(column) ?? -1;
  if (index < 0) throw new Error(`Unknown fixture column: ${column}`);
  return lines
    .map((cells) => (cells[0] === key ? cells.with(index, value) : cells).join('\t'))
    .join('\n');
}

async function populate() {
  const refreshed = await refreshMirror();
  expect(refreshed.sources.filter((source) => source.failure)).toEqual([]);
  expect(refreshed.updated).toHaveLength(Object.keys(sourceBodies).length);
}

describe('gene validity', () => {
  it('diagnoses every gene in validity and dosage batches without changing the selected rows', async () => {
    await populate();
    const genes = [' oldalpha ', 'UNKNOWN', 'OLDALPHA', 'SHARED', 'HGNC:99999999', 'DELTA'];
    const resolutions = [
      { input: ' oldalpha ', status: 'resolved', hgnc_id: 'HGNC:100', symbol: 'ALPHA' },
      { input: 'UNKNOWN', status: 'unmatched', hgnc_id: null, symbol: null },
      { input: 'OLDALPHA', status: 'resolved', hgnc_id: 'HGNC:100', symbol: 'ALPHA' },
      { input: 'SHARED', status: 'ambiguous', hgnc_id: null, symbol: null },
      { input: 'HGNC:99999999', status: 'unmatched', hgnc_id: null, symbol: null },
      { input: 'DELTA', status: 'resolved', hgnc_id: 'HGNC:400', symbol: 'DELTA' },
    ];
    const valid = success(
      await runToolContract(validity, { genes, classification: 'Strong' }),
      validity.output,
    );
    const dos = success(
      await runToolContract(dosage, { genes, mode: 'gene', limit: 501 }),
      dosage.output,
    );
    expect(valid).toMatchObject({ total: 0, filters: { gene_resolutions: resolutions } });
    expect(dos).toMatchObject({
      total: 1,
      limit: 500,
      items: [{ hgnc_id: 'HGNC:100' }],
      filters: { gene_resolutions: resolutions },
    });
    for (const result of [valid, dos]) {
      expect(result.notices).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            'No HGNC gene or ClinGen record matches: UNKNOWN, HGNC:99999999.',
          ),
          expect.stringContaining('Ambiguous gene symbol SHARED'),
        ]),
      );
    }
  });

  it('distinguishes source-only matches from unresolved selectors when HGNC is unavailable', async () => {
    delete bodies.hgnc;
    await refreshMirror();
    const genes = ['ALPHA', 'HGNC:100', 'UNKNOWN'];
    const valid = success(
      await runToolContract(validity, { genes, classification: 'Strong' }),
      validity.output,
    );
    const dos = success(
      await runToolContract(dosage, { genes, mode: 'gene', hi_code: '2' }),
      dosage.output,
    );
    for (const result of [valid, dos]) {
      expect(result).toMatchObject({
        total: 0,
        filters: {
          gene_resolutions: [
            { input: 'ALPHA', status: 'source_match', hgnc_id: null, symbol: null },
            { input: 'HGNC:100', status: 'source_match', hgnc_id: null, symbol: null },
            { input: 'UNKNOWN', status: 'coverage_incomplete', hgnc_id: null, symbol: null },
          ],
        },
      });
      expect(result.notices).toContain(
        'No match in the available HGNC and ClinGen sources: UNKNOWN. Source coverage is incomplete.',
      );
    }
  });

  it('preserves mixed-batch union membership, duplicate selectors and the legacy cursor binding', async () => {
    await populate();
    const genes = ['OLDALPHA', 'UNKNOWN', 'OLDALPHA', 'SHARED', 'HGNC:99999999'];
    const first = success(await runToolContract(validity, { genes, limit: 1 }), validity.output);
    expect(first).toMatchObject({
      total: 2,
      filters: { genes },
      items: [{ assertion_id: 'CGGV:assertion_1' }],
    });
    const signature = createHash('sha256')
      .update(
        JSON.stringify(['clingen_get_gene_validity', { genes }, '[["hgnc",1],["validity",1]]']),
      )
      .digest('base64url');
    const cursor = Buffer.from(
      JSON.stringify([1, signature, ['2025-01-02T00:00:00.000Z', 'CGGV:assertion_1']]),
    ).toString('base64url');
    expect(
      Buffer.from(z.string().parse(first.next_cursor), 'base64url').toString('utf8'),
    ).toContain(signature);
    const second = success(
      await runToolContract(validity, { genes, limit: 1, cursor }),
      validity.output,
    );
    expect(second.items).toMatchObject([{ assertion_id: 'CGGCIEX:assertion_1' }]);
  });

  it('finds historical symbols and literal quoted disease names across keyset pages', async () => {
    await populate();
    const filters = {
      genes: [' oldalpha '],
      disease: 'Rare "Alpha"',
      moi: ' ad ',
      gcep: 'EXAMPLE ALPHA PANEL',
    };
    const first = success(
      await runToolContract(validity, { ...filters, limit: 1 }),
      validity.output,
    );
    expect(first).toMatchObject({
      total: 2,
      has_more: true,
      limit: 1,
      coverage_complete: true,
      items: [
        {
          assertion_id: 'CGGV:assertion_1',
          classification: 'Refuted',
          disease: 'Rare, "Alpha" disorder',
          sop: null,
        },
      ],
      sources: expect.arrayContaining([
        expect.objectContaining({
          id: 'validity',
          count: 3,
          status: 'ready',
          publisher_date: '2025-01-01',
        }),
      ]),
    });
    const second = success(
      await runToolContract(validity, { ...filters, limit: 1, cursor: first.next_cursor ?? '' }),
      validity.output,
    );
    expect(second).toMatchObject({
      total: 2,
      has_more: false,
      next_cursor: null,
      items: [{ assertion_id: 'CGGCIEX:assertion_1', classification: 'Definitive', sop: '8' }],
    });
    failure(
      await runToolContract(validity, { ...filters, moi: 'AR', cursor: first.next_cursor ?? '' }),
      JsonRpcErrorCode.ValidationError,
      'invalid_cursor',
      'without a cursor',
    );
  });

  it('clamps oversized pages and distinguishes a filter miss from an empty intersection', async () => {
    await populate();
    const missed = success(
      await runToolContract(validity, { genes: ['ALPHA'], disease: 'mondo:0000002', limit: 501 }),
      validity.output,
    );
    expect(missed).toMatchObject({ items: [], total: 0, limit: 500, next_cursor: null });
    expect(missed.notices.join(' ')).toMatch(/combination.*clingen_list_reference/);
    const missingFilter = success(
      await runToolContract(validity, { genes: ['ALPHA'], disease: 'Nonexistent syndrome' }),
      validity.output,
    );
    expect(missingFilter.notices).toContain('No matches for: disease.');
  });

  it('returns an empty terminal page when the sort position is already past the end', async () => {
    await populate();
    const filters = { genes: ['ALPHA'], limit: 1 };
    const first = success(await runToolContract(validity, filters), validity.output);
    const decoded = Buffer.from(z.string().parse(first.next_cursor), 'base64url').toString('utf8');
    const [version, binding] = z
      .tuple([z.literal(1), z.string(), z.unknown()])
      .parse(JSON.parse(decoded));
    const cursor = Buffer.from(
      JSON.stringify([version, binding, ['2000-01-01T00:00:00Z', 'CGGV:assertion_9']]),
    ).toString('base64url');
    const pastEnd = success(
      await runToolContract(validity, { ...filters, cursor }),
      validity.output,
    );
    expect(pastEnd).toMatchObject({ total: 2, items: [], has_more: false, next_cursor: null });
  });

  it('rejects a refresh with the same full report key and keeps the prior snapshot', async () => {
    await populate();
    bodies.validity = validityCsv(true);
    const refresh = await refreshMirror();
    expect(refresh.status).toBe('partial');
    expect(refresh.updated).not.toContain('validity');
    const prior = success(await runToolContract(validity, { genes: ['ALPHA'] }), validity.output);
    expect(prior.items.map((item) => item.assertion_id)).toEqual([
      'CGGV:assertion_1',
      'CGGCIEX:assertion_1',
    ]);
    expect(prior.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'validity',
          count: 3,
          status: 'stale',
          failure: 'invalid_snapshot',
        }),
      ]),
    );
  });

  it('keeps an existing continuation through an unchanged check and invalidates it on publication', async () => {
    await populate();
    const filters = { genes: ['ALPHA'], limit: 1 };
    const first = success(await runToolContract(validity, filters), validity.output);
    const cursor = z.string().parse(first.next_cursor);
    expect((await refreshMirror()).updated).toEqual([]);
    const next = success(await runToolContract(validity, { ...filters, cursor }), validity.output);
    expect(next.items).toMatchObject([{ assertion_id: 'CGGCIEX:assertion_1' }]);

    bodies.validity = sourceBodies.validity.replace('"Refuted"', '"Disputed"');
    expect((await refreshMirror()).updated).toContain('validity');
    failure(
      await runToolContract(validity, { ...filters, cursor }),
      JsonRpcErrorCode.ValidationError,
      'invalid_cursor',
      'without a cursor',
    );
    const restarted = success(await runToolContract(validity, filters), validity.output);
    expect(restarted.items).toMatchObject([{ classification: 'Disputed' }]);
  });

  it.each(['OMIM:1', 'mondo:0000001', 'ORPHA:123', 'MONDO:000123', ' '])(
    'loads a validity feed with non-MONDO disease ID %j as null and reports the published value',
    async (diseaseId) => {
      bodies.validity = sourceBodies.validity.replace('"MONDO:0000001"', `"${diseaseId}"`);
      await populate();
      const firstPage = success(
        await runToolContract(validity, { genes: ['ALPHA'], limit: 1 }),
        validity.output,
      );
      expect(firstPage).toMatchObject({
        total: 2,
        items: [
          {
            assertion_id: 'CGGV:assertion_1',
            disease: 'Rare, "Alpha" disorder',
            mondo_id: null,
          },
        ],
      });
      expect(firstPage.items[0]).not.toHaveProperty('disease_id_anomaly');
      const expectedNotice = `validity lists ${JSON.stringify(diseaseId)} as the disease ID for CGGV:assertion_1. It is not a valid MONDO ID, so mondo_id is null for that assertion.`;
      expect(firstPage.notices).toContain(expectedNotice);
      expect(firstPage.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'validity', status: 'ready', failure: null }),
        ]),
      );

      const secondPage = success(
        await runToolContract(validity, {
          genes: ['ALPHA'],
          limit: 1,
          cursor: z.string().parse(firstPage.next_cursor),
        }),
        validity.output,
      );
      expect(secondPage.items).toMatchObject([
        { assertion_id: 'CGGCIEX:assertion_1', mondo_id: 'MONDO:0000001' },
      ]);
      expect(secondPage.notices.some((notice) => notice.includes('not a valid MONDO ID'))).toBe(
        false,
      );

      const byName = success(
        await runToolContract(validity, { disease: 'Rare Alpha' }),
        validity.output,
      );
      expect(byName.total).toBe(2);
      expect(byName.notices).toContain(expectedNotice);

      const unaffected = success(
        await runToolContract(validity, { disease: 'MONDO:0000002' }),
        validity.output,
      );
      expect(unaffected.total).toBe(1);
      expect(unaffected.notices.some((notice) => notice.includes('not a valid MONDO ID'))).toBe(
        false,
      );

      const inventory = success(await runToolContract(lookup, { genes: ['ALPHA'] }), lookup.output);
      expect(inventory.items[0]).toMatchObject({
        found: true,
        validity: {
          status: 'curated',
          complete: true,
          assertions: [
            { assertion_id: 'CGGV:assertion_1', mondo_id: null },
            { assertion_id: 'CGGCIEX:assertion_1', mondo_id: 'MONDO:0000001' },
          ],
        },
      });
    },
  );

  it('loads a validity row with a blank disease ID as null without an anomaly notice', async () => {
    bodies.validity = sourceBodies.validity.replace('"MONDO:0000001"', '""');
    await populate();
    const result = success(await runToolContract(validity, { genes: ['ALPHA'] }), validity.output);
    expect(result.items).toMatchObject([
      { assertion_id: 'CGGV:assertion_1', mondo_id: null },
      { assertion_id: 'CGGCIEX:assertion_1', mondo_id: 'MONDO:0000001' },
    ]);
    expect(result.notices.some((notice) => notice.includes('not a valid MONDO ID'))).toBe(false);
    const inventory = success(await runToolContract(lookup, { genes: ['ALPHA'] }), lookup.output);
    expect(inventory.items[0]).toMatchObject({
      found: true,
      validity: {
        assertions: [
          { assertion_id: 'CGGV:assertion_1', mondo_id: null },
          { assertion_id: 'CGGCIEX:assertion_1', mondo_id: 'MONDO:0000001' },
        ],
      },
    });
  });

  it.each([
    {
      problem: 'a renamed header column',
      change: (body: string) => body.replace('"DISEASE ID (MONDO)"', '"DISEASE ID"'),
    },
    {
      problem: 'a wrong row width',
      change: (body: string) => body.replace(',"Example Alpha Panel"', ''),
    },
    {
      problem: 'an invalid HGNC ID',
      change: (body: string) => body.replace('"HGNC:100"', '"OMIM:100"'),
    },
    {
      problem: 'an invalid ONLINE REPORT URL',
      change: (body: string) =>
        body.replace(
          'https://search.clinicalgenome.org/kb/gene-validity/CGGV:assertion_1',
          'https://example.invalid/report/1',
        ),
    },
    {
      problem: 'an empty required gene symbol',
      change: (body: string) => body.replace('"ALPHA"', '""'),
    },
    {
      problem: 'an unparseable classification date',
      change: (body: string) => body.replace('"2025-01-02"', '"not-a-date"'),
    },
  ])('rejects a validity feed with $problem and keeps the prior snapshot', async ({ change }) => {
    await populate();
    bodies.validity = change(sourceBodies.validity.replace('"Refuted"', '"Disputed"'));
    const refresh = await refreshMirror();
    expect(refresh.status).toBe('partial');
    expect(refresh.updated).not.toContain('validity');
    const prior = success(await runToolContract(validity, { genes: ['ALPHA'] }), validity.output);
    expect(prior.items).toMatchObject([
      { assertion_id: 'CGGV:assertion_1', classification: 'Refuted', mondo_id: 'MONDO:0000001' },
      { assertion_id: 'CGGCIEX:assertion_1', classification: 'Definitive' },
    ]);
    expect(prior.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'validity',
          status: 'stale',
          failure: 'invalid_snapshot',
        }),
      ]),
    );
  });

  it('loads unquoted dosage, MONDO title and actionability consensus TSVs with leading quotes verbatim', async () => {
    bodies.mondo_titles = 'MONDO:0000001\t"Alpha" disorder\n';
    bodies.dosage_region_grch38 = sourceBodies.dosage_region_grch38.replace(
      'Example region',
      '"Example" region',
    );
    bodies.dosage_gene_grch38 = sourceBodies.dosage_gene_grch38.replace(
      'Dosage sensitivity unlikely',
      '"Dosage" sensitivity unlikely',
    );
    bodies.consensus_adult = sourceBodies.consensus_adult.replace(
      'Alpha disorder',
      '"Alpha" disorder',
    );
    await populate();
    const region = success(
      await runToolContract(dosage, {
        mode: 'interval',
        assembly: 'GRCh38',
        chromosome: 'X',
        start: 200,
        end: 250,
      }),
      dosage.output,
    );
    expect(region.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gene: 'OLDALPHA',
          hi: expect.objectContaining({ disease: '"Alpha" disorder' }),
          ts: expect.objectContaining({ raw_label: '"Dosage" sensitivity unlikely' }),
        }),
        expect.objectContaining({
          isca_id: 'ISCA-1',
          region_name: '"Example" region',
        }),
      ]),
    );
    const acted = success(
      await runToolContract(actionability, { curation_id: 'AC10', context: 'adult' }),
      actionability.output,
    );
    expect(acted.items[0]?.subjects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gene: 'OLDALPHA',
          consensus: 'Strong',
        }),
      ]),
    );
  });
});

describe('gene validity dates without a time zone', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { zone: 'Asia/Tokyo', date: '2025-01-02T00:00:00', total: 1 },
    { zone: 'America/Los_Angeles', date: '2025-01-01T23:00:00', total: 0 },
  ])(
    'compares $date with classified_since in UTC on a host in $zone',
    async ({ zone, date, total }) => {
      vi.stubEnv('TZ', zone);
      expect(new Date(date).toISOString()).not.toBe(`${date}.000Z`);
      bodies.validity = validityCsv().replace('"2025-01-02"', `"${date}"`);
      await populate();
      const bounded = success(
        await runToolContract(validity, { classified_since: '2025-01-02' }),
        validity.output,
      );
      expect(bounded.total).toBe(total);
      const all = success(await runToolContract(validity, { genes: ['ALPHA'] }), validity.output);
      expect(all.items[0]).toMatchObject({ classification: 'Refuted', classification_date: date });
    },
  );
});

describe('dosage sensitivity', () => {
  it('uses the primary evaluation date and keeps source assertions distinct', async () => {
    await populate();
    const result = success(
      await runToolContract(dosage, { mode: 'gene', genes: ['ALPHA'] }),
      dosage.output,
    );
    expect(result.items).toMatchObject([
      {
        evaluation_date: '2025-01-01',
        assertions: [{ evaluation_date: '2025-01-02' }, { evaluation_date: '2025-01-01' }],
        locations: [
          { chromosome: 'chrX', start: 100, end: 200 },
          { chromosome: 'chrY', start: 100, end: 200 },
        ],
      },
    ]);
  });

  it('supplements missing assembly locations without duplicating FTP locations or web regions', async () => {
    bodies.dosage_web = sourceBodies.dosage_web.replace(
      '"ALPHA","HGNC:100","",""',
      '"ALPHA","HGNC:100","chrX:300-400","chrX:95-215"',
    );
    bodies.dosage_web = bodies.dosage_web.replace(
      '"GAMMA","HGNC:300","",""',
      '"GAMMA","HGNC:300","chr2:8-4"," chrX : 210 - 230 "',
    );
    bodies.dosage_web += '\n"extra","ISCA-9","chr1:1-2","chrX:210-230","","","",""';
    await populate();
    const query = {
      mode: 'interval',
      assembly: 'GRCh38',
      chromosome: 'X',
      start: 210,
      end: 230,
    } as const;
    const interval = success(await runToolContract(dosage, query), dosage.output);
    expect(interval.items).toMatchObject([
      { gene: 'GAMMA', overlap: [{ bases: 21, extent: 'complete' }] },
      { isca_id: 'ISCA-1', overlap: [{ bases: 21, extent: 'partial' }] },
    ]);
    expect(interval.sources).toContainEqual(
      expect.objectContaining({
        id: 'dosage_web',
        url: 'https://search.clinicalgenome.org/kb/gene-dosage/downloadall',
      }),
    );
    const alpha = success(
      await runToolContract(dosage, { mode: 'gene', genes: ['ALPHA'] }),
      dosage.output,
    );
    expect(alpha.items[0]?.locations).toEqual([
      { chromosome: 'chrX', start: 100, end: 200 },
      { chromosome: 'chrY', start: 100, end: 200 },
    ]);
    const partial = success(await runToolContract(dosage, { ...query, end: 210 }), dosage.output);
    expect(partial.items[0]).toMatchObject({ overlap: [{ extent: 'partial', bases: 1 }] });
    const genes = ['GAMMA'];
    expect(
      success(await runToolContract(dosage, { mode: 'gene', genes }), dosage.output).items[0]
        ?.containing_regions,
    ).toMatchObject([{ isca_id: 'ISCA-1' }]);
    expect(success(await runToolContract(lookup, { genes }), lookup.output).items).toMatchObject([
      { dosage: { containing_regions: [{ isca_id: 'ISCA-1' }] } },
    ]);
    expect(
      success(
        await runToolContract(dosage, { mode: 'gene', genes, assembly: 'GRCh37' }),
        dosage.output,
      ).items[0]?.locations,
    ).toBeNull();
  });

  it('searches a single region name or exact ID and keeps unmapped results', async () => {
    bodies.dosage_region_grch38 = sourceBodies.dosage_region_grch38
      .replace('Example region', '7q11.23 Williams-Beuren region')
      .replace('chrX:200-250\t\t', 'tbd\t2024-02-29\t3');
    await populate();
    for (const region of [' isca-1 ', '7Q11.23 Williams', 'beuren williams']) {
      const result = success(
        await runToolContract(dosage, {
          mode: 'search',
          region,
          hi_code: '3',
          ts_code: 'Not yet evaluated',
          evaluated_since: '2024-02-29',
        }),
        dosage.output,
      );
      expect(result).toMatchObject({
        coverage_complete: true,
        total: 1,
        filters: { assembly: 'GRCh38', evaluated_since: '2024-02-29', ts_code: '-1' },
        items: [{ isca_id: 'ISCA-1', locations: null }],
      });
      expect(result.items[0]).not.toHaveProperty('containing_regions');
      expect(result.items[0]).not.toHaveProperty('overlap');
    }
    for (const region of ['Williams HIP1', 'ISCA-10', 'Will']) {
      const result = success(
        await runToolContract(dosage, { mode: 'search', region }),
        dosage.output,
      );
      expect(result.total).toBe(0);
      expect(result.notices.join(' ')).toContain('search');
    }
  });

  it('supports web-only intervals and reports when requested membership is unavailable', async () => {
    delete bodies.dosage_gene_grch38;
    delete bodies.dosage_region_grch38;
    bodies.dosage_web = sourceBodies.dosage_web.replace(
      '"GAMMA","HGNC:300","",""',
      '"GAMMA","HGNC:300","","chrX:210-230"',
    );
    await refreshMirror();
    const interval = success(
      await runToolContract(dosage, {
        mode: 'interval',
        assembly: 'GRCh38',
        chromosome: 'X',
        start: 210,
        end: 230,
      }),
      dosage.output,
    );
    expect(interval).toMatchObject({ coverage_complete: false, items: [{ gene: 'GAMMA' }] });
    const gene = success(
      await runToolContract(dosage, { mode: 'gene', genes: ['GAMMA'] }),
      dosage.output,
    );
    expect(gene.items).toMatchObject([{ containing_regions: null }]);
    const search = success(
      await runToolContract(dosage, { mode: 'search', hi_code: '40' }),
      dosage.output,
    );
    expect(search).toMatchObject({ coverage_complete: false, items: [{ gene: 'GAMMA' }] });
    expect(search.notices.join(' ')).toContain('partial');
    failure(
      await runToolContract(dosage, { mode: 'search', region: 'ISCA-1' }),
      JsonRpcErrorCode.ServiceUnavailable,
      'mirror_unavailable',
      'clingen_list_reference',
    );
  });

  it('combines search scores on one assertion and compares primary dates in UTC', async () => {
    bodies.dosage_web = sourceBodies.dosage_web.replace('2025-01-03', '2025-01-02T23:30:00-04:00');
    await populate();
    const search = async (filters: Record<string, unknown>) =>
      success(await runToolContract(dosage, { mode: 'search', ...filters }), dosage.output);
    expect((await search({ hi_code: '3', ts_code: '40' })).total).toBe(0);
    expect((await search({ hi_code: '3', ts_code: '0' })).items).toMatchObject([
      { gene: 'OLDALPHA' },
    ]);
    expect((await search({ evaluated_since: '2025-01-03' })).items).toMatchObject([
      { gene: 'GAMMA', evaluation_date: '2025-01-02T23:30:00-04:00' },
    ]);
    expect((await search({ evaluated_since: '2025-01-02' })).total).toBe(1);
    expect((await search({ evaluated_since: '2025-01-01' })).total).toBe(2);
    expect((await search({ evaluated_since: '9999-12-31' })).total).toBe(0);
    const first = await search({ ts_code: '-1', limit: 1 });
    expect(first).toMatchObject({
      total: 2,
      has_more: true,
      items: [{ gene: 'BETA', locations: null }],
    });
    const cursor = z.string().parse(first.next_cursor);
    const last = await search({ ts_code: 'Not yet evaluated', cursor, limit: 501 });
    expect(last).toMatchObject({
      total: 2,
      limit: 500,
      has_more: false,
      next_cursor: null,
      items: [{ isca_id: 'ISCA-1' }],
    });
    expect(last.notices.join(' ')).toContain('500');
    for (const changed of [{ region: 'Example' }, { evaluated_since: '2025-01-01' }])
      failure(
        await runToolContract(dosage, { mode: 'search', ts_code: '-1', cursor, ...changed }),
        JsonRpcErrorCode.ValidationError,
        'invalid_cursor',
        'Repeat',
      );
  });

  it('rejects missing or incompatible search selectors and redirects ISCA misses in mixed gene batches', async () => {
    await populate();
    for (const input of [
      { mode: 'search', region: '  ' },
      { mode: 'search', region: '...' },
      { mode: 'search', hi_code: '3', genes: ['GAMMA'] },
      { mode: 'search', region: 'Example', start: 2 },
      { mode: 'gene', genes: ['ALPHA'], region: 'Example' },
      { mode: 'interval', evaluated_since: '2020-02-01' },
    ] satisfies z.input<typeof dosage.input>[])
      failure(
        await runToolContract(dosage, input),
        JsonRpcErrorCode.ValidationError,
        'invalid_filter',
        'clingen_list_reference',
      );
    for (const evaluated_since of ['2025-02-29', '2024-02-01T00:00:00Z']) {
      const invalid = await runToolContract(dosage, { mode: 'search', evaluated_since });
      expect(invalid.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_arguments' } },
      });
      expect(textContent(invalid)).toContain('evaluated_since');
    }
    const result = success(
      await runToolContract(dosage, { mode: 'gene', genes: [' isca-1 ', '7q11.23', 'GAMMA'] }),
      dosage.output,
    );
    expect(result.items).toMatchObject([{ gene: 'GAMMA' }]);
    expect(result.notices.join(' ')).toContain('7q11.23');
    expect(result.notices.join(' ')).toContain('mode "search"');
  });

  it('reports each containing region on the selected assembly once without changing gene scores', async () => {
    const regionRow = z.string().parse(sourceBodies.dosage_region_grch38.split('\n').at(-1));
    bodies.dosage_region_grch38 = [
      sourceBodies.dosage_region_grch38.replace('chrX:200-250', 'chrY:100-200'),
      regionRow.replace('ISCA-1', 'ISCA-2'),
      regionRow.replace('ISCA-1', 'ISCA-3').replace('chrX:200-250', 'chr2:100-200'),
    ].join('\n');
    bodies.dosage_region_grch38 = withCell(
      bodies.dosage_region_grch38,
      'ISCA-1',
      'Date Last Evaluated',
      '2021-02-22',
    );
    const [, , alphaRow] = sourceBodies.dosage_gene_grch38.split('\n');
    const secondContainedLocation = z
      .string()
      .parse(alphaRow)
      .replace('chrX:100-200', 'chrY:101-199');
    bodies.dosage_gene_grch38 += `\n${secondContainedLocation}`;
    await populate();
    const result = success(
      await runToolContract(dosage, { mode: 'gene', genes: ['ALPHA', 'BETA', 'GAMMA'] }),
      dosage.output,
    );
    const region = {
      isca_id: 'ISCA-1',
      region_name: 'Example region',
      hi_code: null,
      ts_code: '-1',
      evaluation_date: '2021-02-22',
      report_url: 'https://search.clinicalgenome.org/kb/gene-dosage/region/ISCA-1',
    };
    expect(result).toMatchObject({
      items: [
        { gene: 'OLDALPHA', hi: { code: '30' }, ts: { code: '40' }, containing_regions: [region] },
        { gene: 'BETA', locations: null, containing_regions: null },
        { gene: 'GAMMA', locations: null, containing_regions: null },
      ],
      sources: expect.arrayContaining([
        expect.objectContaining({ id: 'dosage_region_grch38', generation: 1 }),
      ]),
    });
    const inventory = success(
      await runToolContract(lookup, { genes: ['ALPHA', 'BETA', 'GAMMA', 'DELTA'] }),
      lookup.output,
    );
    expect(inventory.items).toMatchObject([
      { dosage: { status: 'curated', complete: true, containing_regions: [region] } },
      { dosage: { status: 'curated', complete: true, containing_regions: null } },
      { dosage: { status: 'curated', complete: true, containing_regions: null } },
      { dosage: { status: 'not_curated', complete: true, containing_regions: null } },
    ]);
    const linked = success(
      await runToolContract(dosage, { mode: 'gene', assembly: 'GRCh37', genes: ['ALPHA'] }),
      dosage.output,
    );
    expect(linked.items).toMatchObject([{ gene: 'OLDALPHA', containing_regions: [] }]);
  });

  it('reports containment unavailable when the region feed is missing', async () => {
    delete bodies.dosage_region_grch38;
    await refreshMirror();
    const result = success(
      await runToolContract(dosage, { mode: 'gene', genes: ['ALPHA'] }),
      dosage.output,
    );
    expect(result).toMatchObject({
      coverage_complete: true,
      items: [{ containing_regions: null }],
    });
    const inventory = success(await runToolContract(lookup, { genes: ['ALPHA'] }), lookup.output);
    expect(inventory.items).toMatchObject([
      { dosage: { complete: true, containing_regions: null } },
    ]);
  });

  it('reports overlap only for matched locations and returns assembly-wide unmapped score pairs', async () => {
    const region = z.string().parse(sourceBodies.dosage_region_grch38.split('\n').at(-1));
    const unmapped = region
      .replace('ISCA-1', 'ISCA-2')
      .replace('chrX:200-250\t\t', 'tbd\t2020-05-06\t2');
    bodies.dosage_region_grch38 = [sourceBodies.dosage_region_grch38, unmapped].join('\n');
    bodies.dosage_web = sourceBodies.dosage_web.replace(
      'Dosage Sensitivity Unlikely for Haploinsufficiency',
      'Sufficient Evidence for Haploinsufficiency',
    );
    const beta = z.string().parse(sourceBodies.dosage_gene_grch38.split('\n').at(-1));
    bodies.dosage_gene_grch38 = sourceBodies.dosage_gene_grch38.replace(
      beta,
      beta.replace('tbd\t\t', 'tbd\t\t2'),
    );
    bodies.dosage_web +=
      '\n"BETA","HGNC:200","","","No Evidence for Haploinsufficiency","Sufficient Evidence for Triplosensitivity","","2025-01-04"';
    await populate();
    const interval = {
      mode: 'interval',
      assembly: 'GRCh38',
      chromosome: 'X',
      start: 100,
      end: 200,
    } as const;
    const first = success(await runToolContract(dosage, { ...interval, limit: 1 }), dosage.output);
    const unmappedCurations = [
      {
        kind: 'gene',
        hgnc_id: 'HGNC:200',
        gene: 'BETA',
        assertions: [
          { source: 'dosage_web', hi_code: '0', ts_code: '3', evaluation_date: '2025-01-04' },
          { source: 'dosage_gene_grch38', hi_code: '2', ts_code: '-1', evaluation_date: null },
        ],
      },
      {
        kind: 'gene',
        hgnc_id: 'HGNC:300',
        gene: 'GAMMA',
        assertions: [
          { source: 'dosage_web', hi_code: '3', ts_code: null, evaluation_date: '2025-01-03' },
        ],
      },
      {
        kind: 'region',
        isca_id: 'ISCA-2',
        region_name: 'Example region',
        assertions: [
          {
            source: 'dosage_region_grch38',
            hi_code: '2',
            ts_code: '-1',
            evaluation_date: '2020-05-06',
          },
        ],
      },
    ];
    expect(first).toMatchObject({
      total: 2,
      items: [
        {
          locations: [{ chromosome: 'chrX' }, { chromosome: 'chrY' }],
          overlap: [{ chromosome: 'chrX', start: 100, end: 200, bases: 101, extent: 'complete' }],
        },
      ],
      unmapped_curations: unmappedCurations,
    });
    const second = success(
      await runToolContract(dosage, { ...interval, cursor: first.next_cursor ?? '', limit: 1 }),
      dosage.output,
    );
    expect(second).toMatchObject({
      items: [
        {
          isca_id: 'ISCA-1',
          overlap: [{ chromosome: 'chrX', start: 200, end: 250, bases: 1, extent: 'partial' }],
        },
      ],
      unmapped_curations: unmappedCurations,
    });
    const filtered = success(
      await runToolContract(dosage, { ...interval, hi_code: '2' }),
      dosage.output,
    );
    expect(filtered).toMatchObject({ total: 0, items: [], unmapped_curations: unmappedCurations });
    expect(filtered.notices.join(' ')).toContain(
      'do not occur in any single matching source assertion',
    );
  });

  it('requires gene-mode cursors to include the region generation', async () => {
    await populate();
    const genes = ['ALPHA', 'BETA', 'GAMMA'];
    const generation = JSON.stringify([
      ['dosage_gene_grch38', 1],
      ['dosage_web', 1],
      ['hgnc', 1],
      ['mondo_titles', 1],
    ]);
    const signature = createHash('sha256')
      .update(
        JSON.stringify([
          'clingen_get_dosage_sensitivity',
          { mode: 'gene', assembly: 'GRCh38', genes },
          generation,
        ]),
      )
      .digest('base64url');
    const cursor = Buffer.from(JSON.stringify([1, signature, ['gene', 'HGNC:100']])).toString(
      'base64url',
    );
    failure(
      await runToolContract(dosage, { mode: 'gene', genes, cursor, limit: 1 }),
      JsonRpcErrorCode.ValidationError,
      'invalid_cursor',
      'without a cursor',
    );
    const result = success(
      await runToolContract(dosage, { mode: 'gene', genes, limit: 1 }),
      dosage.output,
    );
    expect(result).toMatchObject({ total: 3, has_more: true, items: [{ hgnc_id: 'HGNC:100' }] });
    const nextCursor = z.string().parse(result.next_cursor);
    const nextPage = success(
      await runToolContract(dosage, { mode: 'gene', genes, cursor: nextCursor, limit: 1 }),
      dosage.output,
    );
    expect(nextPage).toMatchObject({
      total: 3,
      has_more: true,
      items: [{ hgnc_id: 'HGNC:200' }],
    });
    bodies.dosage_region_grch38 = sourceBodies.dosage_region_grch38.replace(
      'Example region',
      'New region name',
    );
    await refreshMirror();
    failure(
      await runToolContract(dosage, { mode: 'gene', genes, cursor: nextCursor, limit: 1 }),
      JsonRpcErrorCode.ValidationError,
      'invalid_cursor',
      'without a cursor',
    );
    failure(
      await runToolContract(dosage, { mode: 'gene', genes, cursor, limit: 1 }),
      JsonRpcErrorCode.ValidationError,
      'invalid_cursor',
      'without a cursor',
    );
    bodies.dosage_gene_grch38 = sourceBodies.dosage_gene_grch38.replace(
      'chrX:100-200',
      'chrX:100-190',
    );
    await refreshMirror();
    failure(
      await runToolContract(dosage, { mode: 'gene', genes, cursor, limit: 1 }),
      JsonRpcErrorCode.ValidationError,
      'invalid_cursor',
      'without a cursor',
    );
  });

  it('reports partial interval coverage when genes lack coordinates even on a mapped hit', async () => {
    await populate();
    const result = success(
      await runToolContract(dosage, {
        mode: 'interval',
        assembly: 'GRCh38',
        chromosome: 'X',
        start: 100,
        end: 100,
      }),
      dosage.output,
    );
    expect(result).toMatchObject({
      total: 1,
      coverage_complete: false,
      items: [{ gene: 'OLDALPHA' }],
      unmapped_curations: [],
    });
    expect(result.notices.join(' ')).toContain('lack coordinates');
  });

  it('checks region locations independently for each assembly', async () => {
    bodies.dosage_web = sourceBodies.dosage_web.split('\n').slice(0, -1).join('\n');
    bodies.dosage_gene_grch38 = sourceBodies.dosage_gene_grch38.split('\n').slice(0, -1).join('\n');
    bodies.dosage_region_grch38 = sourceBodies.dosage_region_grch38.replace('chrX:200-250', 'tbd');
    await populate();
    for (const assembly of ['GRCh37', 'GRCh38'] as const) {
      const result = success(
        await runToolContract(dosage, {
          mode: 'interval',
          assembly,
          chromosome: 'X',
          start: 400,
          end: 400,
        }),
        dosage.output,
      );
      expect(result.coverage_complete).toBe(assembly === 'GRCh37');
      expect(result).toMatchObject({ unmapped_curations: [] });
      if (assembly === 'GRCh38') expect(result.notices.join(' ')).toContain('lack coordinates');
    }
  });

  it('keeps mapped interval results when the web export is unavailable', async () => {
    delete bodies.dosage_web;
    await refreshMirror();
    const result = success(
      await runToolContract(dosage, {
        mode: 'interval',
        assembly: 'GRCh37',
        chromosome: 'X',
        start: 300,
        end: 300,
      }),
      dosage.output,
    );
    expect(result).toMatchObject({
      total: 1,
      coverage_complete: false,
      items: [{ gene: 'OLDALPHA' }],
      unmapped_curations: [],
    });
    expect(result.notices.join(' ')).toContain('available membership sources');
  });

  it.each([{ hi_code: '5' }, { ts_code: 'Sufficient evidence' }])(
    'rejects unknown dosage codes %o with the supported vocabulary',
    async (score) => {
      await populate();
      const result = await runToolContract(dosage, { mode: 'gene', genes: ['ALPHA'], ...score });
      failure(result, JsonRpcErrorCode.ValidationError, 'invalid_filter', 'clingen_list_reference');
      expect(result.structuredContent).toMatchObject({
        error: { message: expect.stringContaining('0, 1, 2, 3, 30, 40, -1') },
      });
      expect(textContent(result)).toContain('0, 1, 2, 3, 30, 40, -1');
    },
  );

  it('attributes a filtered-out overlap to the score filter', async () => {
    await populate();
    const result = success(
      await runToolContract(dosage, {
        mode: 'interval',
        assembly: 'GRCh38',
        chromosome: 'X',
        start: 200,
        end: 200,
        hi_code: '-1',
      }),
      dosage.output,
    );
    expect(result).toMatchObject({ total: 0, items: [] });
    expect(result.notices.join(' ')).toContain('Curations match the interval selector');
    expect(result.notices.join(' ')).not.toContain('dosage effect remains unknown');
  });

  it.each([
    ['ambiguous NCBI ID', 'ALPHA', '20'],
    ['contradictory NCBI ID', 'ALPHA', '20'],
    ['ambiguous historical symbol', 'SHARED', '99'],
  ])('keeps FTP rows with %s separate from web assertions', async (scenario, symbol, ncbi) => {
    if (scenario === 'ambiguous NCBI ID')
      bodies.hgnc = sourceBodies.hgnc.replace(
        'Approved\tOLDALPHA\tSHARED\t10',
        'Approved\tOLDALPHA\tSHARED\t20',
      );
    if (symbol === 'SHARED')
      bodies.dosage_web = sourceBodies.dosage_web.replace('"ALPHA"', '"SHARED"');
    const ftp = sourceBodies.dosage_gene_grch38.replaceAll('OLDALPHA\t10', `${symbol}\t${ncbi}`);
    bodies.dosage_gene_grch38 = ncbi === '20' ? ftp.replace('BETA\t20', 'BETA\t10') : ftp;
    await populate();
    const interval = success(
      await runToolContract(dosage, {
        mode: 'interval',
        assembly: 'GRCh38',
        chromosome: 'X',
        start: 100,
        end: 100,
      }),
      dosage.output,
    );
    expect(interval.items).toMatchObject([
      {
        gene: symbol,
        hgnc_id: null,
        ncbi_gene_id: ncbi,
        assertions: [{ source: 'dosage_gene_grch38' }],
      },
    ]);
    const web = success(await runToolContract(lookup, { genes: ['ALPHA'] }), lookup.output);
    expect(web.items).toMatchObject([{ dosage: { assertions: [{ source: 'dosage_web' }] } }]);
  });

  it.each([
    ['a different NCBI ID', false, false],
    ['no competing identity', true, false],
    ['two unmatched NCBI IDs', true, true],
  ])(
    'joins an unmapped FTP symbol only with compatible web evidence (%s)',
    async (_scenario, clearNcbi, secondNcbi) => {
      if (clearNcbi)
        bodies.hgnc = sourceBodies.hgnc.replace('SHARED\t10\t610001', 'SHARED\t\t610001');
      bodies.dosage_web = sourceBodies.dosage_web.replace('"ALPHA"', '"MYSTERY"');
      const ftp = sourceBodies.dosage_gene_grch38.replaceAll('OLDALPHA\t10', 'MYSTERY\t99');
      bodies.dosage_gene_grch38 = secondNcbi
        ? ftp.replace('MYSTERY\t99\tXp22\tchrY', 'MYSTERY\t98\tXp22\tchrY')
        : ftp;
      await populate();
      const result = success(
        await runToolContract(dosage, {
          mode: 'interval',
          assembly: 'GRCh38',
          chromosome: 'X',
          start: 100,
          end: 100,
        }),
        dosage.output,
      );
      const merged = clearNcbi && !secondNcbi;
      expect(result.items).toMatchObject([
        {
          gene: 'MYSTERY',
          hgnc_id: merged ? 'HGNC:100' : null,
          ncbi_gene_id: '99',
          assertions: merged
            ? [{ source: 'dosage_web' }, { source: 'dosage_gene_grch38' }]
            : [{ source: 'dosage_gene_grch38' }],
        },
      ]);
    },
  );

  it.each([100, 200])(
    'overlaps the exact inclusive gene boundary %i and returns both PAR loci',
    async (base) => {
      await populate();
      const filters = {
        mode: 'interval',
        assembly: 'GRCh38',
        chromosome: 'cHrX',
        start: base,
        end: base,
      } as const;
      const result = success(
        await runToolContract(dosage, { ...filters, hi_code: '30', ts_code: '40' }),
        dosage.output,
      );
      expect(result).toMatchObject({
        total: 1,
        filters: { chromosome: 'chrX' },
        items: [
          {
            kind: 'gene',
            hgnc_id: 'HGNC:100',
            gene: 'OLDALPHA',
            locations: [
              { chromosome: 'chrX', start: 100, end: 200 },
              { chromosome: 'chrY', start: 100, end: 200 },
            ],
            hi: {
              code: '30',
              canonical_label: 'Associated with an autosomal recessive phenotype',
              pmids: ['PMID:123'],
              disease: 'Alpha disorder',
            },
            ts: { code: '40', canonical_label: 'Dosage sensitivity unlikely' },
            assertions: expect.arrayContaining([
              expect.objectContaining({
                source: 'dosage_gene_grch38',
                hi: expect.objectContaining({ code: '30' }),
                ts: expect.objectContaining({ code: '40' }),
              }),
              expect.objectContaining({
                source: 'dosage_web',
                hi: expect.objectContaining({ code: '3' }),
                ts: expect.objectContaining({ code: '0' }),
              }),
            ]),
          },
        ],
      });
    },
  );

  it('pages across gene and region at the shared boundary and binds the cursor to the assembly', async () => {
    await populate();
    const filters = {
      mode: 'interval',
      assembly: 'GRCh38',
      chromosome: 'X',
      start: 200,
      end: 200,
      limit: 1,
    } as const;
    const first = success(await runToolContract(dosage, filters), dosage.output);
    expect(first).toMatchObject({ total: 2, has_more: true, items: [{ kind: 'gene' }] });
    const second = success(
      await runToolContract(dosage, { ...filters, cursor: first.next_cursor ?? '' }),
      dosage.output,
    );
    expect(second).toMatchObject({
      total: 2,
      has_more: false,
      next_cursor: null,
      items: [
        {
          kind: 'region',
          isca_id: 'ISCA-1',
          hi: { code: null },
          ts: { code: '-1', raw_score: 'Not yet evaluated' },
        },
      ],
    });
    const decoded = Buffer.from(z.string().parse(first.next_cursor), 'base64url').toString('utf8');
    const [version, binding] = z
      .tuple([z.literal(1), z.string(), z.unknown()])
      .parse(JSON.parse(decoded));
    const pastEndCursor = Buffer.from(
      JSON.stringify([version, binding, ['region', 'ISCA-9']]),
    ).toString('base64url');
    const pastEnd = success(
      await runToolContract(dosage, { ...filters, cursor: pastEndCursor }),
      dosage.output,
    );
    expect(pastEnd).toMatchObject({
      total: 2,
      items: [],
      has_more: false,
      next_cursor: null,
      coverage_complete: false,
      unmapped_curations: [],
    });
    expect(pastEnd.notices.join(' ')).toContain('lack coordinates');
    expect(pastEnd.notices.join(' ')).not.toContain('dosage effect remains unknown');
    failure(
      await runToolContract(dosage, {
        ...filters,
        assembly: 'GRCh37',
        cursor: first.next_cursor ?? '',
      }),
      JsonRpcErrorCode.ValidationError,
      'invalid_cursor',
      'without a cursor',
    );
    const remapped = success(
      await runToolContract(dosage, {
        ...filters,
        assembly: 'GRCh37',
        start: 300,
        end: 300,
        limit: 999,
      }),
      dosage.output,
    );
    expect(remapped).toMatchObject({
      limit: 500,
      items: [{ locations: [{ chromosome: 'chrX', start: 300, end: 400 }] }],
    });
  });

  it('normalizes the published score alias in gene and interval mode', async () => {
    await populate();
    const gene = success(
      await runToolContract(dosage, {
        mode: 'gene',
        genes: ['BETA'],
        ts_code: 'Not yet evaluated',
      }),
      dosage.output,
    );
    const interval = success(
      await runToolContract(dosage, {
        mode: 'interval',
        assembly: 'GRCh38',
        chromosome: 'X',
        start: 200,
        end: 200,
        ts_code: ' -1 ',
      }),
      dosage.output,
    );
    expect(gene).toMatchObject({ total: 1, filters: { ts_code: '-1' }, items: [{ gene: 'BETA' }] });
    expect(interval).toMatchObject({
      total: 1,
      filters: { ts_code: '-1' },
      items: [{ isca_id: 'ISCA-1' }],
    });
  });

  it.each([
    {
      column: 'Haploinsufficiency Disease ID',
      evidence: 'haploinsufficiency',
      hi: { code: '30', pmids: ['PMID:123'], mondo_id: null },
      ts: { code: '40', mondo_id: null },
    },
    {
      column: 'Triplosensitivity Disease ID',
      evidence: 'triplosensitivity',
      hi: {
        code: '30',
        pmids: ['PMID:123'],
        mondo_id: 'MONDO:0000001',
        disease: 'Alpha disorder',
      },
      ts: { code: '40', raw_label: 'Dosage sensitivity unlikely', pmids: [], mondo_id: null },
    },
  ])(
    'loads a gene file with a non-MONDO $evidence disease ID and reports the published value',
    async ({ column, evidence, hi, ts }) => {
      bodies.dosage_gene_grch38 = withCell(
        sourceBodies.dosage_gene_grch38,
        'OLDALPHA',
        column,
        'OMIM:1',
      );
      await populate();
      const genes = success(
        await runToolContract(dosage, { mode: 'gene', genes: ['ALPHA', 'BETA'] }),
        dosage.output,
      );
      expect(genes.items).toMatchObject([
        { gene: 'OLDALPHA', hi, ts, locations: [{ chromosome: 'chrX' }, { chromosome: 'chrY' }] },
        { gene: 'BETA', ts: { code: '-1' }, assertions: [{ source: 'dosage_gene_grch38' }] },
      ]);
      expect(genes.items[0]).not.toHaveProperty('anomalies');
      expect(genes.notices).toEqual([
        `dosage_gene_grch38 lists "OMIM:1" as the ${evidence} disease ID for OLDALPHA. It is not a valid MONDO ID, so mondo_id is null for that evidence.`,
      ]);
      expect(genes.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'dosage_gene_grch38', status: 'ready', failure: null }),
        ]),
      );
      const unaffected = success(
        await runToolContract(dosage, { mode: 'gene', genes: ['BETA'] }),
        dosage.output,
      );
      expect(unaffected.notices).toEqual([]);
    },
  );

  it('loads a region file with a non-MONDO disease ID and reports the published value', async () => {
    bodies.dosage_region_grch38 = withCell(
      sourceBodies.dosage_region_grch38,
      'ISCA-1',
      'Haploinsufficiency Disease ID',
      'OMIM:600001',
    );
    await populate();
    const result = success(
      await runToolContract(dosage, {
        mode: 'interval',
        assembly: 'GRCh38',
        chromosome: 'X',
        start: 250,
        end: 250,
      }),
      dosage.output,
    );
    expect(result.items).toMatchObject([
      { isca_id: 'ISCA-1', hi: { mondo_id: null }, ts: { code: '-1' } },
    ]);
    expect(result.notices).toContain(
      'dosage_region_grch38 lists "OMIM:600001" as the haploinsufficiency disease ID for ISCA-1. It is not a valid MONDO ID, so mondo_id is null for that evidence.',
    );
  });

  it.each([
    {
      problem: 'a renamed disease ID column',
      change: (body: string) =>
        body.replace('Haploinsufficiency Disease ID', 'Haploinsufficiency Disease'),
    },
    {
      problem: 'a row with a missing column',
      change: (body: string) => body.replace('\tMONDO:0000001', ''),
    },
    {
      problem: 'a disease ID in a PMID column',
      change: (body: string) =>
        withCell(body, 'OLDALPHA', 'Haploinsufficiency PMID1', 'MONDO:0000001'),
    },
  ])('rejects a gene file with $problem and keeps the prior snapshot', async ({ change }) => {
    await populate();
    bodies.dosage_gene_grch38 = change(
      withCell(sourceBodies.dosage_gene_grch38, 'OLDALPHA', 'Haploinsufficiency Score', '3'),
    );
    const refresh = await refreshMirror();
    expect(refresh.status).toBe('partial');
    expect(refresh.updated).not.toContain('dosage_gene_grch38');
    const prior = success(
      await runToolContract(dosage, { mode: 'gene', genes: ['ALPHA'] }),
      dosage.output,
    );
    expect(prior.items).toMatchObject([
      { gene: 'OLDALPHA', hi: { code: '30', mondo_id: 'MONDO:0000001' } },
    ]);
    expect(prior.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'dosage_gene_grch38',
          status: 'stale',
          failure: 'invalid_snapshot',
        }),
      ]),
    );
  });

  it('preserves web-only evidence and never combines filters across different assertions', async () => {
    await populate();
    const web = success(
      await runToolContract(dosage, { mode: 'gene', genes: ['300'] }),
      dosage.output,
    );
    expect(web).toMatchObject({
      items: [
        {
          gene: 'GAMMA',
          hgnc_id: 'HGNC:300',
          locations: null,
          evaluation_date: '2025-01-03',
          hi: { code: '40', pmids: null, mondo_id: null },
          ts: { code: null },
          assertions: [{ source: 'dosage_web' }],
        },
      ],
    });
    const cross = success(
      await runToolContract(dosage, {
        mode: 'gene',
        genes: ['OLDALPHA'],
        hi_code: '3',
        ts_code: '40',
      }),
      dosage.output,
    );
    expect(cross.items).toEqual([]);
    expect(cross.notices.join(' ')).toContain(
      'do not occur in any single matching source assertion',
    );
    const miss = success(
      await runToolContract(dosage, {
        mode: 'interval',
        assembly: 'GRCh38',
        chromosome: 'Y',
        start: 201,
        end: 201,
      }),
      dosage.output,
    );
    expect(miss).toMatchObject({ total: 0, items: [], coverage_complete: false });
    expect(miss.notices.join(' ')).toContain('dosage effect remains unknown');
  });
});

describe('actionability', () => {
  it('keeps consensus for a different approved gene as supplemental evidence', async () => {
    const contradictory = sourceBodies.consensus_adult.replace('OLDALPHA\t610001', 'DELTA\t610001');
    const supplemental =
      'AC10\tAdult\t2\tGAMMA\t610003\tSupplemental condition\t600003\tMONDO:0000003\tModerate\tGene-Condition\tPublished\tExpert review complete\tPassed';
    bodies.consensus_adult = `${contradictory}\n${supplemental}`;
    await populate();
    const result = success(
      await runToolContract(actionability, { curation_id: 'AC10', context: 'adult' }),
      actionability.output,
    );
    expect(result.items[0]?.subjects).toMatchObject([
      { gene: 'OLDALPHA', hgnc_id: 'HGNC:100', consensus: null, consensus_status: 'unavailable' },
      { gene: 'BETA', consensus_status: 'unavailable' },
      {
        gene: 'DELTA',
        hgnc_id: null,
        consensus: 'Strong',
        consensus_status: 'tsv_only',
        consensus_release: '2',
      },
      { gene: 'GAMMA', hgnc_id: 'HGNC:300', consensus: 'Moderate', consensus_status: 'tsv_only' },
    ]);
    const inventory = success(
      await runToolContract(lookup, { genes: ['ALPHA', 'DELTA', 'GAMMA'] }),
      lookup.output,
    );
    expect(inventory.items).toMatchObject([
      {
        actionability: {
          status: 'curated',
          pairs: [{ consensus: null }, { consensus: null }, { consensus: 'Assertion Pending' }],
        },
      },
      { actionability: { status: 'not_curated', complete: true } },
      { actionability: { status: 'not_curated', complete: true } },
    ]);
  });

  it.each([
    ['2025-01-02', 'matched'],
    ['2025-01-03', 'unavailable'],
    ['', 'unavailable'],
  ])('checks unnumbered consensus against matching metadata (%s)', async (stamp, status) => {
    bodies.actionability_adult = sourceBodies.actionability_adult
      .replace('"docId":"AC10"', '"docId":"AC10","metadata":{"lastUpdated":"2025-01-02"}')
      .replace('"number":"2",', '');
    bodies.consensus_adult = sourceBodies.consensus_adult
      .replace('release\tgeneOrVariant', 'release\tlastUpdated\tgeneOrVariant')
      .replace('Adult\t2\tOLDALPHA', `Adult\t\t${stamp}\tALPHA`)
      .replace('Adult\t1\tBETA', 'Adult\t1\t\tBETA')
      .replace('Adult\t2\tExample', 'Adult\t2\t\tExample');
    await populate();
    const result = success(
      await runToolContract(actionability, { curation_id: 'AC10', context: 'adult' }),
      actionability.output,
    );
    expect(result.items[0]?.subjects).toMatchObject([
      {
        gene: 'OLDALPHA',
        consensus: status === 'matched' ? 'Strong' : null,
        consensus_status: status,
      },
      { gene: 'BETA', consensus_status: 'unavailable' },
    ]);
  });

  it('retains complete pairs and scoring groups, with release- and context-specific consensus', async () => {
    await populate();
    const filter = { curation_id: 'AC10', limit: 1 };
    const first = success(await runToolContract(actionability, filter), actionability.output);
    expect(first).toMatchObject({
      total: 2,
      has_more: true,
      complete: true,
      items: [
        {
          context: 'adult',
          curation_id: 'AC10',
          status: { overall: 'Released' },
          subjects: [
            {
              gene: 'OLDALPHA',
              hgnc_id: 'HGNC:100',
              mondo: 'MONDO:0000001',
              consensus: 'Strong',
              consensus_status: 'matched',
              consensus_release: '2',
              consensus_overall_status: 'Expert review complete',
            },
            {
              gene: 'BETA',
              hgnc_id: 'HGNC:200',
              mondo: 'MONDO:0000002',
              consensus: null,
              consensus_status: 'unavailable',
            },
          ],
          outcomes: [
            {
              label: 'Flat outcome',
              scoring_groups: [
                {
                  label: null,
                  members: null,
                  severity: '3A',
                  interventions: [
                    {
                      label: 'Flat intervention',
                      scoring_groups: [{ label: null, members: null, overall: '10AA' }],
                    },
                  ],
                },
              ],
            },
            {
              label: 'Grouped outcome',
              scoring_groups: [
                {
                  label: 'Shared group',
                  members: [{ gene: 'OLDALPHA' }],
                  interventions: [
                    {
                      label: 'Grouped intervention',
                      scoring_groups: [
                        { label: 'Shared group', members: [{ gene: 'BETA' }], overall: '10AA' },
                        { label: 'Second intervention group', members: null, overall: '4D' },
                      ],
                    },
                  ],
                },
                { label: 'Second outcome group', likelihood: '0A', interventions: [] },
              ],
            },
          ],
        },
      ],
    });
    const second = success(
      await runToolContract(actionability, { ...filter, cursor: first.next_cursor }),
      actionability.output,
    );
    expect(second).toMatchObject({
      total: 2,
      has_more: false,
      next_cursor: null,
      items: [
        {
          context: 'pediatric',
          curation_id: 'AC10',
          subjects: [{ consensus_status: 'matched', consensus: 'Assertion Pending' }],
        },
      ],
    });
    failure(
      await runToolContract(actionability, {
        ...filter,
        context: 'adult',
        cursor: first.next_cursor,
      }),
      JsonRpcErrorCode.ValidationError,
      'invalid_cursor',
      'without the cursor',
    );
  });

  it('matches a condition on the selected gene pair and keeps variant and early rule-out curations', async () => {
    await populate();
    const pair = success(
      await runToolContract(actionability, {
        gene: 'ALPHA',
        condition: 'omim:600001',
        context: 'adult',
        limit: 101,
      }),
      actionability.output,
    );
    expect(pair).toMatchObject({ total: 1, limit: 100, items: [{ curation_id: 'AC10' }] });
    expect(pair.items[0]?.subjects).toHaveLength(2);
    const cross = success(
      await runToolContract(actionability, {
        gene: 'ALPHA',
        condition: 'Beta syndrome',
        context: 'adult',
      }),
      actionability.output,
    );
    expect(cross).toMatchObject({ items: [], total: 0, next_cursor: null });
    expect(cross.notices.join(' ')).toContain('include retracted');
    const variant = success(
      await runToolContract(actionability, { curation_id: 'AC12' }),
      actionability.output,
    );
    expect(variant.items).toMatchObject([
      {
        subjects: [
          {
            kind: 'variant',
            gene: null,
            variant_id: 'example-variant',
            description: 'Source description',
            descriptors: ['Example variant one', 'Example variant two'],
            consensus: 'Variant consensus',
            consensus_status: 'matched',
          },
        ],
      },
    ]);
    const early = success(
      await runToolContract(actionability, { condition: 'early disorder' }),
      actionability.output,
    );
    expect(early.items).toMatchObject([
      {
        curation_id: 'AC13',
        title: 'Early rule out disorder',
        status: { overall: 'Early Rule-out', stg1: 'Insufficient evidence' },
        subjects: [],
        outcomes: [],
      },
    ]);
  });

  it('omits retractions by default and exposes partial results when one context is unavailable', async () => {
    delete bodies.actionability_pediatric;
    await refreshMirror();
    const hidden = success(
      await runToolContract(actionability, { curation_id: 'AC11' }),
      actionability.output,
    );
    expect(hidden).toMatchObject({ total: 0, complete: false, items: [] });
    const shown = success(
      await runToolContract(actionability, { curation_id: 'AC11', include_retracted: true }),
      actionability.output,
    );
    expect(shown).toMatchObject({ total: 1, complete: false, items: [{ retracted: true }] });
    expect(shown.notices.join(' ')).toMatch(/partial.*coverage|coverage.*partial/i);
    expect(shown.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'actionability_pediatric', status: 'unavailable' }),
      ]),
    );
  });
});

describe('cross-track gene inventory', () => {
  it('keeps input order, aliases, ambiguity, negative findings, retractions and variant counts', async () => {
    await populate();
    const result = success(
      await runToolContract(lookup, {
        genes: ['OLDALPHA', 'SHARED', 'UNKNOWN', 'HGNC:100', 'DELTA', 'OLDALPHA'],
      }),
      lookup.output,
    );
    expect(result.items).toMatchObject([
      {
        input: 'OLDALPHA',
        found: true,
        hgnc_id: 'HGNC:100',
        symbol: 'ALPHA',
        validity: {
          status: 'curated',
          assertions: [{ classification: 'Refuted' }, { classification: 'Definitive' }],
        },
        dosage: {
          status: 'curated',
          assertions: expect.arrayContaining([
            expect.objectContaining({
              ts: { code: '40', canonical_label: 'Dosage sensitivity unlikely' },
            }),
          ]),
        },
        actionability: {
          status: 'curated',
          pairs: [
            { context: 'adult', curation_id: 'AC10', consensus: 'Strong', retracted: false },
            { context: 'adult', curation_id: 'AC11', retracted: true },
            { context: 'pediatric', curation_id: 'AC10', consensus: 'Assertion Pending' },
          ],
        },
        variants: {
          status: 'curated',
          counts: {
            total: 2,
            by_classification: [
              { classification: 'Benign', count: 1 },
              { classification: 'Pathogenic', count: 1 },
            ],
            by_vcep: [{ vcep: 'Example VCEP', count: 2 }],
          },
        },
      },
      {
        input: 'SHARED',
        found: false,
        reason: 'ambiguous_symbol',
        candidates: ['HGNC:100', 'HGNC:200'],
        hint: expect.stringContaining('HGNC ID'),
      },
      { input: 'UNKNOWN', found: false, reason: 'unknown_gene', candidates: [] },
      { input: 'HGNC:100', hgnc_id: 'HGNC:100' },
      {
        input: 'DELTA',
        found: true,
        validity: { status: 'not_curated' },
        dosage: { status: 'not_curated' },
        actionability: { status: 'not_curated' },
        variants: { status: 'not_curated', counts: { total: 0 } },
      },
      { input: 'OLDALPHA', hgnc_id: 'HGNC:100' },
    ]);
    expect(result.items[5]).toEqual(result.items[0]);
  });

  it('dates validity assertions and actionability pairs as their full rows do', async () => {
    bodies.actionability_pediatric = sourceBodies.actionability_pediatric.replace(
      '"release":{"number":"2","date":"2025-01-01"}',
      '"release":{"date":"Tue, 23 Sep 2025 00:00:00 -0000"}',
    );
    await populate();
    const inventory = success(
      await runToolContract(lookup, { genes: ['ALPHA', 'BETA'] }),
      lookup.output,
    );
    expect(inventory.items).toMatchObject([
      {
        validity: {
          assertions: [
            { classification: 'Refuted', classification_date: '2025-01-02' },
            { classification: 'Definitive', classification_date: '2025-01-01' },
          ],
        },
        actionability: {
          pairs: [
            { curation_id: 'AC10', release: '2', release_date: '2025-01-01' },
            { curation_id: 'AC11', release: '2', release_date: '2025-01-01' },
            {
              context: 'pediatric',
              curation_id: 'AC10',
              release: null,
              release_date: 'Tue, 23 Sep 2025 00:00:00 -0000',
            },
          ],
        },
      },
      { validity: { assertions: [{ classification: 'Limited', classification_date: null }] } },
    ]);
    const rows = success(
      await runToolContract(actionability, { gene: 'ALPHA' }),
      actionability.output,
    );
    expect(rows.items).toContainEqual(
      expect.objectContaining({
        context: 'pediatric',
        release: null,
        release_date: 'Tue, 23 Sep 2025 00:00:00 -0000',
      }),
    );
  });

  it('defers the untouched tail of the 50-item batch', async () => {
    await populate();
    const result = success(
      await runToolContract(lookup, {
        genes: [...Array.from({ length: 50 }, () => 'DELTA'), 'ALPHA', '300'],
      }),
      lookup.output,
    );
    expect(result.items).toHaveLength(50);
    expect(result.items.every((item) => item.input === 'DELTA')).toBe(true);
    expect(result.deferred).toEqual(['ALPHA', '300']);
  });

  it('marks missing-track misses unavailable and keeps positive findings with incomplete coverage', async () => {
    delete bodies.dosage_web;
    delete bodies.actionability_pediatric;
    delete bodies.classifications;
    await refreshMirror();
    const result = success(
      await runToolContract(lookup, { genes: ['ALPHA', 'DELTA'] }),
      lookup.output,
    );
    expect(result.items).toMatchObject([
      {
        found: true,
        dosage: { status: 'curated', complete: false },
        actionability: { status: 'curated', complete: false },
        variants: { status: 'unavailable', complete: false, counts: null },
      },
      {
        found: true,
        validity: { status: 'not_curated', complete: true },
        dosage: { status: 'unavailable', complete: false },
        actionability: { status: 'unavailable', complete: false },
        variants: { status: 'unavailable', complete: false, counts: null },
      },
    ]);
  });

  it('keeps membership complete when only Actionability consensus enrichment is missing', async () => {
    delete bodies.consensus_pediatric;
    await refreshMirror();
    const result = success(
      await runToolContract(lookup, { genes: ['ALPHA', 'DELTA'] }),
      lookup.output,
    );
    expect(result.items).toMatchObject([
      {
        found: true,
        actionability: {
          status: 'curated',
          complete: true,
          pairs: expect.arrayContaining([
            expect.objectContaining({ context: 'pediatric', curation_id: 'AC10', consensus: null }),
          ]),
        },
      },
      { found: true, actionability: { status: 'not_curated', complete: true } },
    ]);
  });
});

describe('curation tool recovery', () => {
  it('identifies the failing dosage coordinate or mode selector', async () => {
    await populate();
    const interval = {
      mode: 'interval',
      assembly: 'GRCh38',
      chromosome: 'X',
      start: 1,
      end: 2,
    } as const;
    const cases = [
      [{ ...interval, assembly: undefined }, /assembly.*GRCh37.*GRCh38/i],
      [{ ...interval, chromosome: undefined }, /requires.*chromosome.*1.22.*X.*Y.*M.*MT/i],
      [{ ...interval, chromosome: '23' }, /23.*1.22.*X.*Y.*M.*MT/i],
      [{ ...interval, start: undefined }, /requires.*start/i],
      [{ ...interval, end: undefined }, /requires.*end/i],
      [{ ...interval, start: 3 }, /start must not exceed end/i],
      [{ ...interval, genes: ['ALPHA'] }, /genes.*gene mode/i],
      [{ mode: 'gene' }, /gene mode requires genes/i],
      [{ mode: 'gene', genes: ['ALPHA'], end: 2 }, /end.*interval mode/i],
    ] satisfies [z.input<typeof dosage.input>, RegExp][];
    for (const [input, message] of cases) {
      const result = await runToolContract(dosage, input);
      failure(result, JsonRpcErrorCode.ValidationError, 'invalid_filter', 'clingen_list_reference');
      expect(result.structuredContent).toMatchObject({
        error: { message: expect.stringMatching(message) },
      });
      expect(textContent(result)).toMatch(message);
    }
  });

  it('rejects unrecognized selectors before executing Actionability and inventory reads', async () => {
    await populate();
    const searchInput = { gene: 'ALPHA', extra: 'unexpected' };
    const inventoryInput = { genes: ['ALPHA'], extra: 'unexpected' };
    const search = await runToolContract(actionability, searchInput);
    const inventory = await runToolContract(lookup, inventoryInput);
    for (const result of [search, inventory]) {
      expect(result).toMatchObject({
        isError: true,
        structuredContent: { error: { code: JsonRpcErrorCode.InvalidParams } },
      });
      expect(textContent(result)).toContain('extra');
    }
  });

  it('exposes the declared selector and cursor recovery hints', async () => {
    await populate();
    failure(
      await runToolContract(validity, { disease: 'MONDO:1' }),
      JsonRpcErrorCode.ValidationError,
      'invalid_filter',
      'clingen_list_reference',
    );
    failure(
      await runToolContract(dosage, {
        mode: 'interval',
        assembly: 'GRCh38',
        chromosome: 'X',
        start: 2,
        end: 1,
      }),
      JsonRpcErrorCode.ValidationError,
      'invalid_filter',
      'clingen_list_reference',
    );
    failure(
      await runToolContract(actionability, { curation_id: 'wrong' }),
      JsonRpcErrorCode.ValidationError,
      'invalid_filter',
      'AC curation identifier',
    );
    failure(
      await runToolContract(validity, { genes: ['ALPHA'], cursor: 'broken' }),
      JsonRpcErrorCode.ValidationError,
      'invalid_cursor',
      'without a cursor',
    );
    const invalid = await runToolContract(lookup, { genes: [] });
    expect(invalid).toMatchObject({
      isError: true,
      structuredContent: { error: { code: JsonRpcErrorCode.InvalidParams } },
    });
    expect(textContent(invalid)).toContain('genes');
  });

  it('distinguishes a cold mirror from an available zero-count search', async () => {
    failure(
      await runToolContract(validity, { genes: ['ALPHA'] }),
      JsonRpcErrorCode.ServiceUnavailable,
      'mirror_unavailable',
      'clingen_list_reference',
    );
    failure(
      await runToolContract(dosage, { mode: 'gene', genes: ['ALPHA'] }),
      JsonRpcErrorCode.ServiceUnavailable,
      'mirror_unavailable',
      'clingen_list_reference',
    );
    failure(
      await runToolContract(actionability, { gene: 'ALPHA' }),
      JsonRpcErrorCode.ServiceUnavailable,
      'mirror_unavailable',
      'clingen_list_reference',
    );
    failure(
      await runToolContract(lookup, { genes: ['ALPHA'] }),
      JsonRpcErrorCode.ServiceUnavailable,
      'mirror_unavailable',
      'clingen_list_reference',
    );
  });

  it('returns database recovery when SQLite cannot open its configured database', async () => {
    mkdirSync(join(directory, 'mirror.sqlite'));
    failure(
      await runToolContract(validity, { genes: ['ALPHA'] }),
      JsonRpcErrorCode.DatabaseError,
      'mirror_database',
      'mirror verification command',
    );
    failure(
      await runToolContract(dosage, { mode: 'gene', genes: ['ALPHA'] }),
      JsonRpcErrorCode.DatabaseError,
      'mirror_database',
      'mirror verification command',
    );
  });
});
