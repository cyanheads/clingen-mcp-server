/** src/tracks/variants/version-history.ts — Evidence Repository versions and previous classifications. */
import { z } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { type FetchResult, getJson } from './live-request.js';

// Kept apart from the criteria pacer, so history never takes its slots, queue or cooldown.
const historyPacer = createPacer({
  name: 'clingen-history',
  maxConcurrent: 2,
  minStartGapMs: 150,
  maxQueueDepth: 40,
  cooldown: { baseMs: 500, maxMs: 3_000 },
});
/** Covers every history request of one tool call, queueing and retries included. */
const historyBudgetMs = 5_000;
const maxHistoryBytes = 8 * 1024 * 1024;
const repository = 'https://erepo.clinicalgenome.org/evrepo';

const previousClassification = z
  .discriminatedUnion('status', [
    z
      .object({
        status: z.literal('found').describe('An earlier major version was read.'),
        version: z.string().describe('Newest listed version with a lower major number.'),
        classification: z
          .string()
          .describe(
            'Classification in that version. It can equal the current one, because a major version also marks a disease-term or guideline change. An older major in versions can still have another classification, so open history_url before calling the record unchanged.',
          ),
      })
      .describe('Classification before the current major version.'),
    z
      .object({ status: z.literal('none').describe('No earlier major version is listed.') })
      .describe('Nothing listed to compare the current major version with.'),
    z
      .object({
        status: z.literal('unknown').describe('The earlier classification is not established.'),
        reason: z
          .enum(['not_listed', 'unavailable'])
          .describe(
            'not_listed means the Repository listing has no entry for this UUID, as for retracted classifications. unavailable means the history could not be read or verified in time. Open history_url to check, or retry an unavailable one.',
          ),
      })
      .describe('Earlier classification that could not be established.'),
  ])
  .describe('Classification in the last listed version before the current major version.');

/** Version fields on every classification that variant detail finds. */
export const versionHistoryShape = {
  version: z
    .string()
    .nullable()
    .describe('Current Evidence Repository version. Null when the listing did not supply it.'),
  version_classification: z
    .string()
    .nullable()
    .describe(
      'Classification listed with version. It can be newer than header.classification when the header comes from the snapshot.',
    ),
  versions: z
    .array(z.string())
    .nullable()
    .describe('Versions as listed. The Repository can leave out a superseded patch version.'),
  previous_classification: previousClassification,
  history_url: z.string().describe('Evidence Repository page with every version of the record.'),
};
const versionHistory = z.object(versionHistoryShape);
export type VersionHistory = z.infer<typeof versionHistory>;

const listing = z.object({ data: z.array(z.looseObject({ uuid: z.string() })) });
const listedRecord = z.object({
  docVersion: z.string().min(1),
  classification: z.string().min(1),
  versionsList: z.array(z.string().min(1)).min(1),
});
const versionDocument = z.object({
  data: z.object({
    uuid: z.string(),
    metadata: z.object({ version: z.string() }),
    statementOutcome: z.object({ label: z.string().min(1) }),
  }),
});

type Read = (url: URL) => Promise<FetchResult | undefined>;
type VersionParts = [major: number, minor: number, patch: number];

function versionParts(version: string): VersionParts | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** Newest version with a lower major. Null means none is listed, undefined that a version has another form. */
function earlierMajor(current: string, versions: readonly string[]): string | null | undefined {
  const major = versionParts(current)?.[0];
  if (major === undefined) return undefined;
  let newest: { version: string; parts: VersionParts } | undefined;
  for (const version of versions) {
    const parts = versionParts(version);
    if (!parts) return undefined;
    if (parts[0] >= major) continue;
    const order = newest
      ? parts[0] - newest.parts[0] || parts[1] - newest.parts[1] || parts[2] - newest.parts[2]
      : 1;
    if (order > 0) newest = { version, parts };
  }
  return newest?.version ?? null;
}

/** Lists the requested records by UUID. Undefined means the reply cannot be trusted. */
async function listRecords(uuids: readonly string[], read: Read) {
  const repeated = (value: string) => uuids.map(() => value).join(',');
  // The Repository ignores the filter when these commas are percent-encoded, as URLSearchParams would do.
  const response = await read(
    new URL(
      `${repository}/api/summary/classifications?columns=${repeated('uuid')}&values=${uuids.join(',')}&matchTypes=${repeated('exact')}&pgSize=${uuids.length}&pg=1&matchMode=or`,
    ),
  );
  if (response?.kind === 'not_found') return new Map<string, unknown>();
  const parsed = response?.kind === 'response' ? listing.safeParse(response.json) : undefined;
  if (!parsed?.success) return;
  const records = new Map<string, unknown>(
    parsed.data.data.map((record) => [record.uuid.toLowerCase(), record]),
  );
  // A record that was not requested shows that the filter was not applied.
  return [...records.keys()].every((uuid) => uuids.includes(uuid)) ? records : undefined;
}

async function readClassification(uuid: string, version: string, read: Read) {
  const response = await read(
    new URL(`${repository}/api/summary/classification/${uuid}/doc/sepio/version/${version}`),
  );
  const parsed =
    response?.kind === 'response' ? versionDocument.safeParse(response.json) : undefined;
  if (!parsed?.success) return;
  const { data } = parsed.data;
  return data.uuid.toLowerCase() === uuid && data.metadata.version === version
    ? data.statementOutcome.label
    : undefined;
}

/**
 * Reads the version history of one call's classifications, keyed by UUID. A failed or late read
 * changes only the history it belongs to. Caller cancellation rejects.
 */
export async function versionHistories(
  uuids: readonly string[],
  signal: AbortSignal,
): Promise<Map<string, VersionHistory>> {
  if (!uuids.length) return new Map();
  const budget = AbortSignal.any([signal, AbortSignal.timeout(historyBudgetMs)]);
  const read: Read = async (url) => {
    try {
      return await getJson(url, historyPacer, maxHistoryBytes, budget);
    } catch (error) {
      signal.throwIfAborted();
      if (!budget.aborted && !(error instanceof McpError)) throw error;
      return;
    }
  };
  const records = await listRecords(uuids, read);
  const history = async (uuid: string): Promise<VersionHistory> => {
    const history_url = `${repository}/ui/summary/classification/${uuid}/version`;
    const listed = listedRecord.safeParse(records?.get(uuid));
    if (!listed.success)
      return {
        version: null,
        version_classification: null,
        versions: null,
        previous_classification: {
          status: 'unknown',
          reason: records && !records.has(uuid) ? 'not_listed' : 'unavailable',
        },
        history_url,
      };
    const { docVersion, classification, versionsList } = listed.data;
    const earlier = earlierMajor(docVersion, versionsList);
    const previous = earlier ? await readClassification(uuid, earlier, read) : undefined;
    return {
      version: docVersion,
      version_classification: classification,
      versions: versionsList,
      previous_classification:
        earlier === null
          ? { status: 'none' }
          : earlier && previous
            ? { status: 'found', version: earlier, classification: previous }
            : { status: 'unknown', reason: 'unavailable' },
      history_url,
    };
  };
  return new Map(
    await Promise.all(uuids.map(async (uuid) => [uuid, await history(uuid)] as const)),
  );
}
