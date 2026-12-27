/** @fileoverview Assembly-specific ClinGen dosage sensitivity materialization and inventory. */

import { z } from '@cyanheads/mcp-ts-core';
import type { Cohort, SqlDb } from '../../store/contracts.js';
import { type DosageInput, ftpDosage, mondoTitles, webDosage } from './dosage-input.js';
import {
  containingRegion,
  type DosageAssembly,
  type DosageRecord,
  dosageAnomaly,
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
    hgnc_id TEXT, evaluated_ms INTEGER, record_json TEXT NOT NULL, PRIMARY KEY (assembly, kind, entity_id)
  );
  CREATE INDEX IF NOT EXISTS dosage_hgnc ON dosage_entity(assembly, hgnc_id);
  CREATE VIRTUAL TABLE IF NOT EXISTS dosage_region_names USING fts5(assembly UNINDEXED, entity_id UNINDEXED, region_name);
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
  const insertEntity = db.prepare('INSERT INTO dosage_entity VALUES (?, ?, ?, ?, ?, ?)');
  const insertRegion = db.prepare('INSERT INTO dosage_region_names VALUES (?, ?, ?)');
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
      anomalies: _anomalies,
      ...entity
    } = primary;
    const web = rows.find((row) => row.assertion.source === 'dosage_web');
    const locations = rows
      .flatMap((row) => (row !== web && row.location ? [row.location] : []))
      .sort(
        (a, b) => a.chromosome.localeCompare(b.chromosome) || a.start - b.start || a.end - b.end,
      );
    // A single web location cannot replace or extend an FTP pseudoautosomal pair.
    if (!locations.length && web?.location) locations.push(web.location);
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
    const anomalies = rows.flatMap((row) => row.anomalies ?? []);
    insertEntity.run(
      assembly,
      record.kind,
      key,
      record.hgnc_id ?? null,
      record.evaluation_date ? Date.parse(record.evaluation_date) : null,
      JSON.stringify({ ...record, ...(anomalies.length > 0 && { anomalies }) }),
    );
    if (record.region_name) insertRegion.run(assembly, key, record.region_name);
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
        'dosage_region_names',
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
          webDosage(web, assembly),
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

const recordAnomalies = dosageRow
  .pick({ gene: true, isca_id: true })
  .extend({ anomalies: z.array(dosageAnomaly).optional() });

/** Describe each disease ID that a source lists for this record in place of a MONDO ID. */
export function dosageAnomalyNotices(row: Record<string, unknown>): string[] {
  const {
    gene,
    isca_id,
    anomalies = [],
  } = recordAnomalies.parse(JSON.parse(z.string().parse(row.record_json)));
  // Pseudoautosomal genes repeat the same evidence on chrX and chrY.
  return [
    ...new Set(
      anomalies.map(
        ({ source, evidence, disease_id }) =>
          `${source} lists ${JSON.stringify(disease_id)} as the ${evidence.toLowerCase()} disease ID for ${gene ?? isca_id}. It is not a valid MONDO ID, so mondo_id is null for that evidence.`,
      ),
    ),
  ];
}

const containingRegionRow = containingRegion.extend({ gene_id: z.string() });

/** Match any mapped gene location against same-chromosome regions in one query per result batch. */
export function readContainingRegions(
  db: SqlDb,
  assembly: DosageAssembly,
  geneIds: readonly string[],
) {
  const result = new Map<string, z.infer<typeof containingRegion>[]>();
  if (!geneIds.length) return result;
  const rows = db
    .prepare(`
    WITH matches AS (
      SELECT DISTINCT g.entity_id AS gene_id, r.entity_id AS region_id
      FROM json_each(?) wanted
      CROSS JOIN dosage_location g ON g.assembly = ? AND g.kind = 'gene' AND g.entity_id = wanted.value
      CROSS JOIN dosage_location r ON r.assembly = g.assembly AND r.chromosome = g.chromosome
        AND r.kind = 'region' AND r.start <= g.start AND r.end >= g.end
    )
    SELECT m.gene_id, m.region_id AS isca_id,
      json_extract(d.record_json, '$.region_name') AS region_name,
      json_extract(d.record_json, '$.hi.code') AS hi_code,
      json_extract(d.record_json, '$.ts.code') AS ts_code,
      json_extract(d.record_json, '$.evaluation_date') AS evaluation_date,
      json_extract(d.record_json, '$.report_url') AS report_url
    FROM matches m
    JOIN dosage_entity d ON d.assembly = ? AND d.kind = 'region' AND d.entity_id = m.region_id
    ORDER BY m.gene_id, m.region_id`)
    .all(JSON.stringify(geneIds), assembly, assembly);
  for (const row of rows) {
    const { gene_id, ...region } = containingRegionRow.parse(row);
    const regions = result.get(gene_id);
    if (regions) regions.push(region);
    else result.set(gene_id, [region]);
  }
  return result;
}

const qualifyingDosageCodes = ['2', '3'];

/** Read all available unmapped curations with grade 2 or 3 for either dosage direction. */
export function readUnmappedCurations(db: SqlDb, assembly: DosageAssembly) {
  const rows = db
    .prepare(`
    WITH qualifying AS (
      SELECT DISTINCT kind, entity_id
      FROM dosage_assertion
      WHERE assembly = ? AND (hi_code IN (?, ?) OR ts_code IN (?, ?))
    )
    SELECT d.record_json
    FROM qualifying q
    CROSS JOIN dosage_entity d ON d.assembly = ? AND d.kind = q.kind AND d.entity_id = q.entity_id
    WHERE NOT EXISTS (
        SELECT 1 FROM dosage_location l
        WHERE l.assembly = d.assembly AND l.kind = d.kind AND l.entity_id = d.entity_id
      )
    ORDER BY d.kind, d.entity_id`)
    .all(assembly, ...qualifyingDosageCodes, ...qualifyingDosageCodes, assembly);
  return rows.map((row) => {
    const { kind, gene, hgnc_id, isca_id, region_name, assertions } = readDosageRecord(row);
    return {
      kind,
      gene,
      hgnc_id,
      isca_id,
      region_name,
      assertions: assertions.flatMap(({ source, hi, ts, evaluation_date }) =>
        qualifyingDosageCodes.some((code) => code === hi.code || code === ts.code)
          ? [{ source, hi_code: hi.code, ts_code: ts.code, evaluation_date }]
          : [],
      ),
    };
  });
}

type Entry = {
  source: DosageRecord['assertions'][number]['source'];
  hi: Pick<DosageRecord['hi'], 'code' | 'canonical_label'>;
  ts: Pick<DosageRecord['ts'], 'code' | 'canonical_label'>;
  evaluation_date: string | null;
};

/** Read GRCh38 and web findings for canonical HGNC genes in one batch. */
export function geneDosage(db: SqlDb, ids: readonly string[]) {
  const result = new Map<string, { mappedEntityId: string | null; assertions: Entry[] }>();
  if (!ids.length) return result;
  const bindings = ids.map(() => '?').join(',');
  for (const row of db
    .prepare(`SELECT entity_id, record_json FROM dosage_entity WHERE assembly = 'GRCh38'
    AND hgnc_id IN (${bindings}) ORDER BY entity_id`)
    .all(...ids)) {
    const item = readDosageRecord(row);
    if (!item.hgnc_id) continue;
    result.set(item.hgnc_id, {
      mappedEntityId: item.locations ? z.string().parse(row.entity_id) : null,
      assertions: item.assertions.map(({ source, hi, ts, evaluation_date }) => ({
        source,
        hi: { code: hi.code, canonical_label: hi.canonical_label },
        ts: { code: ts.code, canonical_label: ts.canonical_label },
        evaluation_date,
      })),
    });
  }
  return result;
}
