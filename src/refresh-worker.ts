/** src/refresh-worker.ts — run bulk refreshes off the request event loop and stop the child on shutdown. */
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import type { SourceStatus } from './store/contracts.js';

const refreshIntervalMs = 24 * 60 * 60 * 1000;

/** Bootstrap empty mirrors, refresh overdue mirrors on stdio startup, and schedule daily HTTP refreshes. */
export function startRefreshWorker(
  entry: string,
  transport: 'stdio' | 'http',
  sources: readonly Pick<SourceStatus, 'generation' | 'last_successful_check'>[],
) {
  let child: ReturnType<typeof spawn> | undefined;
  let finished: Promise<void> | undefined;
  const start = () => {
    if (child) return;
    const active = spawn(process.execPath, [entry, 'mirror:refresh'], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    child = active;
    finished = new Promise<void>((resolve) => {
      active.once('error', (error) =>
        logger.error('Could not start the ClinGen refresh process.', error),
      );
      active.once('close', (code, signal) => {
        if (code && !signal)
          logger.warning(
            'ClinGen refresh did not complete. Inspect the sources topic for affected inputs.',
          );
        child = undefined;
        resolve();
      });
    });
  };
  const cold = sources.every((source) => source.generation === null);
  const refreshBefore = Date.now() - refreshIntervalMs;
  if (
    cold ||
    (transport === 'stdio' &&
      sources.every(
        (source) =>
          source.last_successful_check === null ||
          Date.parse(source.last_successful_check) < refreshBefore,
      ))
  ) {
    start();
  }
  const daily = transport === 'http' ? setInterval(start, refreshIntervalMs) : undefined;
  daily?.unref();
  return async () => {
    clearInterval(daily);
    if (!child || !finished) return;
    child.kill('SIGTERM');
    const active = child;
    const abort = new AbortController();
    try {
      await Promise.race([
        finished,
        delay(5000, undefined, { signal: abort.signal }).then(() => active.kill('SIGKILL')),
      ]);
      await finished;
    } finally {
      abort.abort();
    }
  };
}
