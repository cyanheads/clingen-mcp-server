/** src/store/sqlite.ts — runtime-selected SQLite handle with portable bindings. */

import { DatabaseSync } from 'node:sqlite';
import type { SqlDb } from './contracts.js';

export interface Connection extends SqlDb {
  close(): void;
}

type RuntimeDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: (string | number | bigint | null)[]): unknown;
    all(...params: (string | number | bigint | null)[]): unknown[];
    get(...params: (string | number | bigint | null)[]): unknown;
  };
  close(): void;
};

const bunSqlite = 'bun:sqlite';
const BunDatabase = process.versions.bun
  ? (
      (await import(bunSqlite)) as {
        Database: new (
          path: string,
          options: { readonly?: boolean; readwrite?: boolean; create?: boolean; strict: boolean },
        ) => RuntimeDatabase;
      }
    ).Database
  : undefined;

function openNative(path: string, readOnly: boolean): RuntimeDatabase {
  if (!BunDatabase) return new DatabaseSync(path, { readOnly });
  const db = new BunDatabase(path, { readonly: readOnly, strict: true });
  if (!readOnly) return db;

  try {
    db.prepare('PRAGMA schema_version').get();
    return db;
  } catch (error) {
    db.close();
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'SQLITE_CANTOPEN')
      throw error;
    // Bun needs write access to create a missing WAL index. openSqlite enforces query_only.
    return new BunDatabase(path, { readwrite: true, create: false, strict: true });
  }
}

/** Open a native SQLite connection with foreign keys and a bounded lock wait. */
export function openSqlite(path: string, readOnly = false): Connection {
  const native = openNative(path, readOnly);
  try {
    if (readOnly) native.exec('PRAGMA query_only=ON');
    native.exec('PRAGMA busy_timeout = 5000');
    native.exec('PRAGMA foreign_keys = ON');
  } catch (cause) {
    native.close();
    throw cause;
  }
  return {
    exec(sql) {
      native.exec(sql);
    },
    prepare(sql) {
      const statement = native.prepare(sql);
      // node:sqlite otherwise binds every Number as REAL, including integral IDs.
      const bind = (params: (string | number | null)[]) =>
        params.map((value) =>
          typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0)
            ? BigInt(value)
            : value,
        );
      return {
        run: (...params) => statement.run(...bind(params)),
        all: (...params) => statement.all(...bind(params)) as Record<string, unknown>[],
        get: (...params) =>
          (statement.get(...bind(params)) ?? undefined) as Record<string, unknown> | undefined,
      };
    },
    close() {
      native.close();
    },
  };
}

/** Run a synchronous block within one read snapshot or reserved writer transaction. */
export function transaction<T>(db: SqlDb, mode: 'read' | 'write', block: () => T): T {
  db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = block();
    db.exec('COMMIT');
    return result;
  } catch (cause) {
    db.exec('ROLLBACK');
    throw cause;
  }
}
