/** tests/store/delimited-download.test.ts — source byte integrity and delimited record boundaries. */

import { describe, expect, it, vi } from 'vitest';
import { parseDelimited } from '../../src/shared/delimited.js';
import { downloadSource } from '../../src/store/download-source.js';

const empty = { etag: null, modified: null, hash: null, count: null };

it('retries a transient bulk failure before marking the source unavailable', async () => {
  vi.useFakeTimers();
  try {
    const fetchSource = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response('MONDO:0000001\tFirst\n'));
    const result = downloadSource('mondo_titles', fetchSource, empty, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toMatchObject({ kind: 'changed', count: 1 });
    expect(fetchSource).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

describe('delimited ClinGen files', () => {
  it('classifies invalid UTF-8 as an invalid snapshot', async () => {
    const fetchSource = vi.fn<typeof fetch>(async () => new Response(Uint8Array.of(0xc3)));
    await expect(
      downloadSource('mondo_titles', fetchSource, empty, new AbortController().signal),
    ).resolves.toEqual({ kind: 'failed', reason: 'invalid_snapshot' });
  });

  it('cancels an oversized declared bulk response without accepting its records', async () => {
    const cancel = vi.fn();
    const fetchSource = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('MONDO:0000001\tFirst\n'));
              controller.close();
            },
            cancel,
          }),
          {
            headers: { 'content-length': String(129 * 1024 * 1024) },
          },
        ),
    );
    expect(
      await downloadSource('mondo_titles', fetchSource, empty, new AbortController().signal),
    ).toEqual({ kind: 'failed', reason: 'invalid_snapshot' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('preserves BOM, byte-split Unicode, CRLF, quoted delimiters and empty fields', async () => {
    const body = '\uFEFFMONDO:0000001\t"A\té and ""quoted""\r\ncondition"\r\nMONDO:0000002\t';
    const bytes = new TextEncoder().encode(body);
    const fetchSource = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
              controller.close();
            },
          }),
          { headers: { 'content-length': String(bytes.length) } },
        ),
    );
    const result = await downloadSource(
      'mondo_titles',
      fetchSource,
      empty,
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      kind: 'changed',
      count: 2,
      body: body.slice(1),
      publisherDate: null,
      hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    if (result.kind !== 'changed') throw new Error('Expected the complete TSV to be accepted');
    expect([...parseDelimited(result.body, '\t')]).toEqual([
      ['MONDO:0000001', 'A\té and "quoted"\r\ncondition'],
      ['MONDO:0000002', ''],
    ]);
  });

  it.each([
    [
      'incomplete HTTP response',
      'MONDO:0000001\tJoined title',
      { 'content-length': '100' },
      empty,
      'download_failed',
    ],
    ['unterminated quote', 'MONDO:0000001\t"Joined title', undefined, empty, 'invalid_snapshot'],
    [
      'unexpected text after a quote',
      'MONDO:0000001\t"Joined title"tail',
      undefined,
      empty,
      'invalid_snapshot',
    ],
    ['wrong column count', 'MONDO:0000001\tFirst\tExtra', undefined, empty, 'invalid_snapshot'],
    ['empty source', '', undefined, empty, 'invalid_snapshot'],
    [
      'a large drop on a record boundary',
      'MONDO:0000001\tFirst\n',
      undefined,
      { ...empty, count: 4 },
      'invalid_snapshot',
    ],
  ] as const)('rejects %s', async (_name, body, headers, previous, reason) => {
    const fetchSource = vi.fn<typeof fetch>(
      async () => new Response(body, headers ? { headers } : undefined),
    );
    await expect(
      downloadSource('mondo_titles', fetchSource, previous, new AbortController().signal),
    ).resolves.toEqual({
      kind: 'failed',
      reason,
    });
  });
});
