/** src/refresh-worker.ts — run bulk refreshes off the request event loop and stop the child on shutdown. */
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

/** Stdio bootstraps a cold mirror. HTTP refreshes once a day while its server is running. */
export function startRefreshWorker(entry: string, transport: 'stdio' | 'http', cold: boolean) {
  let child: ReturnType<typeof spawn> | undefined;
  let finished: Promise<void> | undefined;
  const start = () => {
    if (child) return;
    const active = spawn(process.execPath, [entry, 'mirror:refresh'], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    child = active;
    finished = new Promise<void>((resolve) => {
      active.once('error', () => console.error('Could not start the ClinGen refresh process.'));
      active.once('close', (code, signal) => {
        if (code && !signal)
          console.error(
            'ClinGen refresh did not complete. Inspect the sources topic for affected inputs.',
          );
        child = undefined;
        resolve();
      });
    });
  };
  if (cold) start();
  const daily = transport === 'http' ? setInterval(start, 86_400_000) : undefined;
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
