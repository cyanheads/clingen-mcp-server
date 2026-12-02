/** src/store/rebuild-hgnc.ts — materialize the approved HGNC identity index. */

import { parseDelimited } from '../shared/delimited.js';
import type { SqlDb } from './contracts.js';

export const hgncSchema = `
  CREATE TABLE hgnc_genes (
    id TEXT PRIMARY KEY,
    symbol TEXT NOT NULL
  ) STRICT;
  CREATE TABLE hgnc_keys (
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    id TEXT NOT NULL REFERENCES hgnc_genes(id),
    PRIMARY KEY (namespace, key, id)
  ) WITHOUT ROWID, STRICT;
`;

const fields = [
  'hgnc_id',
  'symbol',
  'status',
  'prev_symbol',
  'alias_symbol',
  'entrez_id',
  'omim_id',
] as const;

/** Replace the approved crosswalk inside the publisher's transaction. */
export function rebuildHgnc(db: SqlDb, text: string): void {
  const records = parseDelimited(text, '\t');
  const header = records.next().value;
  if (!header) throw new Error('HGNC header is missing');
  const index = Object.fromEntries(fields.map((field) => [field, header.indexOf(field)])) as Record<
    (typeof fields)[number],
    number
  >;
  if (Object.values(index).includes(-1) || new Set(header).size !== header.length) {
    throw new Error('HGNC header is incomplete or duplicated');
  }

  db.exec('DELETE FROM hgnc_keys; DELETE FROM hgnc_genes;');
  const insert = db.prepare('INSERT INTO hgnc_genes(id, symbol) VALUES (?, ?)');
  const key = db.prepare('INSERT OR IGNORE INTO hgnc_keys(namespace, key, id) VALUES (?, ?, ?)');
  const seen = new Set<string>();
  for (const row of records) {
    if (row.length === 1 && row[0] === '') continue;
    if (row.length !== header.length) throw new Error('HGNC row length differs from the header');
    const value = (field: (typeof fields)[number]) => {
      const cell = row[index[field]];
      if (cell === undefined) throw new Error('HGNC field is missing');
      return cell.trim();
    };
    if (value('status') !== 'Approved') continue;
    const id = value('hgnc_id');
    const symbol = value('symbol');
    if (!/^HGNC:[1-9]\d*$/.test(id) || !symbol || seen.has(symbol.toUpperCase())) {
      throw new Error('HGNC identity is invalid or duplicated');
    }
    seen.add(symbol.toUpperCase());
    insert.run(id, symbol);
    key.run('id', id, id);
    key.run('current', symbol.toUpperCase(), id);
    for (const field of ['prev_symbol', 'alias_symbol', 'entrez_id', 'omim_id'] as const) {
      const namespace = field === 'entrez_id' ? 'entrez' : field === 'omim_id' ? 'omim' : 'alias';
      for (const entry of value(field).split('|')) {
        const lookup = entry.trim().toUpperCase();
        if (lookup) key.run(namespace, lookup, id);
      }
    }
  }
  if (!seen.size) throw new Error('HGNC has no approved records');
}
