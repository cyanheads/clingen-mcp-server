/** src/store/download-source.ts — fixed ClinGen and HGNC mirror endpoints and validation. */

import { createHash } from 'node:crypto';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { withRetry } from '@cyanheads/mcp-ts-core/utils';
import { parseDelimited } from '../shared/delimited.js';
import type { SourceId } from './contracts.js';

const ftp = 'https://ftp.clinicalgenome.org';
const kb = 'https://search.clinicalgenome.org/kb';
const ac = 'https://actionability.clinicalgenome.org/ac';

/** Static endpoints, keyed by the stable source IDs used in provenance. */
export const sourceUrls = {
  validity: `${kb}/gene-validity/download`,
  dosage_gene_grch37: `${ftp}/ClinGen_gene_curation_list_GRCh37.tsv`,
  dosage_gene_grch38: `${ftp}/ClinGen_gene_curation_list_GRCh38.tsv`,
  dosage_region_grch37: `${ftp}/ClinGen_region_curation_list_GRCh37.tsv`,
  dosage_region_grch38: `${ftp}/ClinGen_region_curation_list_GRCh38.tsv`,
  mondo_titles: `${ftp}/mondo_titles.tsv`,
  dosage_web: `${kb}/gene-dosage/download`,
  actionability_adult: `${ac}/Adult/api/summ`,
  actionability_pediatric: `${ac}/Pediatric/api/summ`,
  consensus_adult: `${ac}/Adult/api/summ/assertion?format=tsv`,
  consensus_pediatric: `${ac}/Pediatric/api/summ/assertion?format=tsv`,
  classifications:
    'https://erepo.clinicalgenome.org/evrepo/api/summary/classifications/download?type=csv',
  hgnc: 'https://storage.googleapis.com/public-download-files/hgnc/tsv/tsv/hgnc_complete_set.txt',
} satisfies Record<SourceId, string>;

export type Candidate =
  | { kind: 'unchanged'; etag: string | null; modified: string | null }
  | {
      kind: 'changed';
      etag: string | null;
      modified: string | null;
      hash: string;
      count: number;
      body: string;
      publisherDate: string | null;
    }
  | { kind: 'failed'; reason: 'download_failed' | 'invalid_snapshot' };

const firstHeader: Partial<Record<SourceId, string>> = {
  validity: 'GENE SYMBOL',
  dosage_web: 'GENE SYMBOL',
  dosage_gene_grch37: '#Gene Symbol',
  dosage_gene_grch38: '#Gene Symbol',
  dosage_region_grch37: '#ISCA ID',
  dosage_region_grch38: '#ISCA ID',
  consensus_adult: '# docId',
  consensus_pediatric: '# docId',
  classifications: 'Variation',
  hgnc: 'hgnc_id',
};

const monthNames = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

function inspect(
  id: SourceId,
  body: string,
  csv: boolean,
): { count: number; publisherDate: string | null } {
  if (id === 'actionability_adult' || id === 'actionability_pediatric') {
    const values: unknown = JSON.parse(body);
    if (!Array.isArray(values)) throw new Error('Expected an actionability array');
    return { count: values.length, publisherDate: null };
  }
  const records = parseDelimited(body, csv ? ',' : '\t');
  const first = firstHeader[id];
  let header: string[] | undefined;
  let count = 0;
  let publisherDate: string | null = null;
  for (const row of records) {
    const value = row[0] ?? '';
    if (!value && row.length === 1) continue;
    if (id === 'mondo_titles') {
      if (!/^MONDO:\d+$/.test(value) || row.length !== 2)
        throw new Error('Invalid MONDO title row');
    } else if (!header) {
      if (value === first) {
        header = row;
        continue;
      }
      const csvDate = /^FILE CREATED: (\d{4}-\d{2}-\d{2})$/.exec(value)?.[1];
      if (csvDate) publisherDate = csvDate;
      const [, day, monthName, year] = /^#(\d{2}) (\w{3}),(\d{4})$/.exec(value) ?? [];
      if (monthName) {
        const month = monthNames.indexOf(monthName) + 1;
        if (month) publisherDate = `${year}-${String(month).padStart(2, '0')}-${day}`;
      }
      continue;
    } else if (csv && row.every((cell) => /^\++$/.test(cell))) {
      continue;
    }
    count++;
  }
  if (first && !header) throw new Error('Source header is missing');
  return { count, publisherDate };
}

interface PreviousSource {
  count: number | null;
  etag: string | null;
  hash: string | null;
  modified: string | null;
}

/** Retries the fetch and body read together within one source deadline. */
export async function downloadSource(
  id: SourceId,
  fetchSource: typeof fetch,
  previous: PreviousSource,
  signal: AbortSignal,
): Promise<Candidate> {
  try {
    return await withRetry(
      ({ signal: attempt }) => readSource(id, fetchSource, previous, attempt ?? signal),
      {
        signal,
        operation: 'clingen_bulk_read',
        deadlineMs: 120_000,
        baseDelayMs: 250,
        maxDelayMs: 3000,
        maxRetries: 2,
      },
    );
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
    return { kind: 'failed', reason: 'download_failed' };
  }
}

/** Read one UTF-8 response, checking the uncompressed content length where available. */
async function readSource(
  id: SourceId,
  fetchSource: typeof fetch,
  previous: PreviousSource,
  signal: AbortSignal,
): Promise<Candidate> {
  const url = sourceUrls[id];
  const headers = new Headers();
  if (url.startsWith(ftp)) {
    if (previous.etag) headers.set('if-none-match', previous.etag);
    if (previous.modified) headers.set('if-modified-since', previous.modified);
  }
  let response: Response;
  let body: string;
  let hash: string;
  try {
    response = await fetchSource(url, {
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    });
    if (
      response.status === 304 &&
      previous.hash &&
      (headers.has('if-none-match') || headers.has('if-modified-since'))
    ) {
      return {
        kind: 'unchanged',
        etag: response.headers.get('etag') ?? previous.etag,
        modified: response.headers.get('last-modified') ?? previous.modified,
      };
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
        throw serviceUnavailable('ClinGen bulk source is temporarily unavailable.', {
          retryAfter: response.headers.get('retry-after'),
        });
      }
      return { kind: 'failed', reason: 'download_failed' };
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const digest = createHash('sha256');
    const parts: string[] = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      digest.update(chunk);
      parts.push(decoder.decode(chunk, { stream: true }));
    }
    const length = response.headers.get('content-length');
    if (length !== null && !response.headers.has('content-encoding') && bytes !== Number(length)) {
      throw serviceUnavailable('ClinGen bulk download ended before its published content length.');
    }
    parts.push(decoder.decode());
    body = parts.join('');
    hash = digest.digest('hex');
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof McpError) throw error;
    if (error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError')) {
      throw serviceUnavailable('ClinGen bulk source could not be read.', {}, { cause: error });
    }
    throw error;
  }
  const csv = id === 'validity' || id === 'dosage_web';
  if (csv) {
    const normalized = body.replace(
      /^(\uFEFF?[^\n]*\n"FILE CREATED: )\d{4}-\d{2}-\d{2}(")/,
      '$1$2',
    );
    hash = createHash('sha256').update(normalized).digest('hex');
  }
  const etag = response.headers.get('etag');
  const modified = response.headers.get('last-modified');
  if (hash === previous.hash) return { kind: 'unchanged', etag, modified };
  try {
    const { count, publisherDate } = inspect(id, body, csv);
    // A valid prefix can be cut on a record boundary; large drops need an operator's attention.
    if (!count || (previous.count !== null && count < previous.count * 0.8)) {
      return { kind: 'failed', reason: 'invalid_snapshot' };
    }
    return { kind: 'changed', etag, modified, hash, count, body, publisherDate };
  } catch {
    return { kind: 'failed', reason: 'invalid_snapshot' };
  }
}
