import '../../test/fixtures/publicDeployment';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { clearEnvironmentCache } from '../../src/config/environment';
import { withCall, withPage, settleQueryBatch, scope } from '../../src/core/security/budget';
import { fetchUrl } from '../../src/core/content/httpContentFetcher';
import { serviceRequest } from '../../src/core/security/fetchGuard';
import { SimilaritySearchManager } from '../../src/core/similarity/similaritySearchManager';
import { replaceChunksForUrl } from '../../src/core/vector/store/chunks';
import { closeGlobalPool } from '../../src/core/vector/store/pool';
import { handleReadFromPage } from '../../src/handlers/readFromPage';
import { createLogger } from '../../src/utils/logger';

jest.mock('../../src/core/content/httpContentFetcher');
jest.mock('../../src/core/security/fetchGuard');

const log = createLogger({ write() {} });
const url = 'https://example.org/article';
const original = process.env;
let data: string;

beforeEach(async () => {
  data = await mkdtemp(join(process.cwd(), '.contract-'));
  process.env = {
    ...original,
    DATA_DIR: data,
    ALLOW_RETENTION: 'true',
    VECTOR_DB_MODE: 'inline',
    CONCURRENCY: '1',
  };
  clearEnvironmentCache();
  jest.clearAllMocks();
  jest.mocked(serviceRequest).mockImplementation(async (_, req) => {
    const input: string[] = JSON.parse(req.body!).input;
    scope().budget.submitEmbedding(input.length, input.slice(0, req.queryCount ?? 0));
    const data = input.map((_, index) => ({ embedding: [1, 0], index }));
    return { statusCode: 200, body: { json: async () => ({ data }) } } as Awaited<
      ReturnType<typeof serviceRequest>
    >;
  });
});

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await closeGlobalPool();
  process.env = original;
  clearEnvironmentCache();
  await rm(data, { recursive: true, force: true });
});

async function configured(text: string) {
  await replaceChunksForUrl(url, [{ id: 'one', text, tokens: 10, embedding: [1, 0] }], {
    embeddingConfig: { modelName: process.env.EMBEDDING_MODEL_NAME!, dimension: 2 },
    document: { content_hash: 'contract', etag: 'v1' },
  });
}

async function direct(
  queries: string[],
  limits: { textBytes?: number; queries?: number },
  section_path?: string
) {
  await configured('needle');
  await replaceChunksForUrl(
    url,
    [{ id: 'one', text: 'needle', section_path, tokens: 1, embedding: [1, 0] }],
    {
      document: { content_hash: 'contract', etag: 'v1' },
    }
  );
  const manager = (await SimilaritySearchManager.create(log))!;
  try {
    return await withCall(
      async () => {
        const batch = await manager.searchMultiple(queries, url, 1);
        expect(serviceRequest).not.toHaveBeenCalled();
        return { batch, used: scope().budget.used };
      },
      undefined,
      limits
    );
  } finally {
    await manager.close();
  }
}

test('#88 a reduced call still has the enclosing page slot', async () => {
  const { settled } = await withCall(
    () =>
      withPage(() =>
        withCall(() => settleQueryBatch(['a'], () => withPage(async () => 'ok')), undefined, {
          queries: 2,
        })
      ),
    undefined,
    { concurrency: 1 }
  );
  expect(settled).toMatchObject([{ status: 'fulfilled', value: 'ok' }]);
});

test('#87 preserve paid lexical outcomes when output is too large', async () => {
  const { batch, used } = await direct(['need', 'needle'], { textBytes: 16 });
  expect(used.queries).toBe(2);
  expect({ warnings: batch.warnings, outcomes: batch.outcomes }).toMatchObject({
    warnings: ['embedding_unavailable'],
    outcomes: ['need', 'needle'].map(query => ({
      query,
      method: 'lexical',
      outcome: 'lexical_match',
      warnings: ['embedding_unavailable'],
    })),
  });
});

test('#84 preserve the affordable lexical result on a 304', async () => {
  await configured(('needle sibling ' + '"'.repeat(10)).repeat(180));
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'clearImmediate'],
  });
  jest.mocked(fetchUrl).mockImplementation(async () => {
    jest.advanceTimersByTime(800);
    return { statusCode: 304, notModified: true, bodyText: '' };
  });
  const sizes: number[][] = [];
  for (const query of [
    ['needle', 'sibling'],
    ['sibling', 'needle'],
  ]) {
    for (const callMs of [1069, 1070]) {
      const result = await withCall(() => handleReadFromPage({ url, query }, log), undefined, {
        callMs,
        textBytes: 9738,
        concurrency: 1,
      });
      const page = JSON.parse(result.content[0].text);
      sizes.push(
        ['needle', 'sibling'].map(q => page.queries[query.indexOf(q)].results[0]?.text.length ?? 0)
      );
    }
  }
  expect(sizes[0][0]).toBeGreaterThan(0);
  expect([sizes[1], sizes[3]]).toEqual([sizes[0], sizes[2]]);
});

test('#91 shared read exhaustion returns a failure for each requested occurrence', async () => {
  await expect(direct(['needle', 'absent'], { textBytes: 5 })).resolves.toMatchObject({
    batch: { outcomes: ['needle', 'absent'].map(query => ({ query, note: 'limit_exceeded' })) },
  });
});

test('#92 an unfunded duplicate cannot erase a funded hit from the Map', async () => {
  const { batch, used } = await direct(['needle', 'needle'], { queries: 1 });
  expect(used.queries).toBe(1);
  expect(batch.outcomes?.[0].outcome).toBe('lexical_match');
  expect(batch.get('needle')).toMatchObject([{ text: 'needle', score: 0.5 }]);
});

test('#93 pay for the returned section_path in the public Map', async () => {
  const { batch, used } = await direct(['needle'], { textBytes: 17 }, 'A|B');
  const cachedBytes = Buffer.byteLength('needleA|B');
  const delivered = batch
    .get('needle')!
    .reduce(
      (sum, row) => sum + Buffer.byteLength(row.text) + Buffer.byteLength(row.section_path ?? ''),
      0
    );
  expect(used.textBytes).toBe(cachedBytes + delivered);
});

test.each([
  [1, 1],
  [2, 2],
  [2, 1],
])(
  '#88 enclosing concurrency %i still respects the reduced parent cap of %i',
  async (outer, inner) => {
    process.env.CONCURRENCY = String(outer);
    clearEnvironmentCache();
    let active = 0;
    let peak = 0;
    const run = () =>
      Promise.all(
        ['a', 'b', 'c'].map(q =>
          settleQueryBatch([q], query =>
            withPage(async () => {
              peak = Math.max(peak, ++active);
              await Promise.resolve();
              active--;
              return query;
            })
          )
        )
      );
    const batches = await withCall(() =>
      withPage(() => withCall(run, undefined, { queries: 2, concurrency: inner }))
    );
    expect(peak).toBe(inner);
    expect(batches.flatMap(b => b.settled).filter(r => r.status === 'fulfilled')).toHaveLength(
      inner
    );
  }
);

test('#93 a joined multibyte path costs its full UTF-8 size on delivery', async () => {
  const { batch, used } = await direct(['needle'], { textBytes: 26 }, 'é|🍐');
  expect(batch.get('needle')).toMatchObject([{ text: 'needle', section_path: 'é|🍐' }]);
  expect(used.textBytes).toBe(26);
});

test('#91 shared read exhaustion debits only funded occurrences', async () => {
  const { batch, used } = await direct(['needle', 'absent'], { textBytes: 5, queries: 1 });
  expect(used.queries).toBe(1);
  expect(batch.budgets[0]).toBeUndefined();
  expect(batch.budgets[1]?.used.queries).toBe(1);
  expect(batch.outcomes?.map(entry => entry.note)).toEqual(['limit_exceeded', 'limit_exceeded']);
});
