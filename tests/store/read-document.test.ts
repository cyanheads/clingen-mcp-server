/** tests/store/read-document.test.ts — response limits after transport decompression. */
import { expect, it, vi } from 'vitest';
import { readDocument } from '../../src/shared/read-document.js';

it('accepts a complete compressed response at the limit and cancels an over-limit stream', async () => {
  const signal = new AbortController().signal;
  const headers = { 'content-length': '25', 'content-encoding': 'gzip' };
  await expect(readDocument(new Response('aé', { headers }), 3, signal)).resolves.toBe('aé');

  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('aé'));
      controller.enqueue(new TextEncoder().encode('x'));
    },
    cancel,
  });
  await expect(readDocument(new Response(stream, { headers }), 3, signal)).rejects.toMatchObject({
    reason: 'too_large',
  });
  expect(cancel).toHaveBeenCalledOnce();
});
