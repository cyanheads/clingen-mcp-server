/** src/tracks/variants/classifications.ts — materialized Evidence Repository classifications. */
import { z } from '@cyanheads/mcp-ts-core';
import { parseDelimited } from '../../shared/delimited.js';
import type { Cohort, SourceId } from '../../store/contracts.js';
import { resolveGene } from '../../store/resolve-gene.js';

export const classificationsSources = [
  'classifications',
  'hgnc',
] as const satisfies readonly SourceId[];
export const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const variantHeaderSchema = z
  .object({
    uuid: z
      .string()
      .describe('Evidence Repository assertion UUID for clingen_get_variant_classifications.'),
    title: z.string().nullable().describe('Published variant label, if supplied.'),
    caid: z.string().nullable().describe('Canonical Allele Registry identifier, if supplied.'),
    clinvar_variation_id: z.string().nullable().describe('ClinVar Variation ID, if supplied.'),
    gene: z.string().nullable().describe('Gene symbol as published, if supplied.'),
    hgnc_id: z.string().nullable().describe('Resolved HGNC gene ID, if known.'),
    condition: z.string().nullable().describe('Published disease name, if supplied.'),
    mondo_id: z
      .string()
      .nullable()
      .describe(
        'MONDO disease identifier. Null when the source lists none or lists a value that is not a valid MONDO ID.',
      ),
    moi: z.string().nullable().describe('Published mode of inheritance, if supplied.'),
    classification: z
      .string()
      .nullable()
      .describe('Expert panel pathogenicity assertion, if supplied.'),
    criteria_met: z
      .array(z.string())
      .describe('Published ACMG/AMP codes met, including applied strength suffixes.'),
    criteria_not_met: z.array(z.string()).describe('Published ACMG/AMP codes assessed as not met.'),
    vcep: z.string().nullable().describe('Variant Curation Expert Panel name, if supplied.'),
    guideline_url: z
      .string()
      .nullable()
      .describe('Panel-specific classification guideline URL, if supplied.'),
    approval_date: z.string().nullable().describe('Panel approval date, if supplied.'),
    published_date: z
      .string()
      .nullable()
      .describe('Evidence Repository publication date, if supplied.'),
    retracted: z
      .boolean()
      .nullable()
      .describe('Whether the source marked the classification retracted. Null means unknown.'),
    report_url: z
      .string()
      .nullable()
      .describe('Evidence Repository classification report URL, if available.'),
    hgvs: z
      .array(z.string())
      .optional()
      .describe('Verbatim HGVS expressions when included from the classification snapshot.'),
    pmids: z
      .array(z.string())
      .optional()
      .describe('PubMed citation identifiers when included from the classification snapshot.'),
    interpretation_summary: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Published interpretation summary when included from the classification snapshot. Null means no summary was supplied.',
      ),
  })
  .describe('One ClinGen Evidence Repository variant classification.');
export type VariantHeader = z.infer<typeof variantHeaderSchema>;

/** Header as stored, with the disease ID that the source lists in place of a MONDO ID. */
export const variantRecord = variantHeaderSchema.extend({
  disease_id_anomaly: z.string().optional(),
});
type Classification = z.infer<typeof variantRecord> & {
  gene: string;
  classification: string;
  vcep: string;
  hgvs: string[];
  pmids: string[];
  interpretation_summary: string | null;
};

const columns = [
  'Variation',
  'ClinVar Variation Id',
  'Allele Registry Id',
  'HGVS Expressions',
  'HGNC Gene Symbol',
  'Disease',
  'Mondo Id',
  'Mode of Inheritance',
  'Assertion',
  'Applied Evidence Codes (Met)',
  'Applied Evidence Codes (Not Met)',
  'Summary of interpretation',
  'PubMed Articles',
  'Expert Panel',
  'Guideline',
  'Approval Date',
  'Published Date',
  'Retracted',
  'Evidence Repo Link',
  'Uuid',
] as const;

function* classifications(text: string): Generator<Classification> {
  const records = parseDelimited(text, '\t', { quoted: false });
  const header = records.next().value;
  if (
    !header ||
    columns.some((column) => header.filter((cell: string) => cell === column).length !== 1)
  ) {
    throw new Error('Evidence Repository classification headers do not match the expected TSV.');
  }
  const indexes = new Map(columns.map((column) => [column, header.indexOf(column)]));
  const uuids = new Set<string>();
  for (const row of records) {
    if (row.length === 1 && row[0] === '') continue;
    if (row.length !== header.length)
      throw new Error('Evidence Repository TSV contains an incomplete row.');
    const value = (column: (typeof columns)[number]) => row[indexes.get(column) as number] || null;
    const list = (column: (typeof columns)[number]) => value(column)?.split(',') ?? [];
    const uuid = value('Uuid')?.toLowerCase();
    const retracted = value('Retracted');
    const caid = value('Allele Registry Id');
    const clinvar = value('ClinVar Variation Id');
    const diseaseId = value('Mondo Id');
    const mondo = diseaseId && /^MONDO:\d{7}$/.test(diseaseId) ? diseaseId : null;
    const gene = value('HGNC Gene Symbol');
    const condition = value('Disease');
    const classification = value('Assertion');
    const published = value('Published Date');
    const approval = value('Approval Date');
    const vcep = value('Expert Panel');
    const report = value('Evidence Repo Link');
    const pmids = list('PubMed Articles');
    if (
      !uuid ||
      !uuidPattern.test(uuid) ||
      uuids.has(uuid) ||
      !gene ||
      !condition ||
      !classification ||
      !vcep ||
      !report ||
      !report.toLowerCase().endsWith(`/${uuid}`) ||
      (retracted !== null && retracted !== 'true' && retracted !== 'false') ||
      (caid && !/^CA\d+$/.test(caid)) ||
      (clinvar && !/^\d+$/.test(clinvar)) ||
      pmids.some((pmid) => !/^\d+$/.test(pmid)) ||
      [published, approval].some((date) => date !== null && !z.iso.date().safeParse(date).success)
    ) {
      throw new Error(
        'Evidence Repository TSV contains invalid classification data or a duplicate UUID.',
      );
    }
    uuids.add(uuid);
    yield {
      uuid,
      gene,
      condition,
      classification,
      caid,
      vcep,
      title: value('Variation'),
      clinvar_variation_id: clinvar,
      hgvs: list('HGVS Expressions'),
      hgnc_id: null,
      mondo_id: mondo,
      moi: value('Mode of Inheritance'),
      criteria_met: list('Applied Evidence Codes (Met)'),
      criteria_not_met: list('Applied Evidence Codes (Not Met)'),
      interpretation_summary: value('Summary of interpretation'),
      pmids: pmids.map((id) => `PMID:${id}`),
      guideline_url: value('Guideline'),
      approval_date: approval,
      published_date: published,
      retracted: retracted === null ? null : retracted === 'true',
      report_url: report,
      ...(diseaseId && !mondo && { disease_id_anomaly: diseaseId }),
    };
  }
  if (uuids.size === 0) throw new Error('Evidence Repository TSV is empty.');
}

/** Replace the variant rows and indexes as part of the mirror promotion transaction. */
export const variantsCohort: Cohort = {
  id: 'variants',
  sources: classificationsSources,
  required: ['classifications'],
  schema: `
    CREATE TABLE IF NOT EXISTS variant_classification(
      uuid TEXT PRIMARY KEY, gene TEXT NOT NULL, hgnc_id TEXT, condition_id TEXT,
      caid TEXT, clinvar_id TEXT, classification TEXT NOT NULL, panel TEXT NOT NULL,
      sort_date TEXT NOT NULL, retracted INTEGER, record TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS variant_gene ON variant_classification(gene);
    CREATE INDEX IF NOT EXISTS variant_hgnc ON variant_classification(hgnc_id);
    CREATE INDEX IF NOT EXISTS variant_condition ON variant_classification(condition_id);
    CREATE INDEX IF NOT EXISTS variant_caid ON variant_classification(caid);
    CREATE INDEX IF NOT EXISTS variant_clinvar ON variant_classification(clinvar_id);
    CREATE INDEX IF NOT EXISTS variant_class ON variant_classification(classification);
    CREATE INDEX IF NOT EXISTS variant_panel ON variant_classification(panel);
    CREATE INDEX IF NOT EXISTS variant_sort ON variant_classification(sort_date DESC, uuid);
    CREATE TABLE IF NOT EXISTS variant_hgvs(
      hgvs TEXT COLLATE BINARY NOT NULL, uuid TEXT NOT NULL, PRIMARY KEY(hgvs, uuid)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS variant_hgvs_uuid ON variant_hgvs(uuid);
    CREATE TABLE IF NOT EXISTS variant_criterion(
      direction TEXT NOT NULL, code TEXT NOT NULL, uuid TEXT NOT NULL, PRIMARY KEY(direction, code, uuid)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS variant_criterion_uuid ON variant_criterion(uuid);
    CREATE VIRTUAL TABLE IF NOT EXISTS variant_name USING fts5(
      uuid UNINDEXED, title, condition, tokenize='unicode61 remove_diacritics 0'
    );
  `,
  rebuild(db, inputs) {
    db.exec(
      'DELETE FROM variant_name; DELETE FROM variant_criterion; DELETE FROM variant_hgvs; DELETE FROM variant_classification;',
    );
    const input = inputs.get('classifications');
    if (input === undefined) return;
    const append = db.prepare('INSERT INTO variant_classification VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    const names = db.prepare('INSERT INTO variant_name VALUES(?,?,?)');
    const hgvs = db.prepare('INSERT OR IGNORE INTO variant_hgvs VALUES(?,?)');
    const criteria = db.prepare('INSERT OR IGNORE INTO variant_criterion VALUES(?,?,?)');
    const genes = new Map<string, string | null>();
    for (const row of classifications(input)) {
      if (!genes.has(row.gene)) {
        const resolution = resolveGene(db, row.gene);
        genes.set(row.gene, resolution && 'id' in resolution ? resolution.id : null);
      }
      row.hgnc_id = genes.get(row.gene) ?? null;
      append.run(
        row.uuid,
        row.gene.toUpperCase(),
        row.hgnc_id,
        row.mondo_id,
        row.caid,
        row.clinvar_variation_id,
        row.classification.trim().toLowerCase(),
        row.vcep.trim().toLowerCase(),
        row.published_date ?? '',
        row.retracted === null ? null : Number(row.retracted),
        JSON.stringify(row),
      );
      names.run(row.uuid, row.title, row.condition);
      for (const expression of row.hgvs) hgvs.run(expression, row.uuid);
      for (const code of row.criteria_met) criteria.run('met', code.trim().toUpperCase(), row.uuid);
      for (const code of row.criteria_not_met)
        criteria.run('not_met', code.trim().toUpperCase(), row.uuid);
    }
  },
};
