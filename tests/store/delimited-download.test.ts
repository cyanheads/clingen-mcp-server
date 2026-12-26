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

  it('preserves BOM, byte-split Unicode, CRLF, quoted delimiters and empty fields on quoted TSV feeds', async () => {
    const body =
      '\uFEFFhgnc_id\tsymbol\tprev_symbol\r\nHGNC:1\t"A\té and ""quoted""\r\nsymbol"\t"OLD1|OLD2"\r\nHGNC:2\tBETA\t';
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
    const result = await downloadSource('hgnc', fetchSource, empty, new AbortController().signal);
    expect(result).toMatchObject({
      kind: 'changed',
      count: 2,
      body: body.slice(1),
      publisherDate: null,
      hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    if (result.kind !== 'changed') throw new Error('Expected the complete TSV to be accepted');
    expect([...parseDelimited(result.body, '\t')]).toEqual([
      ['hgnc_id', 'symbol', 'prev_symbol'],
      ['HGNC:1', 'A\té and "quoted"\r\nsymbol', 'OLD1|OLD2'],
      ['HGNC:2', 'BETA', ''],
    ]);
  });

  it('preserves literal quotation marks verbatim on unquoted TSV feeds', async () => {
    const raw =
      '\uFEFFa\t"leading" word\t"unmatched\t"whole cell"\t"doubled ""quotes"""\r\nb\tplain\t\t\t';
    expect([...parseDelimited(raw, '\t', { quoted: false })]).toEqual([
      ['a', '"leading" word', '"unmatched', '"whole cell"', '"doubled ""quotes"""'],
      ['b', 'plain', '', '', ''],
    ]);

    const body = [
      'Variation\tSummary of interpretation',
      'Var1\t"Likely" pathogenic by the panel\'s criteria.',
      'Var2\t"Unmatched opening quote',
      'Var3\t"Whole cell wrapped in quotes."',
      'Var4\t"Panel note: ""Likely pathogenic""."',
    ].join('\n');
    const fetchSource = vi.fn<typeof fetch>(async () => new Response(body));
    const result = await downloadSource(
      'classifications',
      fetchSource,
      empty,
      new AbortController().signal,
    );
    expect(result).toMatchObject({ kind: 'changed', count: 4 });
    if (result.kind !== 'changed') throw new Error('Expected unquoted classifications TSV to pass');
    expect([...parseDelimited(result.body, '\t', { quoted: false })].slice(1)).toEqual([
      ['Var1', '"Likely" pathogenic by the panel\'s criteria.'],
      ['Var2', '"Unmatched opening quote'],
      ['Var3', '"Whole cell wrapped in quotes."'],
      ['Var4', '"Panel note: ""Likely pathogenic""."'],
    ]);

    const mondoFetch = vi.fn<typeof fetch>(
      async () => new Response('MONDO:0000001\t"Quoted" syndrome\n'),
    );
    expect(
      await downloadSource('mondo_titles', mondoFetch, empty, new AbortController().signal),
    ).toMatchObject({ kind: 'changed', count: 1 });
  });

  it.each([
    [
      'incomplete HTTP response',
      'mondo_titles' as const,
      'MONDO:0000001\tJoined title',
      { 'content-length': '100' },
      empty,
      'download_failed',
    ],
    [
      'unterminated quote on a quoted TSV',
      'hgnc' as const,
      'hgnc_id\tsymbol\nHGNC:1\t"Joined symbol',
      undefined,
      empty,
      'invalid_snapshot',
    ],
    [
      'unexpected text after a quote on a quoted TSV',
      'hgnc' as const,
      'hgnc_id\tsymbol\nHGNC:1\t"Joined symbol"tail',
      undefined,
      empty,
      'invalid_snapshot',
    ],
    [
      'wrong column count',
      'mondo_titles' as const,
      'MONDO:0000001\tFirst\tExtra',
      undefined,
      empty,
      'invalid_snapshot',
    ],
    ['empty source', 'mondo_titles' as const, '', undefined, empty, 'invalid_snapshot'],
    [
      'a large drop on a record boundary',
      'mondo_titles' as const,
      'MONDO:0000001\tFirst\n',
      undefined,
      { ...empty, count: 4 },
      'invalid_snapshot',
    ],
  ] as const)('rejects %s', async (_name, source, body, headers, previous, reason) => {
    const fetchSource = vi.fn<typeof fetch>(
      async () => new Response(body, headers ? { headers } : undefined),
    );
    await expect(
      downloadSource(source, fetchSource, previous, new AbortController().signal),
    ).resolves.toEqual({
      kind: 'failed',
      reason,
    });
  });
});
