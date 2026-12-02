/** @fileoverview Assembly-specific ClinGen dosage sensitivity materialization and inventory. */

import { z } from '@cyanheads/mcp-ts-core';
import type { Cohort, SqlDb } from '../../store/contracts.js';
import { type DosageInput, ftpDosage, mondoTitles, webDosage } from './dosage-input.js';
import {
  type DosageAssembly,
  type DosageRecord,
  dosageAssemblies,
  dosageRow,
} from './dosage-record.js';

/** Dependencies for one assembly view, with web and MONDO shared across assemblies. */
export function dosageSources(assembly: DosageAssembly) {
  return assembly === 'GRCh37'
    ? (['dosage_gene_grch37', 'dosage_region_grch37', 'dosage_web', 'mondo_titles'] as const)
    : (['dosage_gene_grch38', 'dosage_region_grch38', 'dosage_web', 'mondo_titles'] as const);
}

const schema = `
  CREATE TABLE IF NOT EXISTS dosage_entity (
    assembly TEXT NOT NULL, kind TEXT NOT NULL, entity_id TEXT NOT NULL,
    hgnc_id TEXT, record_json TEXT NOT NULL, PRIMARY KEY (assembly, kind, entity_id)
  );
  CREATE INDEX IF NOT EXISTS dosage_hgnc ON dosage_entity(assembly, hgnc_id);
  CREATE TABLE IF NOT EXISTS dosage_symbol (
    assembly TEXT NOT NULL, entity_id TEXT NOT NULL, symbol TEXT NOT NULL,
    PRIMARY KEY (assembly, entity_id, symbol)
  );
  CREATE INDEX IF NOT EXISTS dosage_symbol_lookup ON dosage_symbol(assembly, symbol, entity_id);
  CREATE TABLE IF NOT EXISTS dosage_location (
    assembly TEXT NOT NULL, kind TEXT NOT NULL, entity_id TEXT NOT NULL,
    chromosome TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
    PRIMARY KEY (assembly, kind, entity_id, chromosome, start, end)
  );
  CREATE INDEX IF NOT EXISTS dosage_overlap ON dosage_location(assembly, chromosome, start, end);
  CREATE TABLE IF NOT EXISTS dosage_assertion (
    assembly TEXT NOT NULL, kind TEXT NOT NULL, entity_id TEXT NOT NULL,
    hi_code TEXT, ts_code TEXT
  );
  CREATE INDEX IF NOT EXISTS dosage_assertion_parent ON dosage_assertion(assembly, kind, entity_id, hi_code, ts_code);
`;

function groupRows(rows: Iterable<DosageInput>, groups: Map<string, DosageInput[]>) {
  for (const row of rows) {
    const members = groups.get(row.key);
    if (!members) {
      groups.set(row.key, [row]);
      continue;
    }
    if (
      members.some(
        (other) =>
          other.assertion.source === row.assertion.source &&
          (row.kind === 'region' ||
            other.ncbi_gene_id !== row.ncbi_gene_id ||
            !row.location ||
            !other.location ||
            JSON.stringify(row.location) === JSON.stringify(other.location)),
      )
    ) {
      throw new Error('Duplicate ClinGen dosage entity or genomic location');
    }
    members.push(row);
  }
}

function joinWebGenes(
  db: SqlDb,
  web: Iterable<DosageInput>,
  ftp: DosageInput[],
  groups: Map<string, DosageInput[]>,
) {
  groupRows(web, groups);
  const sourcesBySymbol = new Map<string, string | null>();
  for (const [id, rows] of groups) {
    const symbol = rows[0]?.gene?.trim().toLowerCase();
    if (symbol) sourcesBySymbol.set(symbol, sourcesBySymbol.has(symbol) ? null : id);
  }
  const numbered = new Set(
    db
      .prepare("SELECT DISTINCT id FROM hgnc_keys WHERE namespace = 'entrez'")
      .all()
      .map((row) => row.id),
  );
  const identities = new Map<string, string | null>();
  const fallbackIds = ftp.map((row) => {
    const webId =
      row.allowWebJoin && row.gene ? sourcesBySymbol.get(row.gene.trim().toLowerCase()) : null;
    const fallback = webId && !numbered.has(webId) ? webId : null;
    const target = row.hgnc_id ?? fallback;
    if (target) {
      const prior = identities.get(target);
      identities.set(target, prior === undefined || prior === row.key ? row.key : null);
    }
    return fallback;
  });
  groupRows(
    ftp.map((row, i) => {
      const id = fallbackIds[i];
      return id && identities.get(id) === row.key ? { ...row, key: id, hgnc_id: id } : row;
    }),
    groups,
  );
}

function materialize(db: SqlDb, assembly: DosageAssembly, groups: Map<string, DosageInput[]>) {
  const insertEntity = db.prepare('INSERT INTO dosage_entity VALUES (?, ?, ?, ?, ?)');
  const insertSymbol = db.prepare('INSERT INTO dosage_symbol VALUES (?, ?, ?)');
  const insertLocation = db.prepare('INSERT INTO dosage_location VALUES (?, ?, ?, ?, ?, ?)');
  const insertAssertion = db.prepare('INSERT INTO dosage_assertion VALUES (?, ?, ?, ?, ?)');
  for (const [key, rows] of groups) {
    const primary = rows.find((row) => row.assertion.source !== 'dosage_web') ?? rows[0];
    if (!primary) throw new Error('ClinGen dosage entity has no assertion');
    const {
      key: _key,
      assertion,
      location: _location,
      allowWebJoin: _allowWebJoin,
      ...entity
    } = primary;
    const web = rows.find((row) => row.assertion.source === 'dosage_web');
    const locations = rows
      .flatMap((row) => (row.location ? [row.location] : []))
      .sort(
        (a, b) => a.chromosome.localeCompare(b.chromosome) || a.start - b.start || a.end - b.end,
      );
    const assertions = Array.from(
      new Map(rows.map((row) => [JSON.stringify(row.assertion), row.assertion])).values(),
    );
    const record: DosageRecord = {
      ...entity,
      ...(web?.report_url && { report_url: web.report_url }),
      locations: locations.length ? locations : null,
      hi: assertion.hi,
      ts: assertion.ts,
      evaluation_date: assertion.evaluation_date,
      assertions,
    };
    insertEntity.run(assembly, record.kind, key, record.hgnc_id ?? null, JSON.stringify(record));
    for (const symbol of new Set(
      rows.flatMap((row) => (row.gene ? [row.gene.trim().toLowerCase()] : [])),
    )) {
      insertSymbol.run(assembly, key, symbol);
    }
    for (const location of locations) {
      insertLocation.run(
        assembly,
        record.kind,
        key,
        location.chromosome,
        location.start,
        location.end,
      );
    }
    for (const item of assertions) {
      insertAssertion.run(assembly, record.kind, key, item.hi.code, item.ts.code);
    }
  }
}

/** Publish dosage membership and interval indexes separately for each assembly. */
export const dosageCohorts: Cohort[] = dosageAssemblies.map((assembly) => {
  const sources = dosageSources(assembly);
  return {
    id: `dosage_${assembly.toLowerCase()}`,
    sources,
    required: [],
    schema,
    rebuild(db, inputs) {
      for (const table of [
        'dosage_assertion',
        'dosage_location',
        'dosage_symbol',
        'dosage_entity',
      ]) {
        db.prepare(`DELETE FROM ${table} WHERE assembly = ?`).run(assembly);
      }
      const [geneSource, regionSource] = sources;
      const web = inputs.get('dosage_web');
      const genes = inputs.get(geneSource);
      const regions = inputs.get(regionSource);
      const mondo = mondoTitles(inputs.get('mondo_titles'));
      const groups = new Map<string, DosageInput[]>();
      if (web) {
        joinWebGenes(
          db,
          webDosage(web),
          genes ? [...ftpDosage(db, genes, geneSource, mondo)] : [],
          groups,
        );
      } else if (genes) {
        groupRows(ftpDosage(db, genes, geneSource, mondo), groups);
      }
      if (regions) groupRows(ftpDosage(db, regions, regionSource, mondo), groups);
      materialize(db, assembly, groups);
    },
  };
});

/** Parse a row from the materialized dosage model at the SQLite boundary. */
export function readDosageRecord(row: Record<string, unknown>): DosageRecord {
  return dosageRow.parse(JSON.parse(z.string().parse(row.record_json)));
}

type Entry = {
  source: DosageRecord['assertions'][number]['source'];
  hi: Pick<DosageRecord['hi'], 'code' | 'canonical_label'>;
  ts: Pick<DosageRecord['ts'], 'code' | 'canonical_label'>;
  evaluation_date: string | null;
};

/** Read selected assembly and web findings for canonical HGNC genes in one batch. */
export function geneDosage(
  db: SqlDb,
  ids: readonly string[],
  assembly: DosageAssembly = 'GRCh38',
): Map<string, Entry[]> {
  const result = new Map<string, Entry[]>();
  if (!ids.length) return result;
  const bindings = ids.map(() => '?').join(',');
  for (const row of db
    .prepare(`SELECT record_json FROM dosage_entity WHERE assembly = ?
    AND hgnc_id IN (${bindings}) ORDER BY entity_id`)
    .all(assembly, ...ids)) {
    const item = readDosageRecord(row);
    if (!item.hgnc_id) continue;
    result.set(
      item.hgnc_id,
      item.assertions.map(({ source, hi, ts, evaluation_date }) => ({
        source,
        hi: { code: hi.code, canonical_label: hi.canonical_label },
        ts: { code: ts.code, canonical_label: ts.canonical_label },
        evaluation_date,
      })),
    );
  }
  return result;
}
