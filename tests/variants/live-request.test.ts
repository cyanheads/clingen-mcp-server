/** tests/variants/live-request.test.ts — admission, retries and cancellation on the shared live client. */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getJson } from '@/tracks/variants/live-request.js';

const url = new URL('https://example.test/record');
const fetchDoc = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Fixture deadline', 'TimeoutError')), ms);
    return controller.signal;
  });
  vi.stubGlobal('fetch', fetchDoc);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  fetchDoc.mockReset();
});

function delayed(ms: number, status = 200) {
  return async (_: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    if (!signal) throw new Error('Missing read signal');
    signal.throwIfAborted();
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ ms }, { status })), ms);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  };
}

function client() {
  const pacer = createPacer({
    name: 'clingen-test',
    maxConcurrent: 2,
    minStartGapMs: 150,
    maxQueueDepth: 40,
  });
  return (signal = new AbortController().signal) => getJson(url, pacer, 1024, signal);
}

it('retries early responses, but never resends a complete malformed document', async () => {
  const read = client();
  fetchDoc
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response('{"ok":true}', { headers: { 'content-length': '40' } }))
    .mockResolvedValueOnce(new Response('{'));
  const result = read();
  await vi.runAllTimersAsync();
  expect(await result).toEqual({ kind: 'invalid_response' });
  expect(fetchDoc).toHaveBeenCalledTimes(3);
});

it.each([408, 429, 500, 502, 503, 504])(
  'retries an early HTTP %i without renewing the deadline',
  async (status) => {
    const read = client();
    fetchDoc
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const result = read();
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ kind: 'response', status: 200, json: { ok: true } });
    expect(fetchDoc).toHaveBeenCalledTimes(2);
  },
);

it('releases a slot during backoff and propagates cancellation before another attempt', async () => {
  const read = client();
  const caller = new AbortController();
  fetchDoc.mockRejectedValueOnce(new TypeError('network failure')).mockImplementation(delayed(1));
  const pending = Promise.allSettled([read(caller.signal), read(), read()]);
  await vi.advanceTimersByTimeAsync(310);
  caller.abort();
  const [cancelled, ...others] = await pending;
  expect(cancelled).toEqual({ status: 'rejected', reason: caller.signal.reason });
  expect(others).toEqual(
    Array.from({ length: 2 }, () => ({
      status: 'fulfilled',
      value: { kind: 'response', status: 200, json: { ms: 1 } },
    })),
  );
  expect(fetchDoc).toHaveBeenCalledTimes(3);
});

it('times out a hung request once and sheds only calls still waiting at 20 seconds', async () => {
  const read = client();
  fetchDoc.mockImplementation(delayed(30000));
  const pending = Promise.allSettled(Array.from({ length: 6 }, () => read()));
  await vi.runAllTimersAsync();
  const results = await pending;
  expect(fetchDoc).toHaveBeenCalledTimes(4);
  for (const item of results.slice(0, 4))
    expect(item).toMatchObject({ status: 'rejected', reason: { code: JsonRpcErrorCode.Timeout } });
  for (const item of results.slice(4))
    expect(item).toMatchObject({ status: 'rejected', reason: { data: { reason: 'pacer_shed' } } });
});

it('lets a slow response finish once and keeps two slots available across a mixed queue', async () => {
  const read = client();
  fetchDoc
    .mockImplementationOnce(delayed(14900))
    .mockImplementationOnce(delayed(14900))
    .mockImplementationOnce(delayed(6000))
    .mockImplementation(delayed(1));
  const results = Promise.allSettled(Array.from({ length: 10 }, () => read()));
  await vi.advanceTimersByTimeAsync(14000);
  expect(fetchDoc).toHaveBeenCalledTimes(2);
  await vi.runAllTimersAsync();
  expect(await results).toEqual(
    [14900, 14900, 6000, 1, 1, 1, 1, 1, 1, 1].map((ms) => ({
      status: 'fulfilled',
      value: { kind: 'response', status: 200, json: { ms } },
    })),
  );
  expect(fetchDoc).toHaveBeenCalledTimes(10);
});

it('does not renew the budget after an early failure or retry an expired read', async () => {
  const read = client();
  fetchDoc.mockImplementationOnce(delayed(12000, 503)).mockImplementation(delayed(6000));
  const result = expect(read()).rejects.toMatchObject({ code: JsonRpcErrorCode.Timeout });
  await vi.advanceTimersByTimeAsync(15000);
  await result;
  expect(fetchDoc).toHaveBeenCalledTimes(2);
});

it('does not turn caller cancellation during queueing or a transfer into a timeout', async () => {
  const read = client();
  const caller = new AbortController();
  fetchDoc.mockImplementation(delayed(14000));
  const results = Promise.allSettled(Array.from({ length: 4 }, () => read(caller.signal)));
  await vi.advanceTimersByTimeAsync(500);
  caller.abort();
  expect(await results).toEqual(
    Array.from({ length: 4 }, () => ({ status: 'rejected', reason: caller.signal.reason })),
  );
  expect(fetchDoc).toHaveBeenCalledTimes(2);
});
