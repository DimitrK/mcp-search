import '../../test/fixtures/publicDeployment';
import * as pages from '../../src/mcp/results/pages';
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
  const deliver = jest.spyOn(pages, 'readPage');
  const sizes: number[][] = [];
  const published: number[][] = [];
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
      const page = deliver.mock.calls.at(-1)![0].payload;
      const wire = JSON.parse(result.content[0].text).payload;
      for (const [i, entry] of page.queries.entries()) {
        const sent = wire.queries[i].results[0]?.text;
        expect(sent?.length).toBeGreaterThan(0);
        expect(sent).toBe(entry.results[0].text.slice(0, sent.length));
      }
      published.push(
        ['needle', 'sibling'].map(q =>
          Buffer.byteLength(wire.queries[query.indexOf(q)].results[0].text)
        )
      );
      sizes.push(
        ['needle', 'sibling'].map(q => page.queries[query.indexOf(q)].results[0]?.text.length ?? 0)
      );
    }
  }
  expect([published[1], published[3]]).toEqual([published[0], published[2]]);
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

describe.each(['inline', 'thread', 'process'])('%s direct lexical delivery', mode => {
  beforeEach(() => {
    Object.assign(process.env, {
      VECTOR_DB_MODE: mode,
      VECTOR_DB_WORKER_PATH: join(process.cwd(), 'src/core/vector/store/worker/db-worker.js'),
    });
    clearEnvironmentCache();
  });

  const orders = [
    ['need', 'needle'],
    ['needle', 'need'],
  ];

  test.each(orders)('#87 preserve each affordable scalar prefix for %s then %s', async (a, b) => {
    const queries = [a, b];
    const { batch, used } = await direct(queries, { textBytes: 16 });
    expect(batch.outcomes).toMatchObject(
      queries.map(query => ({
        query,
        method: 'lexical',
        outcome: 'lexical_match',
        warnings: ['embedding_unavailable'],
      }))
    );
    expect(batch.warnings).toEqual(['embedding_unavailable']);
    expect(queries.map(q => batch.get(q)?.[0]?.text)).toEqual(['needl', 'needl']);
    expect(batch.budgets.map(b => b?.used.textBytes)).toEqual([5, 5]);
    expect(used.textBytes).toBe(16);
  });

  test.each(orders)('#87 a second hit must leave the first intact for %s then %s', async (a, b) => {
    await configured('needle');
    const chunks = ['needle', 'needles'].map((text, index) => ({
      id: String(index),
      text,
      tokens: 1,
      embedding: [1, 0],
    }));
    await replaceChunksForUrl(url, chunks, { document: { content_hash: 'contract', etag: 'v1' } });
    const manager = (await SimilaritySearchManager.create(log))!;
    try {
      const rank = (textBytes: number) =>
        withCall(() => manager.searchMultiple([a, b], url, 2), undefined, {
          textBytes,
          queries: 2,
        });
      const full = await rank(39);
      const limited = await rank(27);
      expect([...full.values()].map(rows => rows.length)).toEqual([2, 2]);
      expect(limited.budgets.map(b => b?.allowance?.textBytes)).toEqual([7, 7]);
      expect([...limited.values()].map(rows => rows[0])).toEqual(
        [...full.values()].map(rows => rows[0])
      );
      expect([...limited.values()].map(rows => rows.map(row => row.text))).toEqual([
        ['needle', 'n'],
        ['needle', 'n'],
      ]);
      expect(limited.budgets.map(b => b?.used.textBytes)).toEqual([7, 7]);
    } finally {
      await manager.close();
    }
  });

  test.each(orders)('#87 independent output shares for %s then %s', async (a, b) => {
    const { batch } = await direct([a, b], { queries: 2, textBytes: 17 });
    expect(batch.get('need')).toMatchObject([{ text: 'needle' }]);
    expect(batch.get('needle')).toMatchObject([{ text: 'needl' }]);
  });

  test('#92 an admitted duplicate with less output cannot replace a paid full hit', async () => {
    const { batch, used } = await direct(['needle', 'needle'], { queries: 2, textBytes: 17 });
    expect(used.queries).toBe(2);
    expect(batch.budgets.map(b => b?.allowance?.textBytes)).toEqual([6, 5]);
    expect(batch.budgets[0]?.used.textBytes).toBe(6);
    expect(batch.outcomes?.[0].results).toMatchObject([{ text: 'needle', score: 0.5 }]);
    expect(batch.get('needle')).toMatchObject([{ text: 'needle', score: 0.5 }]);
    expect(batch.outcomes?.[1].results).toMatchObject([{ text: 'needl', score: 0.5 }]);
    expect(batch.budgets[1]?.used.textBytes).toBe(5);
    expect(used.textBytes).toBe(17);
  });

  test('#92 an admitted duplicate unable to pay for one scalar keeps the paid entry', async () => {
    await configured('🍐');
    await replaceChunksForUrl(url, [{ id: 'one', text: '🍐', tokens: 1, embedding: [1, 0] }], {
      document: { content_hash: 'contract', etag: 'v1' },
    });
    const manager = (await SimilaritySearchManager.create(log))!;
    try {
      const batch = await withCall(() => manager.searchMultiple(['🍐', '🍐'], url, 1), undefined, {
        queries: 2,
        textBytes: 11,
      });
      expect(batch.budgets.map(b => b?.allowance?.textBytes)).toEqual([4, 3]);
      expect(batch.budgets.map(b => b?.used.textBytes)).toEqual([4, 0]);
      expect(batch.outcomes?.[1].results).toEqual([]);
      expect(batch.get('🍐')).toMatchObject([{ text: '🍐', score: 0.5 }]);
    } finally {
      await manager.close();
    }
  });

  test.each([0, 1])(
    '#92 a failed duplicate at position %i cannot hide a paid search',
    async failed => {
      await configured('needle');
      const request = jest.mocked(serviceRequest);
      if (failed === 1) request.mockImplementationOnce(request.getMockImplementation()!);
      request.mockRejectedValueOnce(new Error('unavailable'));
      const manager = (await SimilaritySearchManager.create(log))!;
      try {
        const batch = await withCall(() => manager.searchMultiple(['needle', 'needle'], url, 1));
        expect(batch.budgets[failed]?.used.queries).toBe(0);
        expect(batch.budgets[1 - failed]?.used.queries).toBe(1);
        expect(batch.attempts[failed]).toBeUndefined();
        expect(batch.get('needle')).toMatchObject([{ text: 'needle', score: 1 }]);
      } finally {
        await manager.close();
      }
    }
  );
});

test.each([
  [
    [1, 0],
    [0, 1],
  ],
  [
    [0, 1],
    [1, 0],
  ],
  [[1, 0], [1]],
])(
  'round 4 B3 complete duplicate submissions %j then %j keep the delivered hit',
  async (first, second) => {
    await configured('evidence');
    const vectors = [first, second];
    jest.mocked(serviceRequest).mockImplementation(async (_, req) => {
      const input: string[] = JSON.parse(req.body!).input;
      scope().budget.submitEmbedding(input.length, input.slice(0, req.queryCount));
      const data = [{ index: 0, embedding: vectors.shift() }];
      return { statusCode: 200, body: { json: async () => ({ data }) } } as Awaited<
        ReturnType<typeof serviceRequest>
      >;
    });
    const manager = (await SimilaritySearchManager.create(log))!;
    try {
      const batch = await withCall(() =>
        manager.searchMultiple(['saffron', 'saffron'], url, 1, { concurrency: 1 })
      );
      expect(batch.outcomes).toBeUndefined();
      expect(batch.budgets.map(b => b?.used)).toMatchObject([
        { textBytes: 7, embeddingInputs: 1 },
        { textBytes: second.length === 2 ? 7 : 0, embeddingInputs: 1 },
      ]);
      const hit = [{ text: 'evidence', score: 1 }];
      expect(batch.attempts[first[0] ? 0 : 1]).toMatchObject(hit);
      if (second.length === 1) expect(batch.attempts[1]).toBeUndefined();
      else expect(batch.attempts[first[0] ? 1 : 0]).toEqual([]);
      expect(batch.get('saffron')).toMatchObject(hit);
    } finally {
      await manager.close();
    }
  }
);

test('round 3 B3 duplicate vector spending cannot displace paid literal evidence', async () => {
  await replaceChunksForUrl(
    url,
    [
      { id: 'one', text: 'x', tokens: 1, embedding: [1, 0] },
      { id: 'two', text: 'saffron', tokens: 1, embedding: null },
    ],
    {
      embeddingConfig: { modelName: process.env.EMBEDDING_MODEL_NAME!, dimension: 2 },
      document: { content_hash: 'contract', etag: 'v1' },
    }
  );
  jest.mocked(serviceRequest).mockRejectedValueOnce(new Error('unavailable'));
  const manager = (await SimilaritySearchManager.create(log))!;
  try {
    await withCall(
      async () => {
        const batch = await manager.searchMultiple(['saffron', 'saffron'], url, 1, {
          concurrency: 1,
        });
        expect(scope().budget.used).toMatchObject({
          textBytes: 22,
          queries: 2,
          embeddingInputs: 1,
        });
        expect(batch.budgets.map(b => b?.used)).toMatchObject([
          { textBytes: 7, embeddingInputs: 0 },
          { textBytes: 7, embeddingInputs: 1 },
        ]);
        expect(batch.outcomes?.[0].results).toMatchObject([{ text: 'saffron', score: 0.5 }]);
        expect(batch.outcomes?.[1].results).toEqual([]);
        expect(batch.get('saffron')).toMatchObject([{ text: 'saffron', score: 0.5 }]);
      },
      undefined,
      { textBytes: 22, queries: 2 }
    );
  } finally {
    await manager.close();
  }
});
