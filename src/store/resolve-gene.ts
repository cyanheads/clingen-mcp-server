/** src/store/resolve-gene.ts — approved HGNC identity and namespace crosswalk. */

import type { GeneIdentity, GeneResolution, SqlDb } from './contracts.js';

type Namespace = 'id' | 'current' | 'alias' | 'entrez' | 'omim';

function normalizedLookup(input: string): { key: string; id: boolean } {
  const key = input.trim().toUpperCase();
  if (/^\d+$/.test(key)) return { key: `HGNC:${key}`, id: true };
  return { key, id: key.startsWith('HGNC:') };
}

function lookup(db: SqlDb, namespace: Namespace, key: string): GeneResolution {
  const rows = db
    .prepare(
      `SELECT g.id, g.symbol FROM hgnc_keys k JOIN hgnc_genes g ON g.id = k.id
     WHERE k.namespace = ? AND k.key = ? ORDER BY g.symbol, g.id`,
    )
    .all(namespace, key) as { id: string; symbol: string }[];
  const [first] = rows;
  if (first && rows.length === 1) return first;
  return rows.length ? { candidates: rows.map(({ id }) => id) } : null;
}

/** Resolve an HGNC ID or an exact, case-insensitive approved or historical symbol. */
export function resolveGene(db: SqlDb, input: string): GeneResolution {
  const { id, key } = normalizedLookup(input);
  if (id) return lookup(db, 'id', key);
  return lookup(db, 'current', key) ?? lookup(db, 'alias', key);
}

/** Resolve a batch in one query, keeping the input's order and duplicates. */
export function resolveGenes(db: SqlDb, inputs: readonly string[]): GeneResolution<GeneIdentity>[] {
  const keys = inputs.map(normalizedLookup);
  const rows = db
    .prepare(
      `WITH requested AS (
        SELECT CAST(j.key AS INTEGER) AS position,
          json_extract(j.value, '$.key') AS lookup_key,
          json_extract(j.value, '$.id') AS is_id
        FROM json_each(?) j
      ),
      matched AS (
        SELECT r.position, k.id, k.namespace,
          MIN(CASE k.namespace WHEN 'alias' THEN 1 ELSE 0 END) OVER (PARTITION BY r.position) AS rank
        -- Keep requested inputs in the outer loop so each probes the full (namespace,key) index.
        FROM requested r CROSS JOIN hgnc_keys k ON k.key = r.lookup_key
          AND k.namespace IN ('id', 'current', 'alias')
        WHERE (k.namespace = 'id') = r.is_id
      )
      SELECT m.position, g.id, g.symbol
      FROM matched m JOIN hgnc_genes g ON m.id = g.id
      WHERE (m.namespace = 'alias') = m.rank
      ORDER BY m.position, g.symbol, g.id`,
    )
    .all(JSON.stringify(keys)) as { position: number; id: string; symbol: string }[];
  const results: GeneResolution<GeneIdentity>[] = keys.map(() => null);
  for (const { position, id, symbol } of rows) {
    const existing = results[position];
    const identity = { id, symbol };
    if (!existing) results[position] = identity;
    else if ('id' in existing) results[position] = { candidates: [existing, identity] };
    else existing.candidates.push(identity);
  }
  return results;
}

/** Resolve a source row using explicit IDs before the published symbol. */
export function resolveSourceGene(
  db: SqlDb,
  input: {
    id?: string | null;
    symbol?: string | null;
    entrezId?: string | null;
    omimId?: string | null;
  },
): GeneResolution {
  const explicit = input.id ? lookup(db, 'id', input.id.trim().toUpperCase()) : null;
  const entrez = input.entrezId ? lookup(db, 'entrez', input.entrezId.trim()) : null;
  const omim = input.omimId ? lookup(db, 'omim', input.omimId.trim().replace(/^OMIM:/i, '')) : null;
  const proven = [explicit, entrez, omim].flatMap((match) =>
    match && 'id' in match ? [match.id] : [],
  );
  const ids = [...new Set(proven)].sort();
  if (ids.length > 1) return { candidates: ids };
  return (
    explicit ??
    (entrez && 'id' in entrez ? entrez : null) ??
    (omim && 'id' in omim ? omim : null) ??
    (input.symbol ? resolveGene(db, input.symbol) : null) ??
    entrez ??
    omim
  );
}
