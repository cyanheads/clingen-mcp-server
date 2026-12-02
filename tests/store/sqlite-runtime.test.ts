/** tests/store/sqlite-runtime.test.ts — Bun verification after a closed Node WAL database is transferred. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';

it('reads a clean Node WAL database on Bun before any shared-memory sidecar exists', () => {
  const directory = mkdtempSync(join(tmpdir(), 'clingen-bun-verify-'));
  try {
    const path = join(directory, 'mirror.sqlite');
    const writer = new DatabaseSync(path);
    writer.exec(
      'PRAGMA journal_mode=WAL; CREATE TABLE snapshot(version INTEGER); INSERT INTO snapshot VALUES(17)',
    );
    writer.close();
    const probe =
      "import {openSqlite} from './src/store/sqlite.ts'; const db=openSqlite(process.argv[1],true); console.log(db.prepare('SELECT version FROM snapshot').get().version); db.close();";
    expect(
      execFileSync('bun', ['--eval', probe, path], { encoding: 'utf8', timeout: 10000 }).trim(),
    ).toBe('17');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
