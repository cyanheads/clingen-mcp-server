/** src/tracks/variants/live-request.ts — bounded, paced JSON reads from ClinGen live endpoints. */
import {
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import { type Pacer, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { DocumentReadError, readDocument } from '../../shared/read-document.js';

export type FetchResult =
  | { kind: 'response'; status: 200 | 400; json: unknown }
  | { kind: 'not_found' | 'invalid_response' };

/**
 * Reads one JSON document through a pacer. Rejects with the signal's reason once it aborts, and with
 * the pacer's own shed error only when no attempt was sent.
 */
export function getJson(
  url: URL,
  pacer: Pacer,
  maxBytes: number,
  signal: AbortSignal,
  acceptBadRequest = false,
): Promise<FetchResult> {
  let failure: McpError | undefined;
  const attempt = (attemptSignal: AbortSignal | undefined) =>
    pacer.run(
      async (pacedSignal): Promise<FetchResult> => {
        const deadline = AbortSignal.any([pacedSignal, AbortSignal.timeout(5_000)]);
        try {
          const response = await fetch(url, {
            signal: deadline,
            redirect: 'error',
            headers: { accept: 'application/json' },
          });
          const status = response.status;
          if (!response.ok && !(acceptBadRequest && status === 400)) {
            await response.body?.cancel();
            if (response.status === 404) return { kind: 'not_found' };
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
          const body = await readDocument(response, maxBytes, deadline);
          try {
            const json: unknown = JSON.parse(body);
            return { kind: 'response', status, json };
          } catch (error) {
            if (error instanceof SyntaxError) return { kind: 'invalid_response' };
            throw error;
          }
        } catch (error) {
          pacedSignal.throwIfAborted();
          if (deadline.aborted)
            throw new McpError(JsonRpcErrorCode.Timeout, 'ClinGen live endpoint timed out.');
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
      },
      { signal: attemptSignal ?? signal, maxWaitMs: 10_000 },
    );
  return withRetry(
    async ({ signal: attemptSignal }) => {
      try {
        return await attempt(attemptSignal);
      } catch (error) {
        if (!(error instanceof McpError)) throw error;
        // The pacer can shed a retry of a request that was sent. That attempt's failure is the answer.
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
      signal,
      deadlineMs: 15_000,
      baseDelayMs: 500,
      maxDelayMs: 3_000,
      maxRetries: 2,
      operation: 'clingen_live_read',
    },
  );
}
