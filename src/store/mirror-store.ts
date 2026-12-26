/** src/store/mirror-store.ts — transactional mirror lifecycle, lease and read views. */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { databaseError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { Cohort, ReadView, SourceId, SourceStatus, SqlDb } from './contracts.js';
import { type Candidate, downloadSource, sourceUrls } from './download-source.js';
import { hgncSchema, rebuildHgnc } from './rebuild-hgnc.js';
import { resolveGenes } from './resolve-gene.js';
import { type Connection, openSqlite, transaction } from './sqlite.js';

const version = 2;
const leaseMs = 120_000;
const sourceIds = Object.keys(sourceUrls) as SourceId[];
const mirrorSchema = `
  CREATE TABLE mirror_sources(
    id TEXT PRIMARY KEY,
    generation INTEGER,
    sha256 TEXT,
    count INTEGER,
    accessed_at TEXT,
    publisher_date TEXT,
    checked_at TEXT,
    last_successful_check TEXT,
    failure TEXT,
    etag TEXT,
    modified TEXT,
    body TEXT
  ) STRICT;
  CREATE TABLE mirror_cohorts(
    id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL,
    dependencies TEXT NOT NULL
  ) STRICT;
  CREATE TABLE mirror_lease(
    id INTEGER PRIMARY KEY CHECK(id = 1),
    owner TEXT NOT NULL,
    generation INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL
  ) STRICT;
  INSERT INTO mirror_lease VALUES (1, '', 0, 0);
`;

interface StoreOptions {
  directory?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

type StoredSource = Omit<SourceStatus, 'url'> & { etag: string | null; modified: string | null };
type Changed = Extract<Candidate, { kind: 'changed' }>;

let configuration:
  | { cohorts: readonly Cohort[]; path: string; fetch: typeof fetch; now: () => number }
  | undefined;
let connection: Connection | undefined;

function userDataDirectory(): string {
  if (process.env.CLINGEN_MIRROR_DIR) return process.env.CLINGEN_MIRROR_DIR;
  if (process.platform === 'win32') {
    return join(
      process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
      'clingen-mcp-server',
    );
  }
  if (process.env.XDG_DATA_HOME) return join(process.env.XDG_DATA_HOME, 'clingen-mcp-server');
  const base =
    process.platform === 'darwin' ? ['Library', 'Application Support'] : ['.local', 'share'];
  return join(homedir(), ...base, 'clingen-mcp-server');
}

/** Set the database location and cohort definitions before CLI or app startup. */
export function configureStore(cohorts: readonly Cohort[], options: StoreOptions = {}): void {
  const directory = options.directory ?? userDataDirectory();
  if (!isAbsolute(directory)) throw new Error('CLINGEN_MIRROR_DIR must be an absolute path');
  closeStore();
  configuration = {
    cohorts,
    path: join(directory, 'mirror.sqlite'),
    fetch: options.fetch ?? fetch,
    now: options.now ?? Date.now,
  };
}

function configured() {
  if (!configuration) throw new Error('The ClinGen mirror is not configured');
  return configuration;
}

/** Release the local SQLite handle after requests or refreshes have stopped. */
export function closeStore(): void {
  connection?.close();
  connection = undefined;
}

function schemaVersion(db: SqlDb): number {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version);
}

function testFts(db: SqlDb): void {
  db.exec('CREATE VIRTUAL TABLE temp.mirror_fts_probe USING fts5(text)');
  db.exec('DROP TABLE temp.mirror_fts_probe');
}

function sqliteCode(cause: unknown): string {
  return cause instanceof Error && 'code' in cause ? String(cause.code) : '';
}

function mirrorDatabaseError(cause: unknown) {
  return databaseError(
    'The ClinGen mirror could not open or query its database',
    {
      reason: 'mirror_database',
      recovery: {
        hint: 'Check the mirror data directory and run the mirror verification command.',
      },
    },
    { cause },
  );
}

function initializeSchema(writer: SqlDb, cohorts: readonly Cohort[]): void {
  testFts(writer);
  writer.exec(mirrorSchema);
  writer.exec(hgncSchema);
  const addSource = writer.prepare('INSERT INTO mirror_sources(id) VALUES (?)');
  for (const id of sourceIds) addSource.run(id);
  for (const cohort of cohorts) writer.exec(cohort.schema);
  writer.exec(`PRAGMA user_version = ${version}`);
}

function dropUserTables(writer: SqlDb): void {
  // Drop virtual tables first so SQLite removes FTS5 shadow tables before remaining tables.
  for (const filter of ["sql LIKE 'CREATE VIRTUAL TABLE%'", "name NOT LIKE 'sqlite_%'"]) {
    for (const row of writer
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${filter}`)
      .all()) {
      if (typeof row.name === 'string') {
        writer.exec(`DROP TABLE IF EXISTS "${row.name.replaceAll('"', '""')}"`);
      }
    }
  }
}

function open(): Connection {
  if (connection) return connection;
  const { path, cohorts } = configured();
  let db: Connection | undefined;
  try {
    mkdirSync(join(path, '..'), { recursive: true });
    db = openSqlite(path);
    const current = schemaVersion(db);
    if (current > version) {
      throw new Error('Unsupported mirror schema version');
    }
    if (current < version) {
      db.exec('PRAGMA journal_mode = WAL');
      const writer = db;
      writer.exec('PRAGMA foreign_keys = OFF');
      try {
        transaction(writer, 'write', () => {
          const active = schemaVersion(writer);
          if (active === version) return;
          if (active > version) throw new Error('Unsupported mirror schema version');
          if (active > 0) dropUserTables(writer);
          initializeSchema(writer, cohorts);
        });
      } finally {
        writer.exec('PRAGMA foreign_keys = ON');
      }
    }
    connection = db;
    return db;
  } catch (cause) {
    db?.close();
    throw mirrorDatabaseError(cause);
  }
}

function statusRows(db: SqlDb): StoredSource[] {
  return db
    .prepare(`SELECT id, generation, sha256, count, accessed_at, publisher_date, checked_at,
    last_successful_check, failure, etag, modified FROM mirror_sources`)
    .all() as unknown as StoredSource[];
}

function publicStatus(id: SourceId, row?: StoredSource): SourceStatus {
  return {
    id,
    url: sourceUrls[id],
    generation: row?.generation ?? null,
    sha256: row?.sha256 ?? null,
    count: row?.count ?? null,
    accessed_at: row?.accessed_at ?? null,
    publisher_date: row?.publisher_date ?? null,
    checked_at: row?.checked_at ?? null,
    last_successful_check: row?.last_successful_check ?? null,
    failure: row?.failure ?? null,
  };
}

/** Query related tables and source metadata in one consistent read snapshot. */
export function readView<T>(callback: (view: ReadView) => T): T {
  const db = open();
  try {
    return transaction(db, 'read', () => {
      const rows = new Map(statusRows(db).map((row) => [row.id, row]));
      return callback({
        db,
        sources: (ids = sourceIds) => ids.map((id) => publicStatus(id, rows.get(id))),
        generation: (ids) =>
          JSON.stringify(
            [...new Set(ids)].sort().map((id) => [id, rows.get(id)?.generation ?? null]),
          ),
        ready: (ids) => ids.every((id) => rows.get(id)?.generation != null),
        resolveGenes: (inputs) => resolveGenes(db, inputs),
        refreshInProgress() {
          const lease = db.prepare('SELECT expires_ms FROM mirror_lease WHERE id = 1').get();
          if (!lease) throw new Error('The ClinGen mirror lease record is missing');
          return Number(lease.expires_ms) > configured().now();
        },
      });
    });
  } catch (cause) {
    if (/^(SQLITE_|ERR_SQLITE_)/.test(sqliteCode(cause))) throw mirrorDatabaseError(cause);
    throw cause;
  }
}

/** Add a polling interval only while a worker holds the refresh lease in this read snapshot. */
export function mirrorUnavailable(view: ReadView, message: string) {
  if (!view.refreshInProgress())
    return serviceUnavailable(message, { reason: 'mirror_unavailable' });
  return serviceUnavailable(`${message} A mirror refresh is in progress.`, {
    reason: 'mirror_unavailable',
    retryAfter: 5,
    recovery: { hint: 'Retry the request after the indicated delay.' },
  });
}

function acquire(db: SqlDb, owner: string, now: number): number | undefined {
  return transaction(db, 'write', () => {
    const current = db
      .prepare('SELECT generation, expires_ms FROM mirror_lease WHERE id = 1')
      .get();
    if (!current) throw new Error('The ClinGen mirror lease record is missing');
    if (Number(current.expires_ms) > now) return;
    const generation = Number(current.generation) + 1;
    db.prepare(
      'UPDATE mirror_lease SET owner = ?, generation = ?, expires_ms = ? WHERE id = 1',
    ).run(owner, generation, now + leaseMs);
    return generation;
  });
}

function savepoint(
  db: SqlDb,
  name: 'candidate' | 'cohorts' | 'crosswalk',
  block: () => void,
): boolean {
  db.exec(`SAVEPOINT ${name}`);
  try {
    block();
    db.exec(`RELEASE ${name}`);
    return true;
  } catch (cause) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    // Parser and constraint errors reject only the candidate. Storage failures abort the refresh.
    const code = sqliteCode(cause);
    if (code.startsWith('SQLITE_') && !code.startsWith('SQLITE_CONSTRAINT')) throw cause;
    if (
      code === 'ERR_SQLITE_ERROR' &&
      (!('errcode' in (cause as Error)) ||
        (Number((cause as Error & { errcode: number }).errcode) & 0xff) !== 19)
    )
      throw cause;
    return false;
  }
}

function publish(
  db: SqlDb,
  downloads: ReadonlyMap<SourceId, Candidate>,
  generation: number,
  checkedAt: string,
): SourceId[] {
  const definitions = configured().cohorts;
  const pending = new Map<SourceId, Changed>();
  for (const [id, item] of downloads) {
    if (item.kind === 'changed') pending.set(id, item);
  }
  const accepted = new Set<SourceId>();
  const oldGeneration = new Map(statusRows(db).map((row) => [row.id, row.generation]));
  const bodyFor = db.prepare('SELECT body FROM mirror_sources WHERE id = ?');
  const priorCohort = db.prepare('SELECT generation FROM mirror_cohorts WHERE id = ?');
  const setCohort = db.prepare(`INSERT INTO mirror_cohorts VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, dependencies = excluded.dependencies`);
  const needs = (cohort: Cohort) =>
    (cohort.required ?? cohort.sources).filter((id) => id !== 'hgnc');

  const build = (candidates: ReadonlyMap<SourceId, Changed>, crosswalkChanged: boolean) => {
    const rejected = new Set<SourceId>();
    for (const cohort of definitions) {
      const ids = cohort.sources.filter((id) => id !== 'hgnc');
      const changed = ids.flatMap((id) => {
        const item = candidates.get(id);
        return item ? [[id, item] as const] : [];
      });
      if (!changed.length && !crosswalkChanged) continue;
      const retained = new Map<SourceId, string>();
      for (const id of ids) {
        const body = bodyFor.get(id)?.body;
        if (typeof body === 'string') retained.set(id, body);
      }
      const required = needs(cohort);
      if (!required.every((id) => retained.has(id) || candidates.has(id))) continue;
      const apply = (next: readonly (readonly [SourceId, Changed])[]) => {
        const input = new Map(retained);
        for (const [id, item] of next) input.set(id, item.body);
        if (!input.size || !required.every((id) => input.has(id))) return false;
        const revision = [...input.keys()].map((id) => [
          id,
          next.some(([source]) => source === id) ? generation : oldGeneration.get(id),
        ]);
        revision.push(['hgnc', crosswalkChanged ? generation : oldGeneration.get('hgnc')]);
        return savepoint(db, 'candidate', () => {
          cohort.rebuild(db, input);
          setCohort.run(cohort.id, generation, JSON.stringify(revision));
        });
      };
      if (apply(changed)) {
        for (const [id] of changed) accepted.add(id);
        continue;
      }
      // A malformed sibling must not block independently valid inputs from this cohort.
      const good: (readonly [SourceId, Changed])[] = [];
      for (const item of changed) {
        if (apply([...good, item])) {
          good.push(item);
          accepted.add(item[0]);
        } else {
          rejected.add(item[0]);
        }
      }
      if (crosswalkChanged && !good.length && !apply([]) && priorCohort.get(cohort.id)) {
        throw new Error('The candidate crosswalk could not rebuild an active cohort');
      }
    }
    return [...rejected].filter((id) => accepted.has(id));
  };

  const promote = (crosswalkChanged: boolean) => {
    const candidates = new Map(pending);
    for (;;) {
      accepted.clear();
      let conflicting: SourceId[] = [];
      const committed = savepoint(db, 'cohorts', () => {
        conflicting = build(candidates, crosswalkChanged);
        if (conflicting.length)
          throw new Error('A shared source could not rebuild all dependent cohorts');
      });
      if (committed) return;
      if (!conflicting.length)
        throw new Error('The candidate crosswalk could not rebuild an active cohort');
      for (const id of conflicting) candidates.delete(id);
    }
  };

  const hgnc = pending.get('hgnc');
  if (
    hgnc &&
    savepoint(db, 'crosswalk', () => {
      rebuildHgnc(db, hgnc.body);
      promote(true);
    })
  ) {
    accepted.add('hgnc');
  } else {
    promote(false);
  }

  const update = db.prepare(`UPDATE mirror_sources SET
    generation = ?, sha256 = ?, count = ?, accessed_at = ?, publisher_date = ?, checked_at = ?,
    last_successful_check = ?, failure = NULL, etag = ?, modified = ?, body = ? WHERE id = ?`);
  const checked = db.prepare(`UPDATE mirror_sources SET checked_at = ?, last_successful_check = ?,
    failure = NULL, etag = ?, modified = ? WHERE id = ?`);
  const failed = db.prepare('UPDATE mirror_sources SET checked_at = ?, failure = ? WHERE id = ?');
  for (const [id, item] of downloads) {
    if (item.kind === 'changed' && accepted.has(id)) {
      update.run(
        generation,
        item.hash,
        item.count,
        checkedAt,
        item.publisherDate,
        checkedAt,
        checkedAt,
        item.etag,
        item.modified,
        item.body,
        id,
      );
    } else if (item.kind === 'unchanged') {
      checked.run(checkedAt, checkedAt, item.etag, item.modified, id);
    } else {
      failed.run(checkedAt, item.kind === 'failed' ? item.reason : 'invalid_snapshot', id);
    }
  }
  return [...accepted];
}

/** Fetch fixed endpoints, then activate usable cohorts under the current lease fence. */
export async function refreshMirror(callerSignal?: AbortSignal): Promise<{
  status: 'locked' | 'complete' | 'partial';
  updated: SourceId[];
  sources: SourceStatus[];
}> {
  const { now, fetch: fetchSource, cohorts } = configured();
  const db = open();
  const owner = randomUUID();
  const generation = acquire(db, owner, now());
  if (generation === undefined)
    return { status: 'locked', updated: [], sources: readView((view) => view.sources()) };
  const leaseAbort = new AbortController();
  const budgetMs = 10 * 60_000;
  const deadline = AbortSignal.timeout(budgetMs);
  const expiresAt = now() + budgetMs;
  const signal = AbortSignal.any(
    callerSignal ? [callerSignal, leaseAbort.signal, deadline] : [leaseAbort.signal, deadline],
  );
  const renew =
    db.prepare(`UPDATE mirror_lease SET expires_ms = ? WHERE owner = ? AND generation = ?
    AND expires_ms > ? RETURNING generation`);
  const heartbeat = setInterval(() => {
    try {
      const current = now();
      if (!renew.get(current + leaseMs, owner, generation, current)) leaseAbort.abort();
    } catch (cause) {
      leaseAbort.abort(cause);
    }
  }, leaseMs / 4);
  heartbeat.unref();
  try {
    const previous = new Map(statusRows(db).map((row) => [row.id, row]));
    const selected = [
      ...new Set<SourceId>(['hgnc', ...cohorts.flatMap((cohort) => [...cohort.sources])]),
    ];
    const downloads = new Map<SourceId, Candidate>();
    for (let index = 0; index < selected.length; index += 4) {
      const results = await Promise.allSettled(
        selected.slice(index, index + 4).map(async (id) => {
          const row = previous.get(id);
          const item = await downloadSource(
            id,
            fetchSource,
            {
              etag: row?.etag ?? null,
              modified: row?.modified ?? null,
              hash: row?.sha256 ?? null,
              count: row?.count ?? null,
            },
            signal,
          );
          return [id, item] as const;
        }),
      );
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        downloads.set(...result.value);
      }
    }
    const updated = transaction(db, 'write', () => {
      const assertFence = () => {
        signal.throwIfAborted();
        if (now() >= expiresAt) throw new Error('ClinGen mirror refresh exceeded its time budget');
        if (
          !db
            .prepare(
              'SELECT generation FROM mirror_lease WHERE owner = ? AND generation = ? AND expires_ms > ?',
            )
            .get(owner, generation, now())
        )
          throw new Error('ClinGen mirror refresh lost its lease');
      };
      assertFence();
      const accepted = publish(db, downloads, generation, new Date(now()).toISOString());
      assertFence();
      return accepted;
    });
    const sources = readView((view) => view.sources());
    const status = sources.some((source) => source.failure !== null) ? 'partial' : 'complete';
    return { status, updated, sources };
  } finally {
    clearInterval(heartbeat);
    db.prepare('UPDATE mirror_lease SET expires_ms = 0 WHERE owner = ? AND generation = ?').run(
      owner,
      generation,
    );
  }
}

/** Inspect the persisted schema, integrity, and active source counts with a read-only handle. */
export function verifyMirror(): {
  schema_version: number;
  integrity: 'ok' | 'failed' | 'uninitialized';
  sources: SourceStatus[];
} {
  const { path } = configured();
  const empty = () => sourceIds.map((id) => publicStatus(id));
  if (!existsSync(path)) return { schema_version: 0, integrity: 'uninitialized', sources: empty() };
  let db: Connection | undefined;
  let schema = 0;
  try {
    db = openSqlite(path, true);
    const reader = db;
    return transaction(reader, 'read', () => {
      schema = schemaVersion(reader);
      if (schema !== version)
        return {
          schema_version: schema,
          integrity: schema === 0 ? 'uninitialized' : 'failed',
          sources: empty(),
        };
      const checks = reader.prepare('PRAGMA integrity_check').all();
      const intact =
        checks.length === 1 &&
        checks[0]?.integrity_check === 'ok' &&
        reader.prepare('PRAGMA foreign_key_check').all().length === 0;
      const rows = new Map(statusRows(reader).map((row) => [row.id, row]));
      return {
        schema_version: schema,
        integrity: intact ? 'ok' : 'failed',
        sources: sourceIds.map((id) => publicStatus(id, rows.get(id))),
      };
    });
  } catch {
    return { schema_version: schema, integrity: 'failed', sources: empty() };
  } finally {
    db?.close();
  }
}
