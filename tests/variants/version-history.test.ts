/** tests/variants/version-history.test.ts — Evidence Repository version history over a stubbed upstream. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { versionHistories } from '@/tracks/variants/version-history.js';

const id = (index: number) => `12345678-abcd-4000-8000-0000000000${String(index).padStart(2, '0')}`;
const api = 'https://erepo.clinicalgenome.org/evrepo/api/summary';
const page = (uuid: string) =>
  `https://erepo.clinicalgenome.org/evrepo/ui/summary/classification/${uuid}/version`;
const unread = (uuid: string, reason: 'not_listed' | 'unavailable') => ({
  version: null,
  version_classification: null,
  versions: null,
  previous_classification: { status: 'unknown', reason },
  history_url: page(uuid),
});
const record = (uuid: string, versions: string[], classification = 'Likely Pathogenic') => ({
  uuid,
  docVersion: versions[0],
  classification,
  versionsList: versions,
  gene: 'PAH',
});
const list = (...data: unknown[]) => Response.json({ data, status: { code: 200 } });
const earlierDocument = (uuid: string, version: string, label: string) =>
  Response.json({ data: { uuid, metadata: { version }, statementOutcome: { label } } });

const upstream = vi.fn<typeof fetch>();
const requests = () => upstream.mock.calls.map(([input]) => String(input).replace(api, ''));
let clock = Date.now();

beforeEach(() => {
  // Each test starts after the last one's pacing, so the shared pacer is idle.
  clock += 60_000;
  vi.useFakeTimers({ now: clock });
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Fixture deadline', 'TimeoutError')), ms);
    return controller.signal;
  });
  upstream.mockReset();
  vi.stubGlobal('fetch', upstream);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function read(uuids: string[], signal = new AbortController().signal) {
  const pending = versionHistories(uuids, signal);
  pending.catch(() => {});
  await vi.runAllTimersAsync();
  return pending;
}
/** Answers the listing with these records and every version document with a label. */
function serve(records: unknown[], label = 'Uncertain Significance') {
  upstream.mockImplementation(async (input) => {
    const [, uuid, version] =
      /\/classification\/([^/]+)\/doc\/sepio\/version\/(.+)$/.exec(String(input)) ?? [];
    return uuid && version ? earlierDocument(uuid, version, label) : list(...records);
  });
}
const hang: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) throw new Error('Expected a request deadline');
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

it('lists a batch in one request and reads one document per record with an earlier major', async () => {
  serve([
    record(id(3), ['1.1.0', '1.0.0']),
    { ...record(id(1), ['2.0.0', '1.0.0']), uuid: id(1).toUpperCase() },
  ]);
  const result = await read([id(1), id(2), id(3)]);
  expect(Object.fromEntries(result)).toEqual({
    [id(1)]: {
      version: '2.0.0',
      version_classification: 'Likely Pathogenic',
      versions: ['2.0.0', '1.0.0'],
      previous_classification: {
        status: 'found',
        version: '1.0.0',
        classification: 'Uncertain Significance',
      },
      history_url: page(id(1)),
    },
    [id(2)]: unread(id(2), 'not_listed'),
    [id(3)]: {
      version: '1.1.0',
      version_classification: 'Likely Pathogenic',
      versions: ['1.1.0', '1.0.0'],
      previous_classification: { status: 'none' },
      history_url: page(id(3)),
    },
  });
  // Percent-encoded commas make the Repository ignore the filter.
  expect(requests()).toEqual([
    `/classifications?columns=uuid,uuid,uuid&values=${id(1)},${id(2)},${id(3)}&matchTypes=exact,exact,exact&pgSize=3&pg=1&matchMode=or`,
    `/classification/${id(1)}/doc/sepio/version/1.0.0`,
  ]);
});

it.each([
  { versions: ['10.0.0', '9.0.9', '9.0.10', '2.9.9'], earlier: '9.0.10' },
  { versions: ['3.0.0', '1.0.0', '2.0.1', '2.0.0'], earlier: '2.0.1' },
  { versions: ['2.1.0', '2.0.0', '1.2.0', '1.10.0'], earlier: '1.10.0' },
])(
  'reads $earlier as the last version before the major of $versions',
  async ({ versions, earlier }) => {
    serve([record(id(1), versions)], 'Likely Pathogenic');
    expect((await read([id(1)])).get(id(1))?.previous_classification).toEqual({
      status: 'found',
      version: earlier,
      classification: 'Likely Pathogenic',
    });
  },
);

it('keeps listed values and reports an unknown history for a version of another form', async () => {
  serve([record(id(1), ['2.0', '1.0'])]);
  expect((await read([id(1)])).get(id(1))).toEqual({
    version: '2.0',
    version_classification: 'Likely Pathogenic',
    versions: ['2.0', '1.0'],
    previous_classification: { status: 'unknown', reason: 'unavailable' },
    history_url: page(id(1)),
  });
  expect(upstream).toHaveBeenCalledOnce();
});

it('confines an unreadable listed record to its own UUID', async () => {
  serve([{ ...record(id(1), ['2.0.0', '1.0.0']), versionsList: null }, record(id(2), ['1.0.0'])]);
  const result = await read([id(1), id(2)]);
  expect(result.get(id(1))).toEqual(unread(id(1), 'unavailable'));
  expect(result.get(id(2))).toMatchObject({
    version: '1.0.0',
    previous_classification: { status: 'none' },
  });
});

it.each([
  { reply: 'an ordinary page of other records', body: () => list(record(id(9), ['1.0.0'])) },
  {
    reply: 'the requested record beside another',
    body: () => list(record(id(1), ['1.0.0']), record(id(9), ['1.0.0'])),
  },
  { reply: 'a reply without records', body: () => Response.json({ status: { code: 200 } }) },
  { reply: 'a page that is not JSON', body: () => new Response('<html></html>') },
  { reply: 'HTTP 403', body: () => new Response(null, { status: 403 }) },
  { reply: 'HTTP 503 on every attempt', body: () => new Response(null, { status: 503 }) },
])('never reads $reply as an unlisted UUID', async ({ body }) => {
  upstream.mockImplementation(async () => body());
  const result = await read([id(1), id(2)]);
  expect([...result.values()]).toEqual([
    unread(id(1), 'unavailable'),
    unread(id(2), 'unavailable'),
  ]);
});

it('reports every UUID as unlisted when the listing answers 404', async () => {
  upstream.mockImplementation(async () => new Response(null, { status: 404 }));
  expect([...(await read([id(1), id(2)])).values()]).toEqual([
    unread(id(1), 'not_listed'),
    unread(id(2), 'not_listed'),
  ]);
  expect(upstream).toHaveBeenCalledOnce();
});

it.each([
  { reply: 'HTTP 404', body: () => new Response(null, { status: 404 }) },
  { reply: 'another record', body: () => earlierDocument(id(9), '1.0.0', 'Benign') },
  { reply: 'another version', body: () => earlierDocument(id(1), '2.0.0', 'Benign') },
  { reply: 'no classification', body: () => earlierDocument(id(1), '1.0.0', '') },
])('keeps the listed versions when the earlier document is $reply', async ({ body }) => {
  upstream.mockImplementation(async (input) =>
    String(input).includes('/doc/sepio/')
      ? body()
      : list(record(id(1), ['2.0.0', '1.0.0']), record(id(2), ['1.0.0'])),
  );
  const result = await read([id(1), id(2)]);
  expect(result.get(id(1))).toMatchObject({
    version: '2.0.0',
    versions: ['2.0.0', '1.0.0'],
    previous_classification: { status: 'unknown', reason: 'unavailable' },
  });
  expect(result.get(id(2))).toMatchObject({ previous_classification: { status: 'none' } });
});

it('recovers from a rate limit inside the budget', async () => {
  serve([record(id(1), ['2.0.0', '1.0.0'])]);
  upstream.mockImplementationOnce(async () => new Response(null, { status: 429 }));
  expect((await read([id(1)])).get(id(1))).toMatchObject({
    version: '2.0.0',
    previous_classification: { status: 'found' },
  });
});

it.each([
  { stalled: 'listing', version: null },
  { stalled: 'documents', version: '2.0.0' },
])('settles within five seconds when the $stalled hang', async ({ stalled, version }) => {
  const uuids = Array.from({ length: 10 }, (_, index) => id(index));
  upstream.mockImplementation(async (input, init) =>
    stalled === 'listing' || String(input).includes('/doc/sepio/')
      ? hang(input, init)
      : list(...uuids.map((uuid) => record(uuid, ['2.0.0', '1.0.0']))),
  );
  let settled = false;
  const pending = versionHistories(uuids, new AbortController().signal).finally(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(4_999);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toBe(true);
  const results = [...(await pending).values()];
  expect(results).toHaveLength(10);
  for (const result of results)
    expect(result).toMatchObject({
      version,
      previous_classification: { status: 'unknown', reason: 'unavailable' },
    });
});

it.each(['listing', 'documents'])(
  'rejects with the caller reason while the %s hang',
  async (stalled) => {
    const caller = new AbortController();
    const reason = new DOMException('Caller left', 'TimeoutError');
    upstream.mockImplementation(async (input, init) =>
      stalled === 'listing' || String(input).includes('/doc/sepio/')
        ? hang(input, init)
        : list(record(id(1), ['2.0.0', '1.0.0'])),
    );
    const pending = versionHistories([id(1)], caller.signal);
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    const sent = upstream.mock.calls.length;
    caller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await vi.runAllTimersAsync();
    expect(upstream).toHaveBeenCalledTimes(sent);
  },
);

it('sends nothing for an empty batch', async () => {
  expect(await read([])).toEqual(new Map());
  expect(upstream).not.toHaveBeenCalled();
});
