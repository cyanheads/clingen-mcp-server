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
const coldSource = { generation: null, last_successful_check: null };
const overdueSource = { generation: 1, last_successful_check: '2026-01-01T23:59:59.999Z' };
const freshSource = { generation: 2, last_successful_check: '2026-01-02T12:00:00Z' };

describe('ClinGen refresh worker', () => {
  let child: Child;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-03T00:00:00Z'));
    child = new Child();
    vi.mocked(spawn)
      .mockReset()
      .mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('bootstraps cold stdio once, isolates child stdout and waits for shutdown', async () => {
    const stop = startRefreshWorker(entry, 'stdio', [coldSource]);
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

  it.each([
    {
      policy: 'a fresh check among overdue and unchecked sources',
      sources: [overdueSource, freshSource, coldSource],
    },
    {
      policy: 'a check exactly 24 hours old',
      sources: [{ generation: 1, last_successful_check: '2026-01-02T00:00:00Z' }],
    },
  ])('skips stdio startup refresh with $policy', async ({ sources }) => {
    const stop = startRefreshWorker(entry, 'stdio', sources);
    await vi.advanceTimersByTimeAsync(dayMs);
    await stop();
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    { policy: 'an overdue successful check', source: overdueSource },
    { policy: 'no successful check', source: { generation: 1, last_successful_check: null } },
    {
      policy: 'a failed recent attempt after an overdue check',
      source: { ...overdueSource, checked_at: '2026-01-02T23:00:00Z', failure: 'download_failed' },
    },
  ])('starts a stdio refresh once with $policy', async ({ source }) => {
    const stop = startRefreshWorker(entry, 'stdio', [source]);
    expect(spawn).toHaveBeenCalledTimes(1);
    child.emit('close', 0, null);
    await vi.advanceTimersByTimeAsync(dayMs);
    await stop();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('bootstraps a cold HTTP mirror and refreshes again on its daily interval', async () => {
    const stop = startRefreshWorker(entry, 'http', [coldSource]);
    expect(spawn).toHaveBeenCalledTimes(1);
    child.emit('close', 0, null);
    await vi.advanceTimersByTimeAsync(dayMs);
    expect(spawn).toHaveBeenCalledTimes(2);
    child.emit('close', 0, null);
    await stop();
  });

  it('skips a daily start while active, schedules after close and clears the timer on teardown', async () => {
    const stop = startRefreshWorker(entry, 'http', [overdueSource]);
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
