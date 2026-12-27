/** @fileoverview Parse published ClinGen dosage sensitivity evidence and locations. */

import { parseDelimited } from '../../shared/delimited.js';
import type { SqlDb } from '../../store/contracts.js';
import { resolveGene, resolveSourceGene } from '../../store/resolve-gene.js';
import { curationTable } from '../curation-table.js';
import {
  type DosageAnomaly,
  type DosageAssembly,
  type DosageAssertion,
  type DosageLocation,
  type DosageRecord,
  dosageChromosome,
} from './dosage-record.js';
import { dosageCode, dosageLabel, dosageScores } from './dosage-scores.js';

type Evidence = DosageAssertion['hi'];
type FtpSource = Exclude<DosageAssertion['source'], 'dosage_web'>;

/** One contribution from an upstream gene or region feed. */
export type DosageInput = Omit<
  DosageRecord,
  'hi' | 'ts' | 'evaluation_date' | 'assertions' | 'locations'
> & {
  key: string;
  assertion: DosageAssertion;
  location: DosageLocation | null;
  allowWebJoin?: true;
  anomalies?: DosageAnomaly[];
};

const mondoIdPattern = /^MONDO:\d{7}$/;
const reports = 'https://search.clinicalgenome.org/kb/gene-dosage/';
const evidenceColumns = (name: string) => [
  `${name} Score`,
  `${name} Description`,
  ...Array.from({ length: 6 }, (_, i) => `${name} PMID${i + 1}`),
  `${name} Disease ID`,
];

function ftpEvidence(
  field: (column: string) => string,
  name: string,
  mondo: Map<string, string>,
): Evidence {
  const [score = '', label = '', ...other] = evidenceColumns(name).map(field);
  const diseaseId = other.pop() ?? '';
  const mondoId = mondoIdPattern.test(diseaseId) ? diseaseId : null;
  const pmids = other.flatMap((value) => value.split(/[\s,;\u200b]+/).filter(Boolean));
  if (pmids.some((value) => !/^\d+$/.test(value))) {
    throw new Error('Invalid ClinGen dosage PMID');
  }
  const code = score ? dosageCode(score) : null;
  const disease = mondoId ? mondo.get(mondoId) : undefined;
  return {
    code,
    raw_score: score || null,
    raw_label: label || null,
    canonical_label: dosageLabel(code),
    pmids: pmids.map((value) => `PMID:${value}`),
    mondo_id: mondoId,
    ...(disease !== undefined && { disease }),
  };
}

/** Collect published disease IDs that ftpEvidence leaves out because they are not MONDO IDs. */
function diseaseIdAnomalies(field: (column: string) => string, source: FtpSource): DosageAnomaly[] {
  return (['Haploinsufficiency', 'Triplosensitivity'] as const).flatMap((name) => {
    const diseaseId = field(`${name} Disease ID`);
    return diseaseId && !mondoIdPattern.test(diseaseId)
      ? [{ source, evidence: name, disease_id: diseaseId }]
      : [];
  });
}

function webEvidence(label: string, category: 'web_hi_label' | 'web_ts_label'): Evidence {
  const code = label ? (dosageScores.find((row) => row[category] === label)?.code ?? label) : null;
  return {
    code,
    raw_score: null,
    raw_label: label || null,
    canonical_label: dosageLabel(code),
    pmids: null,
    mondo_id: null,
  };
}

function evaluatedDate(value: string): string | null {
  if (value && !Number.isFinite(Date.parse(value)))
    throw new Error('Invalid ClinGen dosage evaluation date');
  return value || null;
}

function parseLocation(raw: string, source: 'ftp' | 'web'): DosageLocation | null {
  if (!raw || raw.toLowerCase() === 'tbd') return null;
  const match =
    source === 'web'
      ? /^([^:]+):\s*(\d+)\s*-\s*(\d+)$/.exec(raw.trim())
      : /^([^:]+):(\d+)-(\d+)$/.exec(raw);
  const chromosome = match?.[1] ? dosageChromosome(match[1]) : null;
  const start = Number(match?.[2]);
  const end = Number(match?.[3]);
  if (
    !chromosome ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 1 ||
    end < start
  ) {
    if (source === 'web') return null;
    throw new Error('Invalid ClinGen dosage genomic location');
  }
  return { chromosome, start, end };
}

/** Parse the headerless MONDO ID-to-title snapshot. */
export function mondoTitles(text: string | undefined): Map<string, string> {
  const titles = new Map<string, string>();
  if (!text) return titles;
  for (const row of parseDelimited(text, '\t', { quoted: false })) {
    if (row.every((value) => !value)) continue;
    const [id, title] = row;
    if (
      row.length !== 2 ||
      !id ||
      !mondoIdPattern.test(id) ||
      !title ||
      (titles.has(id) && titles.get(id) !== title)
    ) {
      throw new Error('Invalid ClinGen MONDO title row');
    }
    titles.set(id, title);
  }
  return titles;
}

/** Read the accession and named score columns in a web dosage export. */
export function* webDosage(text: string, assembly: DosageAssembly): Generator<DosageInput> {
  const headers = [
    'GENE/REGION',
    'HGNC/ISCA',
    'GRCh37',
    'GRCh38',
    'HAPLOINSUFFICIENCY',
    'TRIPLOSENSITIVITY',
    'ONLINE REPORT',
    'DATE',
  ];
  for (const field of curationTable(text, ',', headers)) {
    const gene = field('GENE/REGION');
    const id = field('HGNC/ISCA');
    // Region membership and scores come exclusively from the assembly-specific FTP feed.
    if (/^ISCA-\d+$/.test(id)) continue;
    const reportUrl = field('ONLINE REPORT');
    if (!gene || !/^HGNC:\d+$/.test(id) || (reportUrl && reportUrl !== reports + id)) {
      throw new Error('Invalid ClinGen web dosage identity');
    }
    yield {
      key: id,
      kind: 'gene',
      gene,
      hgnc_id: id,
      report_url: reportUrl || reports + id,
      cytoband: null,
      location: parseLocation(field(assembly), 'web'),
      assertion: {
        source: 'dosage_web',
        gene,
        hi: webEvidence(field('HAPLOINSUFFICIENCY'), 'web_hi_label'),
        ts: webEvidence(field('TRIPLOSENSITIVITY'), 'web_ts_label'),
        evaluation_date: evaluatedDate(field('DATE')),
      },
    };
  }
}

/** Read one assembly-specific TSV without dropping unmapped or pseudoautosomal records. */
export function* ftpDosage(
  db: SqlDb,
  text: string,
  source: FtpSource,
  mondo: Map<string, string>,
): Generator<DosageInput> {
  const geneSource = source.startsWith('dosage_gene_');
  const publishedAssembly = /^#Genomic Locations are reported on (\S+)/m.exec(text)?.[1];
  if (publishedAssembly && !source.endsWith(publishedAssembly.toLowerCase())) {
    throw new Error('ClinGen dosage source identifies a different assembly');
  }
  const identityColumns = geneSource
    ? ['#Gene Symbol', 'Gene ID']
    : ['#ISCA ID', 'ISCA Region Name'];
  const headers = [
    ...identityColumns,
    'cytoBand',
    'Genomic Location',
    'Date Last Evaluated',
    ...evidenceColumns('Haploinsufficiency'),
    ...evidenceColumns('Triplosensitivity'),
  ];
  for (const field of curationTable(text, '\t', headers)) {
    const base = {
      cytoband: field('cytoBand') || null,
      location: parseLocation(field('Genomic Location'), 'ftp'),
      assertion: {
        source,
        hi: ftpEvidence(field, 'Haploinsufficiency', mondo),
        ts: ftpEvidence(field, 'Triplosensitivity', mondo),
        evaluation_date: evaluatedDate(field('Date Last Evaluated')),
      },
      anomalies: diseaseIdAnomalies(field, source),
    };
    if (geneSource) {
      const gene = field('#Gene Symbol');
      const entrezId = field('Gene ID');
      if (!gene || !/^\d+$/.test(entrezId)) throw new Error('Invalid ClinGen FTP gene identity');
      const numbered = resolveSourceGene(db, { entrezId });
      const named = resolveGene(db, gene);
      const candidate =
        numbered && 'id' in numbered
          ? numbered.id
          : !numbered && named && 'id' in named
            ? named.id
            : null;
      const id =
        candidate &&
        (!named || ('id' in named ? named.id === candidate : named.candidates.includes(candidate)))
          ? candidate
          : null;
      const unresolved = !named && !numbered;
      yield {
        ...base,
        assertion: { ...base.assertion, gene },
        key: id ?? `NCBI:${entrezId}:${gene.toUpperCase()}`,
        kind: 'gene',
        gene,
        hgnc_id: id,
        ncbi_gene_id: entrezId,
        ...(unresolved && { allowWebJoin: true as const }),
        ...(id && { report_url: reports + id }),
      };
    } else {
      const id = field('#ISCA ID');
      const name = field('ISCA Region Name');
      if (!/^ISCA-\d+$/.test(id) || !name) throw new Error('Invalid ClinGen FTP region identity');
      yield {
        ...base,
        key: id,
        kind: 'region',
        isca_id: id,
        region_name: name,
        report_url: `${reports}region/${id}`,
      };
    }
  }
}
