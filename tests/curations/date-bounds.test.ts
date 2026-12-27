/** tests/curations/date-bounds.test.ts — UTC classification and publication date searches. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type ZodType, z } from 'zod';
import { getGeneValidityTool as validity } from '@/mcp-server/tools/definitions/get-gene-validity.tool.js';
import { searchVariantClassifications as variants } from '@/mcp-server/tools/definitions/search-variant-classifications.tool.js';
import { sourceUrls } from '@/store/download-source.js';
import { closeStore, configureStore, refreshMirror } from '@/store/mirror-store.js';
import { validityCohort } from '@/tracks/validity/validity.js';
import { variantsCohort } from '@/tracks/variants/classifications.js';
import { sourceBodies } from './sources.js';

const day = '2025-01-02';
const validityDates = [
  '2025-01-01T19:00:00-05:00',
  '2025-01-02T00:00:00.000Z',
  '2025-01-02T00:59:59+01:00',
  '',
];
const variantDates = [day, day, '2025-01-01', ''];
const validityId = (index: number) => `CGGV:assertion_${index + 1}`;
const variantId = (index: number) => `00000000-0000-4000-8000-00000000000${index + 1}`;

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'clingen-date-bounds-'));
  const validityCsv = sourceBodies.validity.split('\n');
  const assertion = z.string().parse(validityCsv[5]);
  const variantTsv = sourceBodies.classifications.split('\n');
  const variant = z.string().parse(variantTsv[1]);
  const sources = new Map([
    [sourceUrls.hgnc, sourceBodies.hgnc],
    [
      sourceUrls.validity,
      [
        ...validityCsv.slice(0, 5),
        ...validityDates.map((date, index) =>
          assertion
            .replace(validityId(0), validityId(index))
            .replace(day, date)
            .replace('Refuted', index === 1 ? 'Definitive' : 'Refuted'),
        ),
      ].join('\n'),
    ],
    [
      sourceUrls.classifications,
      [
        variantTsv[0],
        ...variantDates.map((date, index) =>
          variant
            .replaceAll(variantId(0), variantId(index))
            .replace('2025-01-01\tfalse', `${date}\tfalse`)
            .replace('Pathogenic', index === 1 ? 'Benign' : 'Pathogenic'),
        ),
      ].join('\n'),
    ],
  ]);
  configureStore([validityCohort, variantsCohort], {
    directory,
    fetch: async (input) => {
      const body = sources.get(String(input));
      if (!body) throw new Error(`Unexpected fixture URL: ${String(input)}`);
      return new Response(body);
    },
  });
  const { sources: state } = await refreshMirror();
  expect(state.filter(({ failure }) => failure)).toEqual([]);
});
afterAll(async () => {
  closeStore();
  await rm(directory, { recursive: true, force: true });
});

type Result = Awaited<ReturnType<typeof runToolContract>>;
function text(result: Result) {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}
function success<T>(result: Result, schema: ZodType<T>) {
  expect(result.isError, text(result)).not.toBe(true);
  expect(JSON.parse(text(result))).toEqual(result.structuredContent);
  return schema.parse(result.structuredContent);
}

it('keeps older and undated assertions when no date is specified', async () => {
  const data = success(
    await runToolContract(validity, { classification: 'Refuted', limit: 1 }),
    validity.output,
  );
  expect(data.total).toBe(3);
  expect(data.items.map((item) => item.assertion_id)).toEqual([validityId(0)]);
  const next = success(
    await runToolContract(validity, {
      classification: 'Refuted',
      cursor: z.string().parse(data.next_cursor),
    }),
    validity.output,
  );
  expect(next.items.map((item) => [item.assertion_id, item.classification_date])).toEqual([
    [validityId(2), validityDates[2]],
    [validityId(3), null],
  ]);
});

it('keeps older and undated variant classifications when no date is specified', async () => {
  const data = success(
    await runToolContract(variants, { classification: 'Pathogenic', limit: 1 }),
    variants.output,
  );
  expect(data.total).toBe(3);
  expect(data.items.map((item) => item.uuid)).toEqual([variantId(0)]);
  const next = success(
    await runToolContract(variants, {
      classification: 'Pathogenic',
      cursor: z.string().parse(data.next_cursor),
    }),
    variants.output,
  );
  expect(next.items.map((item) => [item.uuid, item.published_date])).toEqual([
    [variantId(2), variantDates[2]],
    [variantId(3), null],
  ]);
});

const page = z.object({ next_cursor: z.string().nullable() });
it.each([
  {
    tool: validity,
    bound: 'classified_since',
    classification: 'Definitive',
    first: { assertion_id: validityId(0), classification_date: validityDates[0] },
    second: { assertion_id: validityId(1), classification_date: validityDates[1] },
  },
  {
    tool: variants,
    bound: 'published_since',
    classification: 'Benign',
    first: { uuid: variantId(0), published_date: day },
    second: { uuid: variantId(1), published_date: day },
  },
])(
  'applies $bound inclusively to counts and every page',
  async ({ tool, bound, classification, first, second }) => {
    const input = { [bound]: day };
    const initial = await runToolContract(tool, { ...input, limit: 1 });
    const cursor = z.string().min(1).parse(success(initial, page).next_cursor);
    expect(initial.structuredContent).toMatchObject({
      filters: input,
      total: 2,
      items: [first],
      has_more: true,
    });
    const next = await runToolContract(tool, { ...input, limit: 501, cursor });
    success(next, page);
    expect(next.structuredContent).toMatchObject({
      filters: input,
      total: 2,
      items: [second],
      limit: 500,
      has_more: false,
      next_cursor: null,
      notices: expect.arrayContaining([
        'Requested 501 rows. This tool returns at most 500 per page.',
      ]),
    });
    const intersection = await runToolContract(tool, { ...input, classification });
    success(intersection, page);
    expect(intersection.structuredContent).toMatchObject({ total: 1, items: [second] });

    const later = { [bound]: '2025-01-03' };
    const empty = await runToolContract(tool, later);
    success(empty, page);
    expect(empty.structuredContent).toMatchObject({
      filters: later,
      total: 0,
      items: [],
      has_more: false,
      next_cursor: null,
    });
    const mismatch = await runToolContract(tool, { ...later, cursor });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_cursor',
          recovery: { hint: expect.stringContaining('without a cursor') },
        },
      },
    });
    expect(text(mismatch)).toContain('without a cursor');
  },
);

it.each([
  { tool: validity, bound: 'classified_since' },
  { tool: variants, bound: 'published_since' },
])('rejects non-calendar values for $bound', async ({ tool, bound }) => {
  const blank = await runToolContract(tool, { [bound]: '' });
  expect(blank.structuredContent).toMatchObject({ error: { data: { reason: 'invalid_filter' } } });
  expect(text(blank)).toContain('at least one');
  for (const value of [' ', '2025-1-02', '2025-02-29', '2025-04-31', '2025-01-02T00:00:00Z']) {
    const invalid = await runToolContract(tool, { [bound]: value });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_arguments' } },
    });
    expect(text(invalid)).toContain(bound);
  }
});
