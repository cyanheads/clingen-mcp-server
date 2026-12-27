/** @fileoverview ClinGen gene–disease validity assertions and indexed read models. */

import { z } from '@cyanheads/mcp-ts-core';
import type { Cohort, SqlDb } from '../../store/contracts.js';
import { curationTable } from '../curation-table.js';

/** Accepted validity classification filters, in reference order. */
export const validityClassifications = [
  'Definitive',
  'Strong',
  'Moderate',
  'Limited',
  'Disputed',
  'Refuted',
  'No Known Disease Relationship',
] as const;

/** ClinGen abbreviated modes of inheritance. */
export const validityMoi = {
  AD: 'Autosomal dominant',
  AR: 'Autosomal recessive',
  XL: 'X-linked',
  SD: 'Semidominant',
  MT: 'Mitochondrial',
  UD: 'Undetermined',
} as const;

/** Fields retained from each published validity report. */
export const validityRow = z
  .object({
    assertion_id: z.string().describe('Unique report-derived assertion ID.'),
    gene: z.string().describe('Gene symbol as published by ClinGen.'),
    hgnc_id: z.string().describe('Stable HGNC gene identifier.'),
    disease: z.string().describe('Published disease label.'),
    mondo_id: z
      .string()
      .nullable()
      .describe(
        'MONDO disease ID. Null when the source lists none or lists a value that is not a valid MONDO ID.',
      ),
    moi: z.string().describe('Published mode-of-inheritance code.'),
    sop: z.string().nullable().describe('ClinGen standard operating procedure version.'),
    classification: z.string().describe('Published validity classification.'),
    classification_date: z.string().nullable().describe('Classification date as published.'),
    gcep: z.string().nullable().describe('Gene Curation Expert Panel name.'),
    report_url: z.string().describe('ClinGen assertion report with evidence and scores.'),
  })
  .describe('One unique ClinGen gene–disease validity assertion.');

/** Validity assertion as the cross-track gene inventory lists it. */
export const validityFact = validityRow
  .pick({
    assertion_id: true,
    hgnc_id: true,
    disease: true,
    mondo_id: true,
    moi: true,
    classification: true,
    classification_date: true,
  })
  .describe('A distinct validity assertion for this gene.');
export type ValidityFact = z.infer<typeof validityFact>;

const headers = [
  'GENE SYMBOL',
  'GENE ID (HGNC)',
  'DISEASE LABEL',
  'DISEASE ID (MONDO)',
  'MOI',
  'SOP',
  'CLASSIFICATION',
  'ONLINE REPORT',
  'CLASSIFICATION DATE',
  'GCEP',
] as const;

/** Read a published date in UTC. JavaScript takes a time without a zone as local time. */
function utcTimestamp(date: string): number {
  return Date.parse(/T[\d:.]+$/.test(date) ? `${date}Z` : date);
}

/** Materialize a complete validity snapshot and scope the FTS index to disease names. */
export const validityCohort: Cohort = {
  id: 'validity',
  sources: ['validity'],
  schema: `
    CREATE TABLE IF NOT EXISTS validity_assertion (
      assertion_id TEXT NOT NULL UNIQUE, gene TEXT NOT NULL, gene_key TEXT NOT NULL,
      hgnc_id TEXT NOT NULL, disease TEXT NOT NULL, mondo_id TEXT,
      disease_id_anomaly TEXT,
      moi TEXT NOT NULL, moi_key TEXT NOT NULL, sop TEXT, classification TEXT NOT NULL,
      classification_key TEXT NOT NULL, classification_date TEXT, date_key TEXT NOT NULL,
      gcep TEXT, gcep_key TEXT, report_url TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS validity_gene ON validity_assertion(hgnc_id);
    CREATE INDEX IF NOT EXISTS validity_symbol ON validity_assertion(gene_key);
    CREATE INDEX IF NOT EXISTS validity_mondo ON validity_assertion(mondo_id);
    CREATE INDEX IF NOT EXISTS validity_page ON validity_assertion(date_key DESC, assertion_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS validity_disease USING fts5(disease, tokenize='unicode61 remove_diacritics 2 separators ''ʼ''');
  `,
  rebuild(db, inputs) {
    db.exec('DELETE FROM validity_disease; DELETE FROM validity_assertion;');
    const csv = inputs.get('validity');
    if (!csv) return;
    const insert = db.prepare(
      'INSERT INTO validity_assertion VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const field of curationTable(csv, ',', headers)) {
      const [gene, hgncId, disease, rawDiseaseId, moi, sop, classification, reportUrl, date, gcep] =
        [
          field(headers[0]),
          field(headers[1]),
          field(headers[2]),
          field(headers[3]),
          field(headers[4]),
          field(headers[5]),
          field(headers[6]),
          field(headers[7]),
          field(headers[8]),
          field(headers[9]),
        ];
      const mondoId = /^MONDO:\d{7}$/.test(rawDiseaseId) ? rawDiseaseId : null;
      const diseaseIdAnomaly = rawDiseaseId && !mondoId ? rawDiseaseId : null;
      const assertionId =
        /^https:\/\/search\.clinicalgenome\.org\/kb\/gene-validity\/((?:CGGV|CGGCIEX):assertion_[\w.-]+)$/.exec(
          reportUrl,
        )?.[1];
      const timestamp = date ? utcTimestamp(date) : undefined;
      if (
        !assertionId ||
        !gene ||
        !disease ||
        !moi ||
        !classification ||
        !/^HGNC:\d+$/.test(hgncId) ||
        (timestamp !== undefined && !Number.isFinite(timestamp))
      ) {
        throw new Error('Invalid ClinGen gene validity row');
      }
      insert.run(
        assertionId,
        gene,
        gene.trim().toLowerCase(),
        hgncId,
        disease,
        mondoId,
        diseaseIdAnomaly,
        moi,
        moi.trim().toLowerCase(),
        sop || null,
        classification,
        classification.trim().toLowerCase(),
        date || null,
        timestamp === undefined ? '' : new Date(timestamp).toISOString(),
        gcep || null,
        gcep ? gcep.trim().toLowerCase() : null,
        reportUrl,
      );
    }
    db.exec(
      'INSERT INTO validity_disease(rowid, disease) SELECT rowid, disease FROM validity_assertion',
    );
  },
};

/** Read all validity summaries for the requested canonical genes in one indexed query. */
export function geneValidity(db: SqlDb, ids: readonly string[]): Map<string, ValidityFact[]> {
  const result = new Map<string, ValidityFact[]>();
  if (!ids.length) return result;
  for (const row of db
    .prepare(`SELECT assertion_id, hgnc_id, disease, mondo_id, moi, classification, classification_date FROM validity_assertion
    WHERE hgnc_id IN (${ids.map(() => '?').join(',')}) ORDER BY date_key DESC, assertion_id`)
    .all(...ids)) {
    const item = validityFact.parse(row);
    const facts = result.get(item.hgnc_id);
    if (facts) facts.push(item);
    else result.set(item.hgnc_id, [item]);
  }
  return result;
}

const panelRow = z.object({ name: z.string(), count: z.number() });

/** Exact names and counts of observed Gene Curation Expert Panels. */
export function validityPanels(db: SqlDb) {
  return db
    .prepare(
      'SELECT gcep AS name, count(*) AS count FROM validity_assertion WHERE gcep IS NOT NULL GROUP BY gcep ORDER BY gcep COLLATE NOCASE, gcep',
    )
    .all()
    .map((row) => panelRow.parse(row));
}
