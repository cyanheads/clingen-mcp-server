/** src/tracks/actionability/actionability.ts — join working-group summaries to pair-level consensus assertions. */
import { z } from '@cyanheads/mcp-ts-core';
import { parseDelimited } from '../../shared/delimited.js';
import type { Cohort, SourceId, SqlDb } from '../../store/contracts.js';
import { resolveGene, resolveSourceGene } from '../../store/resolve-gene.js';
import {
  type Context,
  type Curation,
  normalizeOutcomes,
  type Subject,
  sourceCurations,
} from './curation.js';

const schema = `
CREATE TABLE IF NOT EXISTS action_curation (context TEXT, doc TEXT, stamp INTEGER NOT NULL, withdrawn INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (context,doc));
CREATE INDEX IF NOT EXISTS action_chronology ON action_curation(stamp DESC,context,doc);
CREATE TABLE IF NOT EXISTS action_pair (context TEXT,doc TEXT,gene TEXT COLLATE NOCASE,hgnc TEXT,mondo TEXT,omim TEXT,consensus TEXT);
CREATE INDEX IF NOT EXISTS action_pair_doc ON action_pair(context,doc);
CREATE INDEX IF NOT EXISTS action_pair_hgnc ON action_pair(hgnc,context,doc);
CREATE INDEX IF NOT EXISTS action_pair_mondo ON action_pair(mondo,context,doc);
CREATE INDEX IF NOT EXISTS action_pair_omim ON action_pair(omim,context,doc);
CREATE VIRTUAL TABLE IF NOT EXISTS action_names USING fts5(title,disease, tokenize='unicode61 remove_diacritics 2 separators ''ʼ''');
`;

const tsvRow = z.object({
  '# docId': z.string(),
  context: z.string(),
  release: z.string(),
  lastUpdated: z.string().optional(),
  geneOrVariant: z.string(),
  geneOmim: z.string(),
  disease: z.string(),
  omim: z.string(),
  mondo: z.string(),
  consensusAssertion: z.string(),
  curationType: z.string(),
  'status-assertion': z.string(),
  'status-overall': z.string(),
  'status-stg1': z.string(),
});
type Consensus = z.infer<typeof tsvRow>;

function consensusRows(text: string | undefined, context: string) {
  const groups = new Map<string, Consensus[]>();
  if (text === undefined) return groups;
  const records = parseDelimited(text, '\t', { quoted: false });
  const header = records.next().value;
  if (
    !header ||
    !Object.keys(tsvRow.shape).every((key) => key === 'lastUpdated' || header.includes(key))
  )
    throw new Error('Invalid Actionability consensus header');
  for (const cells of records) {
    if (cells.length === 1 && !cells[0]) continue;
    if (cells.length !== header.length)
      throw new Error('Incorrect Actionability consensus column count');
    const row = tsvRow.parse(Object.fromEntries(header.map((key, i) => [key, cells[i]])));
    if (row.context !== context) throw new Error('Unexpected Actionability consensus context');
    const key = row['# docId'];
    const found = groups.get(key);
    if (found) found.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function prefixed(ns: string, value?: string) {
  return value ? `${ns}:${value.replace(/^(?:MONDO|OMIM):/i, '')}` : null;
}

function geneIdentity(db: SqlDb, symbol: string, omim?: string | null) {
  const named = resolveGene(db, symbol);
  const numbered = omim ? resolveSourceGene(db, { omimId: omim }) : null;
  if (named && numbered) {
    const namedIds = 'id' in named ? [named.id] : named.candidates;
    const numberedIds = 'id' in numbered ? [numbered.id] : numbered.candidates;
    const shared = namedIds.filter((id) => numberedIds.includes(id));
    const id = shared.length === 1 ? (shared[0] ?? null) : null;
    return { id, compatible: id !== null, named: true };
  }
  const match = named ?? numbered;
  return {
    id: match && 'id' in match ? match.id : null,
    compatible: !match || 'id' in match,
    named: named !== null,
  };
}

function emptySubject(): Subject {
  return {
    kind: 'gene',
    gene: null,
    hgnc_id: null,
    gene_omim: null,
    variant_id: null,
    descriptors: null,
    description: null,
    disease: null,
    disease_omim: null,
    mondo: null,
    consensus: null,
    consensus_status: 'unavailable',
    consensus_release: null,
    assertion_status: null,
    consensus_overall_status: null,
    consensus_stage1_status: null,
  };
}

function consensusFields(row: Consensus) {
  return {
    consensus: row.consensusAssertion || null,
    assertion_status: row['status-assertion'] || null,
    consensus_release: row.release || null,
    consensus_overall_status: row['status-overall'] || null,
    consensus_stage1_status: row['status-stg1'] || null,
  };
}

function joinConsensus(
  db: SqlDb,
  subjects: Subject[],
  rows: Consensus[],
  release: string | undefined,
  lastUpdated: string | undefined,
) {
  const verified = rows.flatMap((row) => {
    if (row.release || release) {
      if (row.release !== release) return [];
    } else if (!lastUpdated?.trim() || row.lastUpdated !== lastUpdated) {
      return [];
    }
    const gene =
      row.curationType === 'Gene-Condition'
        ? geneIdentity(db, row.geneOrVariant, row.geneOmim)
        : null;
    return [{ row, gene }];
  });
  const matched = new Set<Consensus>();
  for (const subject of subjects) {
    const summaryGene = subject.gene ? geneIdentity(db, subject.gene, subject.gene_omim) : null;
    const candidates = verified.filter(({ row, gene }) => {
      if (subject.kind === 'variant')
        return (
          row.curationType === 'Variant-Condition' &&
          subject.descriptors?.join(',') === row.geneOrVariant
        );
      if (!gene?.compatible || !summaryGene?.compatible) return false;
      if (row.geneOmim && subject.gene_omim && prefixed('OMIM', row.geneOmim) !== subject.gene_omim)
        return false;
      if (gene.id && summaryGene.id && gene.id !== summaryGene.id) return false;
      return (
        row.geneOrVariant.toUpperCase() === subject.gene?.toUpperCase() ||
        (gene.named && summaryGene.named && gene.id === summaryGene.id)
      );
    });
    const ranked = candidates.map(({ row }) => {
      const mondo = prefixed('MONDO', row.mondo);
      const omim = prefixed('OMIM', row.omim);
      if (mondo && subject.mondo) return { row, rank: mondo === subject.mondo ? 3 : 0 };
      if (omim && subject.disease_omim) return { row, rank: omim === subject.disease_omim ? 2 : 0 };
      return {
        row,
        rank: row.disease && row.disease.toLowerCase() === subject.disease?.toLowerCase() ? 1 : 0,
      };
    });
    const highest = Math.max(0, ...ranked.map((item) => item.rank));
    const hits = highest ? ranked.filter((item) => item.rank === highest) : [];
    if (hits.length === 1 && hits[0]) {
      Object.assign(subject, consensusFields(hits[0].row), { consensus_status: 'matched' });
      matched.add(hits[0].row);
    } else if (hits.length > 1) subject.consensus_status = 'ambiguous';
  }
  for (const { row, gene } of verified) {
    if (matched.has(row)) continue;
    subjects.push({
      ...emptySubject(),
      kind: gene ? 'gene' : 'variant',
      gene: gene ? row.geneOrVariant : null,
      hgnc_id: gene?.id ?? null,
      gene_omim: prefixed('OMIM', row.geneOmim),
      descriptors: gene ? null : [row.geneOrVariant],
      disease: row.disease || null,
      disease_omim: prefixed('OMIM', row.omim),
      mondo: prefixed('MONDO', row.mondo),
      ...consensusFields(row),
      consensus_status: 'tsv_only',
    });
  }
}

export const actionabilitySources = (ctx: Context): SourceId[] => [
  `actionability_${ctx}`,
  `consensus_${ctx}`,
  'hgnc',
];

/** One cohort per context keeps adult and pediatric releases independent. */
export const actionabilityCohorts: Cohort[] = (['adult', 'pediatric'] as const).map((context) => ({
  id: `actionability_${context}`,
  sources: actionabilitySources(context),
  required: [`actionability_${context}`],
  schema,
  rebuild(db, inputs) {
    const text = inputs.get(`actionability_${context}`);
    if (!text) throw new Error('Missing Actionability source document');
    const label = context === 'adult' ? 'Adult' : 'Pediatric';
    const consensus = consensusRows(inputs.get(`consensus_${context}`), label);
    const rows = sourceCurations.parse(JSON.parse(text));
    if (!rows.length) throw new Error('Empty Actionability summary');
    db.prepare(
      'DELETE FROM action_names WHERE rowid IN (SELECT rowid FROM action_pair WHERE context=?)',
    ).run(context);
    db.prepare('DELETE FROM action_pair WHERE context=?').run(context);
    db.prepare('DELETE FROM action_curation WHERE context=?').run(context);
    const insert = db.prepare('INSERT INTO action_curation VALUES (?,?,?,?,?)');
    const insertPair = db.prepare('INSERT INTO action_pair VALUES (?,?,?,?,?,?,?)');
    const index = db.prepare(
      'INSERT INTO action_names(rowid,title,disease) VALUES(last_insert_rowid(),?,?)',
    );
    for (const r of rows) {
      const block = r.context[label];
      if (!block?.status.overall) throw new Error('Missing Actionability context or status');
      const subjects: Subject[] = [];
      for (const gene of block.genes ?? [])
        for (const disease of gene.diseases) {
          subjects.push({
            ...emptySubject(),
            gene: gene.gene,
            hgnc_id: geneIdentity(db, gene.gene, gene.geneOmim).id,
            gene_omim: prefixed('OMIM', gene.geneOmim),
            disease: disease.label ?? null,
            disease_omim: prefixed('OMIM', disease.omim),
            mondo: prefixed('MONDO', disease.preferredMondo),
          });
        }
      for (const variant of block.variants ?? [])
        for (const disease of variant.diseases) {
          subjects.push({
            ...emptySubject(),
            kind: 'variant',
            variant_id: variant.id,
            descriptors: variant.descriptor,
            description: variant.description ?? null,
            disease: disease.label ?? null,
            disease_omim: prefixed('OMIM', disease.omim),
            mondo: prefixed('MONDO', disease.preferredMondo),
          });
        }
      joinConsensus(
        db,
        subjects,
        consensus.get(r.docId) ?? [],
        block.release.number,
        r.metadata?.lastUpdated,
      );
      // Some consensus rows repeat an older search. Use the dates from the matching summary.
      let latest: number | undefined;
      for (const date of block.searchDates ?? []) {
        const time = Date.parse(date);
        if (!Number.isFinite(time)) throw new Error('Invalid Actionability search date');
        if (latest === undefined || latest < time) latest = time;
      }
      const record: Curation = {
        context,
        curation_id: r.docId,
        curation_type: r.curationType,
        title: r.disease,
        iri: r.iri,
        context_iri: block['@id'],
        release: block.release.number ?? null,
        release_date: block.release.date,
        latest_search_date:
          latest === undefined ? null : new Date(latest).toISOString().slice(0, 10),
        status: block.status,
        retracted: block.status.overall === 'Retracted',
        subjects,
        outcomes: normalizeOutcomes(block.outcomes ?? []),
      };
      const stamp = Date.parse(record.release_date);
      if (!Number.isFinite(stamp)) throw new Error('Invalid Actionability release date');
      insert.run(context, r.docId, stamp, Number(record.retracted), JSON.stringify(record));
      const membership = subjects.filter((subject) => subject.consensus_status !== 'tsv_only');
      for (const subject of membership.length ? membership : [null]) {
        insertPair.run(
          context,
          r.docId,
          subject?.gene ?? null,
          subject?.hgnc_id ?? null,
          subject?.mondo ?? null,
          subject?.disease_omim ?? null,
          subject?.consensus ?? null,
        );
        index.run(r.disease, subject?.disease ?? '');
      }
    }
  },
}));
