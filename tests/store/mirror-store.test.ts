/** tests/store/mirror-store.test.ts — mirror activation and reference reads with real SQLite. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listReference } from '../../src/mcp-server/tools/definitions/list-reference.tool.js';
import type { Cohort } from '../../src/store/contracts.js';
import {
  closeStore,
  configureStore,
  readView,
  refreshMirror,
  verifyMirror,
} from '../../src/store/mirror-store.js';
import { resolveSourceGene } from '../../src/store/resolve-gene.js';
import { openSqlite } from '../../src/store/sqlite.js';
import { validityCohort } from '../../src/tracks/validity/validity.js';
import { variantsCohort } from '../../src/tracks/variants/classifications.js';

const hgncUrl =
  'https://storage.googleapis.com/public-download-files/hgnc/tsv/tsv/hgnc_complete_set.txt';
const validityUrl = 'https://search.clinicalgenome.org/kb/gene-validity/download';
const mondoUrl = 'https://ftp.clinicalgenome.org/mondo_titles.tsv';
const classificationsUrl =
  'https://erepo.clinicalgenome.org/evrepo/api/summary/classifications/download?type=csv';
const hgnc = [
  'hgnc_id\tsymbol\tstatus\tprev_symbol\talias_symbol\tentrez_id\tomim_id',
  'HGNC:1\tALPHA\tApproved\tOLD|BETA\tSHARED\t11\t111111',
  'HGNC:2\tBETA\tApproved\t\tSHARED\t22\t222222',
  'HGNC:3\tRETIRED\tWithdrawn\t\t\t33\t333333',
].join('\n');

const mondo: Cohort = {
  id: 'titles',
  sources: ['mondo_titles'],
  schema: 'CREATE TABLE titles (body TEXT NOT NULL)',
  rebuild(db, inputs) {
    db.exec('DELETE FROM titles');
    db.prepare('INSERT INTO titles VALUES (?)').run(inputs.get('mondo_titles') ?? null);
  },
};

function validity(publisherDate = '2026-01-01', lastAssertion = 'c') {
  const base = 'https://search.clinicalgenome.org/kb/gene-validity/CGGV:assertion_';
  return [
    '"ClinGen Gene Validity Curations"',
    `"FILE CREATED: ${publisherDate}"`,
    '+++',
    'GENE SYMBOL,GENE ID (HGNC),DISEASE LABEL,DISEASE ID (MONDO),MOI,SOP,CLASSIFICATION,ONLINE REPORT,CLASSIFICATION DATE,GCEP',
    '+++',
    `ALPHA,HGNC:1,"Disease, with\nline break",MONDO:0000001,AD,9,Definitive,${base}a,2025-11-01,Panel A`,
    `BETA,HGNC:2,Disease B,MONDO:0000002,AR,9,Limited,${base}b,2025-12-01,Panel B`,
    `BETA,HGNC:2,Disease C,MONDO:0000003,AD,9,Disputed,${base}${lastAssertion},2025-09-01,Panel A`,
  ].join('\n');
}

const first = '2026-01-01T00:00:00.000Z';
const second = '2026-01-02T00:00:00.000Z';
const third = '2026-01-03T00:00:00.000Z';
const modified = 'Thu, 01 Jan 2026 00:00:00 GMT';

const classifications = [
  'Variation\tClinVar Variation Id\tAllele Registry Id\tHGVS Expressions\tHGNC Gene Symbol\tDisease\tMondo Id\tMode of Inheritance\tAssertion\tApplied Evidence Codes (Met)\tApplied Evidence Codes (Not Met)\tSummary of interpretation\tPubMed Articles\tExpert Panel\tGuideline\tApproval Date\tPublished Date\tRetracted\tEvidence Repo Link\tUuid',
  ...['Panel of Á', 'Panel of Á', 'Panel of B'].map((panel, index) => {
    const uuid = `10000000-0000-4000-8000-00000000000${index}`;
    return [
      'Title',
      '',
      '',
      '',
      'ALPHA',
      'Disease',
      'MONDO:0000001',
      '',
      'Benign',
      '',
      '',
      '',
      '',
      panel,
      '',
      '',
      '2025-12-03',
      index === 0 ? 'true' : 'false',
      `https://erepo.clinicalgenome.org/evrepo/ui/classification/${uuid}`,
      uuid,
    ].join('\t');
  }),
].join('\n');

function contentText(result: Awaited<ReturnType<typeof reference>>) {
  return result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

function reference(input: unknown) {
  // Wire values can be invalid before the framework parses them.
  return runToolContract(listReference, input as z.input<typeof listReference.input>);
}

async function referenceData(topic: string) {
  const result = await reference({ topic });
  expect(result.isError).not.toBe(true);
  const output = listReference.output.parse(result.structuredContent);
  expect(JSON.parse(contentText(result))).toEqual(output);
  return output;
}

describe('ClinGen mirror', () => {
  let directory: string;
  let upstream: Map<string, () => Response | Promise<Response>>;
  let fetchSource: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(first));
    directory = mkdtempSync(join(tmpdir(), 'clingen-mirror-test-'));
    upstream = new Map([
      [hgncUrl, () => new Response(hgnc)],
      [validityUrl, () => new Response(validity())],
      [
        mondoUrl,
        () =>
          new Response('MONDO:0000001\tCondition A\n', {
            headers: { etag: '"first"', 'last-modified': modified },
          }),
      ],
    ]);
    fetchSource = vi.fn(async (input) => {
      const reply = upstream.get(String(input));
      if (!reply) throw new Error(`Unexpected mirror URL ${String(input)}`);
      return reply();
    });
    configureStore([validityCohort, mondo], { directory, fetch: fetchSource });
  });

  afterEach(() => {
    closeStore();
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('reports cold sources and reference vocabularies before downloading anything', async () => {
    expect(verifyMirror()).toMatchObject({ schema_version: 0, integrity: 'uninitialized' });
    const { entries, sources, attribution, disclaimer } = await referenceData('sources');
    expect(entries).toEqual([]);
    expect(sources).toHaveLength(13);
    expect(sources.find((source) => source.id === 'validity')).toEqual({
      id: 'validity',
      url: validityUrl,
      generation: null,
      sha256: null,
      count: null,
      accessed_at: null,
      publisher_date: null,
      checked_at: null,
      last_successful_check: null,
      failure: null,
      status: 'unavailable',
    });
    expect(attribution).toContain('Clinical Genome Resource (ClinGen), CC0 1.0');
    expect(disclaimer).toContain('not intended for direct diagnostic use');
    const vocab = await referenceData('validity_classifications');
    expect(vocab.entries.map(({ code }) => code)).toEqual([
      'Definitive',
      'Strong',
      'Moderate',
      'Limited',
      'Disputed',
      'Refuted',
      'No Known Disease Relationship',
    ]);
    const scores = await referenceData('dosage_scores');
    expect(scores.entries).toContainEqual(
      expect.objectContaining({
        code: '40',
        ftp_label: expect.any(String),
        web_hi_label: expect.any(String),
        web_ts_label: expect.any(String),
      }),
    );
    for (const topic of ['gceps', 'vceps']) {
      const result = await reference({ topic });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          error: {
            data: {
              reason: 'mirror_unavailable',
              recovery: { hint: 'Inspect the sources topic and initialize or refresh the mirror.' },
            },
          },
        },
      });
      expect(contentText(result)).toContain(
        'Inspect the sources topic and initialize or refresh the mirror.',
      );
    }
    expect(fetchSource).not.toHaveBeenCalled();
    expect(verifyMirror()).toMatchObject({ schema_version: 3, integrity: 'ok' });
  });

  it.each([{ topic: 'panels' }, { topic: 'sources', unexpected: true }])(
    'rejects invalid reference input %j',
    async (input) => {
      const result = await reference(input);
      expect(result.isError).toBe(true);
      expect(contentText(result)).toMatch(/invalid|unrecognized/i);
      expect(fetchSource).not.toHaveBeenCalled();
    },
  );

  it('reports a live refresh lease on cold reads until its expiry', async () => {
    const expires = Date.parse(first) + 30_000;
    readView(({ db }) =>
      db.prepare('UPDATE mirror_lease SET expires_ms=? WHERE id=1').run(expires),
    );
    expect(await referenceData('sources')).toMatchObject({ refresh_in_progress: true });
    const failure = await reference({ topic: 'gceps' });
    expect(failure).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'mirror_unavailable', retryAfter: 5 } } },
    });
    expect(contentText(failure)).toContain('refresh is in progress');
    expect(contentText(failure)).toContain('retry after 5');
    expect(await referenceData('moi')).not.toHaveProperty('refresh_in_progress');
    vi.setSystemTime(expires);
    expect(await referenceData('sources')).toMatchObject({ refresh_in_progress: false });
    const expired = await reference({ topic: 'gceps' });
    expect(expired.structuredContent).not.toHaveProperty('error.data.retryAfter');
    expect(contentText(expired)).toContain(
      'Inspect the sources topic and initialize or refresh the mirror.',
    );
  });

  it('reports database failure with a recovery hint in both tool response surfaces', async () => {
    writeFileSync(join(directory, 'mirror.sqlite'), 'this is not a database');
    const result = await reference({ topic: 'sources' });
    const hint = 'Check the mirror data directory and run the mirror verification command.';
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'mirror_database', recovery: { hint } } } },
    });
    expect(contentText(result)).toContain(hint);
    expect(contentText(result)).not.toContain(directory);
    expect(verifyMirror()).toMatchObject({ integrity: 'failed' });
  });

  it('counts the exact published VCEP labels, including labels on retracted rows', async () => {
    configureStore([variantsCohort], { directory, fetch: fetchSource });
    upstream.set(classificationsUrl, () => new Response(classifications));
    await refreshMirror();
    const { entries, sources } = await referenceData('vceps');
    expect(entries).toEqual([
      { code: 'Panel of B', label: 'Panel of B', count: 1 },
      { code: 'Panel of Á', label: 'Panel of Á', count: 2 },
    ]);
    expect(sources.find(({ id }) => id === 'classifications')).toMatchObject({
      count: 3,
      status: 'ready',
    });
    expect(sources.find(({ id }) => id === 'validity')).toMatchObject({
      count: null,
      status: 'unavailable',
    });
  });

  it('distinguishes first access, identical CSV payloads and conditional FTP checks', async () => {
    const initial = await refreshMirror();
    expect(initial.status).toBe('complete');
    expect(initial.updated.sort()).toEqual(['hgnc', 'mondo_titles', 'validity']);
    const panels = await referenceData('gceps');
    expect(panels.entries).toEqual([
      { code: 'Panel A', label: 'Panel A', count: 2 },
      { code: 'Panel B', label: 'Panel B', count: 1 },
    ]);
    const initialValidity = panels.sources.find(({ id }) => id === 'validity');
    expect(initialValidity).toEqual({
      id: 'validity',
      url: validityUrl,
      generation: 1,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      count: 3,
      accessed_at: first,
      checked_at: first,
      last_successful_check: first,
      publisher_date: '2026-01-01',
      failure: null,
      status: 'ready',
    });
    expect(panels.sources.find(({ id }) => id === 'mondo_titles')).toMatchObject({
      generation: 1,
      count: 1,
      accessed_at: first,
      checked_at: first,
      publisher_date: null,
      status: 'ready',
    });

    vi.setSystemTime(new Date(second));
    upstream.set(validityUrl, () => new Response(validity('2026-01-02')));
    upstream.set(mondoUrl, () => new Response(null, { status: 304 }));
    fetchSource.mockClear();
    expect(await refreshMirror()).toMatchObject({ status: 'complete', updated: [] });
    const ftpHeaders = new Headers(
      fetchSource.mock.calls.find(([url]) => url === mondoUrl)?.[1]?.headers,
    );
    expect(ftpHeaders.get('if-none-match')).toBe('"first"');
    expect(ftpHeaders.get('if-modified-since')).toBe(modified);
    const { sources } = await referenceData('sources');
    expect(sources.find(({ id }) => id === 'validity')).toEqual({
      ...initialValidity,
      checked_at: second,
      last_successful_check: second,
    });
    expect(sources.find(({ id }) => id === 'mondo_titles')).toEqual({
      ...panels.sources.find(({ id }) => id === 'mondo_titles'),
      checked_at: second,
      last_successful_check: second,
    });

    vi.setSystemTime(new Date('2026-01-04T00:00:00.001Z'));
    expect(
      (await referenceData('sources')).sources.find(({ id }) => id === 'validity')?.status,
    ).toBe('stale');
  });

  it('retains a published snapshot when replacement rolls back and promotes the successful sibling', async () => {
    await refreshMirror();
    vi.setSystemTime(new Date(third));
    upstream.set(validityUrl, () => new Response(validity('2026-01-03', 'b')));
    upstream.set(hgncUrl, () => new Response(null, { status: 503 }));
    upstream.set(mondoUrl, () => new Response('MONDO:0000001\tRevised condition\n'));
    expect(await refreshMirror()).toMatchObject({ status: 'partial', updated: ['mondo_titles'] });

    const { sources, entries } = await referenceData('gceps');
    expect(entries).toEqual([
      { code: 'Panel A', label: 'Panel A', count: 2 },
      { code: 'Panel B', label: 'Panel B', count: 1 },
    ]);
    expect(sources.find(({ id }) => id === 'validity')).toMatchObject({
      generation: 1,
      count: 3,
      accessed_at: first,
      publisher_date: '2026-01-01',
      checked_at: third,
      last_successful_check: first,
      failure: 'invalid_snapshot',
      status: 'stale',
    });
    expect(sources.find(({ id }) => id === 'hgnc')).toMatchObject({
      generation: 1,
      checked_at: third,
      last_successful_check: first,
      failure: 'download_failed',
      status: 'stale',
    });
    expect(sources.find(({ id }) => id === 'mondo_titles')).toMatchObject({
      generation: 2,
      accessed_at: third,
      checked_at: third,
      last_successful_check: third,
      failure: null,
      status: 'ready',
    });
    readView(({ db }) => {
      expect(db.prepare('SELECT body FROM titles').get()?.body).toBe(
        'MONDO:0000001\tRevised condition\n',
      );
      expect(
        db
          .prepare('SELECT disease FROM validity_disease WHERE validity_disease MATCH ?')
          .all('"line"'),
      ).toEqual([{ disease: 'Disease, with\nline break' }]);
    });
  });

  it('preserves HGNC batch positions and distinguishes current, historical and conflicting identifiers', async () => {
    await refreshMirror();
    readView(({ db, resolveGenes }) => {
      const alpha = { id: 'HGNC:1', symbol: 'ALPHA' };
      const beta = { id: 'HGNC:2', symbol: 'BETA' };
      const ambiguous = { candidates: ['HGNC:1', 'HGNC:2'] };
      expect(resolveGenes(['old', 'BETA', 'shared', ' 1 ', 'retired', 'OLD', 'hgnc:2'])).toEqual([
        alpha,
        beta,
        { candidates: [alpha, beta] },
        alpha,
        null,
        alpha,
        beta,
      ]);
      expect(resolveGenes([])).toEqual([]);
      expect(resolveSourceGene(db, { symbol: 'ALPHA', entrezId: '22' })).toEqual(beta);
      expect(resolveSourceGene(db, { symbol: 'ALPHA', omimId: 'OMIM:222222' })).toEqual(beta);
      expect(resolveSourceGene(db, { id: 'HGNC:1', entrezId: '22' })).toEqual(ambiguous);
    });
  });

  it('keeps active reads available while a lease holder downloads and rejects a competing refresh', async () => {
    await refreshMirror();
    const pending = Promise.withResolvers<Response>();
    upstream.set(hgncUrl, () => pending.promise);
    fetchSource.mockClear();
    const active = refreshMirror();
    try {
      expect(await referenceData('sources')).toMatchObject({ refresh_in_progress: true });
      expect((await referenceData('gceps')).entries).toHaveLength(2);
      expect(await refreshMirror()).toMatchObject({ status: 'locked', updated: [] });
      expect(fetchSource.mock.calls.filter(([url]) => url === hgncUrl)).toHaveLength(1);
    } finally {
      pending.resolve(new Response(hgnc));
      await active;
    }
    upstream.set(hgncUrl, () => new Response(hgnc));
    expect(await refreshMirror()).toMatchObject({ status: 'complete', updated: [] });
  });

  it('propagates refresh cancellation and frees the lease without promoting sibling changes', async () => {
    await refreshMirror();
    vi.setSystemTime(new Date(second));
    const controller = new AbortController();
    const reason = new Error('refresh caller cancelled');
    const seen = Promise.withResolvers<void>();
    fetchSource.mockImplementation(async (input, init) => {
      if (String(input) === hgncUrl) {
        seen.resolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      if (String(input) === validityUrl) return new Response(validity('2026-01-03', 'new'));
      return new Response(null, { status: 304 });
    });
    const active = refreshMirror(controller.signal);
    await seen.promise;
    controller.abort(reason);
    await expect(active).rejects.toBe(reason);
    expect(
      (await referenceData('sources')).sources.find(({ id }) => id === 'validity'),
    ).toMatchObject({
      generation: 1,
      checked_at: first,
      last_successful_check: first,
    });
    fetchSource.mockResolvedValue(new Response(null, { status: 503 }));
    expect(await refreshMirror()).toMatchObject({ status: 'partial', updated: [] });
  });

  it('prevents an expired lease from publishing or clearing the current lease', async () => {
    await refreshMirror();
    const pending = Promise.withResolvers<Response>();
    upstream.set(hgncUrl, () => pending.promise);
    upstream.set(validityUrl, () => new Response(validity('2026-01-03', 'revised')));
    const active = refreshMirror();
    const db = openSqlite(join(directory, 'mirror.sqlite'));
    try {
      vi.setSystemTime(new Date(Date.parse(first) + 120_001));
      db.prepare('UPDATE mirror_lease SET owner = ?, generation = ?, expires_ms = ?').run(
        'new-owner',
        3,
        Date.now() + 120_000,
      );
      pending.resolve(new Response(hgnc));
      await expect(active).rejects.toThrow('lost its lease');
      expect(await refreshMirror()).toMatchObject({ status: 'locked', updated: [] });
      expect(
        (await referenceData('sources')).sources.find(({ id }) => id === 'validity'),
      ).toMatchObject({ generation: 1, checked_at: first });
    } finally {
      db.close();
    }
  });

  it.each([1, 2])(
    'resets a v%i mirror to an empty v3 database and rebuilds cleanly',
    async (previousVersion) => {
      const legacy = openSqlite(join(directory, 'mirror.sqlite'));
      try {
        legacy.exec(`
        CREATE TABLE mirror_sources(id TEXT PRIMARY KEY, generation INTEGER) STRICT;
        INSERT INTO mirror_sources VALUES ('validity', 1);
        CREATE TABLE hgnc_genes(id TEXT PRIMARY KEY, symbol TEXT NOT NULL) STRICT;
        INSERT INTO hgnc_genes VALUES ('HGNC:1', 'ALPHA');
        CREATE TABLE hgnc_keys(key TEXT NOT NULL, id TEXT NOT NULL REFERENCES hgnc_genes(id)) STRICT;
        INSERT INTO hgnc_keys VALUES ('alpha', 'HGNC:1');
        CREATE TABLE validity_assertion(assertion_id TEXT NOT NULL UNIQUE, mondo_id TEXT NOT NULL);
        INSERT INTO validity_assertion VALUES ('CGGV:assertion_old', 'MONDO:0000001');
        CREATE VIRTUAL TABLE validity_disease USING fts5(disease);
        INSERT INTO validity_disease(rowid, disease) VALUES (1, 'Legacy disease');
        PRAGMA user_version = ${previousVersion};
      `);
      } finally {
        legacy.close();
      }
      expect(verifyMirror()).toMatchObject({
        schema_version: previousVersion,
        integrity: 'failed',
      });

      const cold = await referenceData('sources');
      expect(cold.sources.every((source) => source.generation === null)).toBe(true);
      expect(verifyMirror()).toMatchObject({ schema_version: 3, integrity: 'ok' });

      const rebuilt = await refreshMirror();
      expect(rebuilt.status).toBe('complete');
      expect(rebuilt.updated.sort()).toEqual(['hgnc', 'mondo_titles', 'validity']);
      expect(verifyMirror()).toMatchObject({ schema_version: 3, integrity: 'ok' });
    },
  );

  it('rejects a mirror database created by a newer schema version', async () => {
    const newer = openSqlite(join(directory, 'mirror.sqlite'));
    try {
      newer.exec('PRAGMA user_version = 99;');
    } finally {
      newer.close();
    }
    expect(verifyMirror()).toMatchObject({ schema_version: 99, integrity: 'failed' });
    const result = await reference({ topic: 'sources' });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'mirror_database' } } },
    });
  });
});
