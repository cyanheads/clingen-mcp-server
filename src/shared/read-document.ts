/** src/shared/read-document.ts — read one complete UTF-8 HTTP document within a byte limit. */

/** Distinguishes invalid documents from failures to finish the transfer. */
export class DocumentReadError extends Error {
  readonly reason: 'too_large' | 'invalid_utf8' | 'incomplete';

  constructor(reason: DocumentReadError['reason'], cause?: unknown) {
    super('An upstream document could not be read in full.', { cause });
    this.reason = reason;
  }
}

/** Enforces the limit on decoded transport bytes, even with compression or chunked transfer. */
export async function readDocument(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  onChunk?: (chunk: Uint8Array) => void,
): Promise<string> {
  const declared = response.headers.get('content-length');
  const length =
    declared === null || response.headers.has('content-encoding') ? null : Number(declared);
  const body = response.body;
  if (!body) throw new DocumentReadError('incomplete');
  if (length !== null && length > maxBytes) {
    await body.cancel();
    throw new DocumentReadError('too_large');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  function decode(chunk?: Uint8Array): string {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    } catch (cause) {
      throw new DocumentReadError('invalid_utf8', cause);
    }
  }
  const parts: string[] = [];
  let bytes = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new DocumentReadError('too_large');
    onChunk?.(chunk);
    parts.push(decode(chunk));
  }
  signal.throwIfAborted();
  if (length !== null && bytes !== length) throw new DocumentReadError('incomplete');
  parts.push(decode());
  return parts.join('');
}
