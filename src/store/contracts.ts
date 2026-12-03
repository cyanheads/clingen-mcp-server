/** src/store/contracts.ts — interfaces shared by the mirror and cohort readers. */

export type SourceId =
  | 'validity'
  | 'dosage_gene_grch37'
  | 'dosage_gene_grch38'
  | 'dosage_region_grch37'
  | 'dosage_region_grch38'
  | 'mondo_titles'
  | 'dosage_web'
  | 'actionability_adult'
  | 'actionability_pediatric'
  | 'consensus_adult'
  | 'consensus_pediatric'
  | 'classifications'
  | 'hgnc';

type SqlValue = string | number | null;

/** Positional SQLite bindings shared by Bun and Node. */
export interface SqlDb {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: SqlValue[]): unknown;
    all(...params: SqlValue[]): Record<string, unknown>[];
    get(...params: SqlValue[]): Record<string, unknown> | undefined;
  };
}

/** A materialized read model replaced inside the mirror's write transaction. */
export interface Cohort {
  id: string;
  rebuild(db: SqlDb, inputs: ReadonlyMap<SourceId, string>): void;
  required?: readonly SourceId[];
  schema: string;
  sources: readonly SourceId[];
}

/** One HGNC record with its approved symbol. */
export type GeneIdentity = { id: string; symbol: string };

export type GeneResolution<Candidate = string> = GeneIdentity | { candidates: Candidate[] } | null;

/** Metadata covering the active snapshot and the most recent check. */
export interface SourceStatus {
  accessed_at: string | null;
  checked_at: string | null;
  count: number | null;
  failure: 'download_failed' | 'invalid_snapshot' | null;
  generation: number | null;
  id: SourceId;
  last_successful_check: string | null;
  publisher_date: string | null;
  sha256: string | null;
  url: string;
}

/** All methods and the DB handle share the callback's read transaction. */
export interface ReadView {
  db: SqlDb;
  generation(ids: readonly SourceId[]): string;
  ready(ids: readonly SourceId[]): boolean;
  refreshInProgress(): boolean;
  resolveGenes(inputs: readonly string[]): GeneResolution<GeneIdentity>[];
  sources(ids?: readonly SourceId[]): SourceStatus[];
}
