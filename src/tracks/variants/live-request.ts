/** src/tracks/variants/live-request.ts — bounded, paced JSON reads from ClinGen live endpoints. */
import {
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createPacer,
  defaultIsTransient,
  type Pacer,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { DocumentReadError, readDocument } from '../../shared/read-document.js';

/** Each live service owns its slots, queue and cooldown. */
export function createLivePacer(name: string): Pacer {
  return createPacer({
    name,
    maxConcurrent: 2,
    minStartGapMs: 150,
    maxQueueDepth: 40,
    cooldown: { baseMs: 500, maxMs: 3_000 },
  });
}

export type FetchResult =
  | { kind: 'response'; status: 200 | 400; json: unknown }
  | { kind: 'not_found' | 'invalid_response' };

async function readJson(
  url: URL,
  maxBytes: number,
  signal: AbortSignal,
  acceptBadRequest: boolean,
): Promise<FetchResult> {
  try {
    const response = await fetch(url, {
      signal,
      redirect: 'error',
      headers: { accept: 'application/json' },
    });
    const status = response.status;
    if (!response.ok && !(acceptBadRequest && status === 400)) {
      await response.body?.cancel();
      if (status === 404) return { kind: 'not_found' };
      const retryAfter = response.headers.get('retry-after');
      if (status === 429)
        throw rateLimited('ClinGen live endpoint throttled the request.', { retryAfter });
      throw serviceUnavailable('ClinGen live endpoint did not return data.', {
        retryAfter,
        retryable: [408, 500, 502, 503, 504].includes(status),
      });
    }
    if (status !== 200 && status !== 400) {
      await response.body?.cancel();
      return { kind: 'invalid_response' };
    }
    const body = await readDocument(response, maxBytes, signal);
    try {
      const json: unknown = JSON.parse(body);
      return { kind: 'response', status, json };
    } catch (error) {
      if (error instanceof SyntaxError) return { kind: 'invalid_response' };
      throw error;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DocumentReadError) {
      if (error.reason !== 'incomplete') return { kind: 'invalid_response' };
      throw serviceUnavailable('ClinGen live endpoint returned an incomplete document.');
    }
    if (error instanceof McpError) throw error;
    if (error instanceof TypeError)
      throw serviceUnavailable(
        'Could not connect to the ClinGen live endpoint.',
        {},
        { cause: error },
      );
    throw error;
  }
}

/**
 * Start the shared read deadline at first admission. Queueing for a retry and sleeping between
 * attempts count against it, but neither holds a slot. A shed before admission is a queue failure.
 */
export async function getJson(
  url: URL,
  pacer: Pacer,
  maxBytes: number,
  signal: AbortSignal,
  acceptBadRequest = false,
): Promise<FetchResult> {
  const budget = new AbortController();
  const combined = AbortSignal.any([signal, budget.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failure: McpError | undefined;
  try {
    return await withRetry(
      async () => {
        try {
          return await pacer.run(
            (pacedSignal) => {
              timer ??= setTimeout(
                () =>
                  budget.abort(
                    new McpError(JsonRpcErrorCode.Timeout, 'ClinGen live endpoint timed out.'),
                  ),
                15_000,
              );
              return readJson(url, maxBytes, pacedSignal, acceptBadRequest);
            },
            { signal: combined, maxWaitMs: 20_000 },
          );
        } catch (error) {
          combined.throwIfAborted();
          if (!(error instanceof McpError)) throw error;
          if (failure && error.data?.reason === 'pacer_shed')
            throw new McpError(
              failure.code,
              failure.message,
              { ...failure.data, retryable: false },
              { cause: failure },
            );
          failure = error;
          throw error;
        }
      },
      {
        signal: combined,
        isTransient: (error) =>
          error instanceof McpError &&
          error.code !== JsonRpcErrorCode.Timeout &&
          defaultIsTransient(error),
        baseDelayMs: 500,
        maxDelayMs: 3_000,
        maxRetries: 2,
        operation: 'clingen_live_read',
      },
    );
  } finally {
    clearTimeout(timer);
  }
}
