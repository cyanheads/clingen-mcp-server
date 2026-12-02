/** tests/store/refresh-worker.test.ts — refresh-worker lifecycle across its process boundary. */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startRefreshWorker } from '../../src/refresh-worker.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

class Child extends EventEmitter {
  kill = vi.fn<(signal: NodeJS.Signals) => boolean>(() => true);
}

const entry = '/tmp/clingen-worker-entry.js';
const dayMs = 86_400_000;

describe('ClinGen refresh worker', () => {
  let child: Child;

  beforeEach(() => {
    vi.useFakeTimers();
    child = new Child();
    vi.mocked(spawn)
      .mockReset()
      .mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('bootstraps cold stdio once, isolates child stdout and waits for shutdown', async () => {
    const stop = startRefreshWorker(entry, 'stdio', true);
    expect(spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, [entry, 'mirror:refresh'], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const settled = vi.fn();
    const stopPromise = stop().then(settled);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    child.emit('close', null, 'SIGTERM');
    await stopPromise;
    await vi.advanceTimersByTimeAsync(dayMs);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('never schedules a warm stdio refresh', async () => {
    const stop = startRefreshWorker(entry, 'stdio', false);
    await vi.advanceTimersByTimeAsync(dayMs);
    await stop();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('skips a daily start while active, schedules after close and clears the timer on teardown', async () => {
    const stop = startRefreshWorker(entry, 'http', false);
    expect(spawn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(dayMs * 2);
    expect(spawn).toHaveBeenCalledTimes(1);
    child.emit('close', 0, null);
    await vi.advanceTimersByTimeAsync(dayMs);
    expect(spawn).toHaveBeenCalledTimes(2);
    child.emit('close', 0, null);
    await stop();
    await vi.advanceTimersByTimeAsync(dayMs);
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});
