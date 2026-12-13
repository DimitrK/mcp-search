import '../fixtures/publicDeployment';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { clearEnvironmentCache } from '../../src/config/environment';
import { BatchedSearchProvider } from '../../src/core/search/searchProvider';
import { createSearchProviderFromEnvironment } from '../../src/core/search/searchProviderFactory';
import { withCall, scope, onCancel, settleQueryBatch } from '../../src/core/security/budget';
import { fetchUrl } from '../../src/core/content/httpContentFetcher';
import { serviceRequest } from '../../src/core/security/fetchGuard';
import * as retrieval from '../../src/core/similarity/retrieval';
import {
  replaceChunksForUrl,
  similaritySearch,
  upsertChunks,
} from '../../src/core/vector/store/chunks';
import { promisifyAll } from '../../src/core/vector/store/connection';
import { ensureEmbeddingConfig } from '../../src/core/vector/store/meta';
import { getPool, closeGlobalPool } from '../../src/core/vector/store/pool';
import { unitVector } from '../../src/core/vector/validateVector';
import { handleWebSearch } from '../../src/handlers/webSearch';
import { handleReadFromPage } from '../../src/handlers/readFromPage';
import { createLogger } from '../../src/utils/logger';

jest.mock('../../src/core/search/searchProviderFactory');
jest.mock('../../src/core/content/httpContentFetcher');
jest.mock('../../src/core/security/fetchGuard');
jest.mock('node:timers/promises', () => ({
  ...jest.requireActual('node:timers/promises'),
  setTimeout: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
}));
jest.mock('../../src/core/content/pageProcessor', () => ({
  preparePage: async (text: string) => ({
    metadata: { title: null, sources: {} },
    extraction: { textContent: text },
    chunks: [{ id: 'doc', text, tokens: 10, sectionPath: [] }],
  }),
}));

const log = createLogger({ write() {} });
// Keep the pre-I1b baseline executable even where no paging API exists.
const { settleEvidence } = retrieval as typeof retrieval & {
  settleEvidence(
    rows: { query: string; source: string; score: number; text: string; offset?: number }[],
    capacity: { bytes: number; tokens: number }
  ): { text: string; truncated: boolean; cursor?: number }[];
};
const url = 'https://example.org/article';
const pair = ['needle', 'sibling'];
const original = process.env;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const hybrid = { method: 'hybrid', outcome: 'hybrid_match', results: [{ score: 1 }] };
const stopped = { outcome: 'not_attempted', results: [], note: 'limit_exceeded' };
let data: string;
beforeEach(async () => {
  data = await mkdtemp(join(process.cwd(), '.contract-'));
  process.env = {
    ...original,
    DATA_DIR: data,
    ALLOW_RETENTION: 'false',
    VECTOR_DB_MODE: 'inline',
    CONCURRENCY: '1',
  };
  clearEnvironmentCache();
  jest
    .mocked(fetchUrl)
    .mockImplementation(async (_, options) =>
      options?.etag
        ? { statusCode: 304, notModified: true, bodyText: '' }
        : { statusCode: 200, bodyText: pair.join(' '), etag: 'v1' }
    );
  embeddings();
});
afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await closeGlobalPool();
  process.env = original;
  clearEnvironmentCache();
  await rm(data, { recursive: true, force: true });
});

function embeddings(vector: (input: string) => number[] = () => [1, 0], stall = '', cleanup = 0) {
  jest.mocked(serviceRequest).mockImplementation(async (_, req) => {
    const input: string[] = JSON.parse(req.body!).input;
    scope().budget.submitEmbedding(input.length, input.slice(0, req.queryCount ?? 0));
    if (stall && input[0] === 'needle') await wait(350);
    if (input[0] === stall) {
      onCancel(() => wait(cleanup));
      await wait(5000);
    }
    const data = input.map((text, index) => ({ embedding: vector(text), index }));
    return { statusCode: 200, body: { json: async () => ({ data }) } } as Awaited<
      ReturnType<typeof serviceRequest>
    >;
  });
}

async function read(query: string[]) {
  return JSON.parse((await handleReadFromPage({ url, query }, log)).content[0].text);
}

async function timed<T>(run: () => Promise<T>) {
  jest.useFakeTimers();
  const task = run()
    .catch(error => ({ error: error.message }))
    .then(value => ({ ...value, returnedAt: performance.now() }));
  await jest.runAllTimersAsync();
  return await task;
}

async function web(query: string[], callMs: number, bytes = 10000, links = ['first'], pages = 8) {
  const slices: Record<string, number> = {};
  const shares: Record<string, number> = {};
  class Provider extends BatchedSearchProvider {
    readonly name = 'google' as const;
    readonly displayName = 'fixture';
    constructor() {
      super(1, log);
    }
    protected async searchSingle(q: string) {
      const { budget, end } = scope();
      slices[q] = end - performance.now();
      shares[q] = budget.remaining('textBytes');
      budget.queries(q);
      await wait(105);
      const items = links.map(link => ({
        title: q,
        link: url + '/' + q + '/' + link,
        displayLink: '',
        formattedUrl: '',
        snippet: '',
      }));
      const entry = { query: q, result: { provider: this.name, items } };
      items[0].snippet = 'x'.repeat(400 - Buffer.byteLength(JSON.stringify(entry)));
      return entry;
    }
  }
  jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(new Provider());
  jest.mocked(fetchUrl).mockImplementation(async link => {
    if (link.endsWith('/needle/late')) {
      onCancel(() => wait(400));
      await wait(5000);
    }
    return { statusCode: 200, bodyText: pair.join(' ') };
  });
  const result = await timed(() =>
    withCall(
      async () => {
        const page = await handleWebSearch({ query, enableSimilaritySearch: bytes > 700 }, log);
        return JSON.parse(page.content[0].text);
      },
      undefined,
      { callMs, textBytes: bytes, pages, concurrency: 1 }
    )
  );
  expect(result.queries).toHaveLength(query.length);
  return {
    rows: Object.fromEntries(result.queries.map((row: any) => [row.query, row])),
    warnings: result.warnings,
    slices,
    shares,
  };
}

test('C1 fixed ownership survives unused and exhausted sibling allowances', async () => {
  await withCall(
    async () => {
      const { settled } = await settleQueryBatch([...pair].reverse(), async q => {
        const b = scope().budget;
        const units = ['queries', 'embeddingInputs', 'pages', 'chunks', 'textBytes'] as const;
        const shares = units.map(key => b.remaining(key));
        for (const key of units) {
          if (q === 'needle') b.charge(key, b.remaining(key));
          else expect(() => b.charge(key, b.remaining(key) + 1)).toThrow('limit_exceeded');
        }
        return shares;
      });
      expect(settled).toMatchObject([{ value: [1, 1, 1, 1, 500] }, { value: [2, 2, 2, 2, 501] }]);
      expect(scope().budget.used).toMatchObject({
        queries: 2,
        embeddingInputs: 2,
        pages: 2,
        chunks: 2,
        textBytes: 501,
      });
    },
    undefined,
    { queries: 3, embeddingInputs: 3, pages: 3, chunks: 3, textBytes: 1001 }
  );
});

test('C2 expired crawl cannot retain the next page slot (#69)', async () => {
  for (const order of [pair, [...pair].reverse()]) {
    const { rows } = await web(order, 3000, 10000, ['first', 'late']);
    expect(rows.needle.result.items[1].error.code).toBe('timeout');
    expect(rows.sibling.result.items[0]).toMatchObject({
      retrieval: { method: 'hybrid' },
      inPageMatchingReferences: { relevantChunks: [{ score: 1 }] },
    });
  }
});

test('C2 direct ranking publishes before cancellation drains (#70)', async () => {
  embeddings(undefined, 'sibling', 400);
  const response = await timed(() =>
    withCall(
      async () => {
        const result = await read(pair);
        return { ...result, elapsed: performance.now() };
      },
      undefined,
      { callMs: 1000, concurrency: 1 }
    )
  );
  expect(response).toMatchObject({
    queries: [hybrid, { method: 'lexical', warnings: ['embedding_unavailable'] }],
  });
  expect(response.elapsed).toBeLessThan(1000);
  expect(response.returnedAt).toBeLessThanOrEqual(1000);
});

test('C3 a new rate window never dilutes an existing share (#72)', async () => {
  let last = 0;
  let share = 0;
  for (const ms of [1112, 1113, 1300, 2223, 3000]) {
    const { rows, slices, shares } = await web(pair, ms, 700);
    expect(rows.needle.result?.items[0].title).toBe('needle');
    expect(shares.needle).toBeGreaterThanOrEqual(share);
    expect(slices.needle).toBeGreaterThanOrEqual(last);
    last = slices.needle;
    share = shares.needle;
  }
});

test('C4 link permutation cannot redirect a scarce page', async () => {
  const results = [];
  for (const links of [
    ['first', 'second'],
    ['second', 'first'],
  ]) {
    const { rows } = await web(['needle'], 3000, 10000, links, 1);
    results.push(
      Object.fromEntries(
        rows.needle.result.items.map((item: any) => [
          item.link,
          item.retrieval?.method ?? item.error.code,
        ])
      )
    );
  }
  expect(results[0][url + '/needle/first']).toBe('hybrid');
  expect(results[1]).toEqual(results[0]);
});

test('C5 direct completion notification cannot revoke accepted ranking', async () => {
  const result = await timed(() =>
    withCall(
      async () => {
        const response = await handleReadFromPage({ url, query: pair }, log, {
          sendProgress: async n => {
            if (n === 100) await wait(3000);
          },
        });
        return JSON.parse(response.content[0].text);
      },
      undefined,
      { callMs: 1000 }
    )
  );
  expect(result.queries).toMatchObject([hybrid, hybrid]);
});

test('C5 provider fields and fallback warnings survive later expiry', async () => {
  embeddings(q => (q === 'needle' ? [0, 0] : [1, 0]));
  const { rows, warnings } = await web(pair, 3000, 10000, ['first', 'late']);
  expect(rows.needle.result.items).toMatchObject([
    { title: 'needle', retrieval: { method: 'lexical' }, warnings: ['embedding_unavailable'] },
    { error: { code: 'timeout' } },
  ]);
  expect(warnings).toEqual(['embedding_unavailable']);
});

const vectors = [
  {
    doc: [5, 7],
    query: [5, 7],
    threshold: 1,
    score: 1,
    stored: '07cc143fd650503f',
    bound: '07cc143fd650503f',
  },
  {
    doc: [4, 3],
    query: [1, 0],
    threshold: 0.8,
    score: 0.7999999928474427,
    stored: 'cdcc4c3f9a99193f',
    bound: '0000803f00000000',
  },
  {
    doc: [3, 5, 8],
    query: [8, -3, 5],
    threshold: 0.5,
    score: 0.5,
    stored: 'd0289b3eae4c013f16e14e3f',
    bound: '16e14e3fd0289bbeae4c013f',
  },
];
const hex = (values: number[]) => Buffer.from(Float32Array.from(values).buffer).toString('hex');
describe.each(['fresh', '304', 'transient'])('C6 %s', route => {
  test('cosine is reported directly even when subtracting distance loses a bit', async () => {
    process.env.ALLOW_RETENTION = String(route !== 'transient');
    process.env.SIMILARITY_THRESHOLD = '0.3';
    clearEnvironmentCache();
    embeddings(text => (text === 'synonym' ? [-1, 1] : [1, 2]));
    if (route === '304') await read(['warm']);
    const result = await read(['synonym']);
    expect(result.queries[0].results[0].score).toBe(0.31622776601683794);
  });
  test.each(vectors)(
    'bound unit bytes and exact threshold $threshold (#56)',
    async ({ doc, query, threshold, score, stored, bound }) => {
      process.env.ALLOW_RETENTION = String(route !== 'transient');
      process.env.SIMILARITY_THRESHOLD = String(threshold);
      clearEnvironmentCache();
      embeddings(text => (text === 'synonym' ? query : doc));
      expect(hex(unitVector(doc))).toBe(stored);
      expect(hex(unitVector(query))).toBe(bound);
      if (route === '304') await read(['warm']);
      const result = await read(['synonym']);
      expect(result.queries[0]).toMatchObject(
        score >= threshold
          ? { outcome: 'semantic_match', results: [{ score }] }
          : { outcome: 'no_match', results: [] }
      );
      if (route !== 'transient') {
        const pool = await getPool();
        const columns = doc.map((_, i) => 'embedding[' + (i + 1) + '] AS x' + i).join(',');
        const [row] = await pool.withConnection(conn =>
          promisifyAll<Record<string, number>>(conn, 'SELECT ' + columns + ' FROM chunks')
        );
        expect(hex(Object.values(row))).toBe(stored);
        expect((await similaritySearch(url, query, 1))[0].score).toBe(score);
      }
    }
  );
});

test('C6 insertion and ranking carry the vector outside SQL (#56)', async () => {
  process.env.ALLOW_RETENTION = 'true';
  clearEnvironmentCache();
  const pool = await getPool();
  const lease = await pool.acquire();
  const writes = jest.spyOn(lease, 'run');
  const reads = jest.spyOn(lease, 'all');
  pool.release(lease);
  const { doc, query, stored, bound } = vectors[2];
  await replaceChunksForUrl(url, [{ id: 'one', text: 'article', tokens: 2, embedding: doc }], {
    embeddingConfig: { modelName: 'model', dimension: 3 },
  });
  await similaritySearch(url, query, 1);
  for (const [calls, pattern, expected] of [
    [writes.mock.calls, /INSERT INTO chunks/i, stored],
    [reads.mock.calls, /AS score/i, bound],
  ] as const) {
    const statement = calls.find(([sql]) => pattern.test(sql))!;
    expect(statement[0]).not.toMatch(/\[[-0-9.]+,/);
    const operand = statement.find(Array.isArray) as unknown as number[];
    expect(hex(operand)).toEqual(expected);
  }
});

test.each(['inline', 'thread', 'process'])(
  'C6 %s unconfigured rows persist without ranking (#63)',
  async mode => {
    Object.assign(process.env, {
      ALLOW_RETENTION: 'true',
      VECTOR_DB_MODE: mode,
      VECTOR_DB_WORKER_PATH: join(process.cwd(), 'src/core/vector/store/worker/db-worker.js'),
    });
    clearEnvironmentCache();
    await ensureEmbeddingConfig('model', 3);
    const row = { id: 'keep', text: 'article', tokens: 2, embedding: [3, 5, 8] };
    await replaceChunksForUrl(url, [row]);
    await ensureEmbeddingConfig('model', 3);
    expect(
      await (await getPool()).withConnection(c => promisifyAll(c, 'SELECT id FROM chunks'))
    ).toEqual([{ id: 'keep' }]);
    expect(await similaritySearch(url, row.embedding, 1)).toEqual([]);
    await replaceChunksForUrl(url, [row], {
      embeddingConfig: { modelName: 'model', dimension: 3 },
    });
    expect(await similaritySearch(url, [8, -3, 5], 1)).toMatchObject([{ score: 0.5 }]);
  }
);

test('C6 storage documentation names the installed format (#73)', async () => {
  expect(await readFile('README.md', 'utf8')).toContain('`unit-v2`');
});

test('C6 bound batches preserve zero-leading directions and nullable paths across row 100', async () => {
  process.env.ALLOW_RETENTION = 'true';
  clearEnvironmentCache();
  await ensureEmbeddingConfig('model', 3);
  const rows = Array.from({ length: 150 }, (_, i) => ({
    id: String(i),
    url,
    text: String(i),
    tokens: 1,
    section_path: i % 2 ? 'section' : undefined,
    embedding: [0, 5, 7],
  }));
  await upsertChunks(rows);
  const result = await (
    await getPool()
  ).withConnection(c =>
    promisifyAll(
      c,
      'SELECT section_path, embedding[1] AS x, embedding[2] AS y, embedding[3] AS z FROM chunks ORDER BY id::INTEGER'
    )
  );
  expect(result).toEqual(
    rows.map(row => ({
      section_path: row.section_path ?? null,
      x: 0,
      y: 0.5812382102012634,
      z: 0.8137334585189819,
    }))
  );
});

test.each([56, 59, 60, 61, 62, 543, 6001, 20261213])(
  'C9 configured 304 output shares seed %i (#65, #67)',
  async seed => {
    Object.assign(process.env, { ALLOW_RETENTION: 'true', CONCURRENCY: String(1 + (seed % 2)) });
    clearEnvironmentCache();
    const small = 'sibling'.padEnd(90 + (seed % 10), 'b');
    await replaceChunksForUrl(
      url,
      [
        { id: 'large', text: 'a'.repeat(420), tokens: 120, embedding: [1, 0] },
        { id: 'small', text: small, tokens: 120, embedding: [0, 1] },
      ],
      {
        document: { content_hash: 'contract', etag: 'v1' },
        embeddingConfig: { modelName: process.env.EMBEDDING_MODEL_NAME!, dimension: 2 },
      }
    );
    const expected = { ...hybrid, query: 'sibling', results: [{ text: small, score: 1 }] };
    for (const order of [
      ['other', 'sibling'],
      ['sibling', 'other'],
    ]) {
      for (const fail of [true, false]) {
        embeddings(q => (q === 'sibling' ? [0, 1] : fail ? [0, 0] : [1, 0]));
        await withCall(
          async () => {
            const page = await read(order);
            const sibling = page.queries[order.indexOf('sibling')];
            expect(sibling).toMatchObject(expected);
            expect(sibling.warnings).toBeUndefined();
            expect(scope().budget.used.textBytes).toBe(420 + 2 * small.length + (fail ? 7 : 14));
            expect(page.queries[order.indexOf('other')]).toMatchObject(
              fail
                ? { method: 'lexical', warnings: ['embedding_unavailable'] }
                : { note: 'limit_exceeded', results: [] }
            );
          },
          undefined,
          { textBytes: 1000 }
        );
      }
    }
  }
);

async function cached(text: string) {
  process.env.ALLOW_RETENTION = 'true';
  clearEnvironmentCache();
  await replaceChunksForUrl(url, [{ id: 'one', text, tokens: 10, embedding: [1, 0] }], {
    embeddingConfig: { modelName: process.env.EMBEDDING_MODEL_NAME!, dimension: 2 },
    document: { content_hash: 'contract', etag: 'v1' },
  });
}
test.each(['fresh', '304', 'transient'])(
  'C7 %s last submission follows the same occurrence (#71)',
  async route => {
    if (route === '304') await cached(pair.join(' '));
    if (route === 'fresh') {
      process.env.ALLOW_RETENTION = 'true';
      clearEnvironmentCache();
    }
    for (const order of [pair, [...pair].reverse()]) {
      const result = await withCall(async () => {
        scope().budget.charge('queries', 3);
        const page = await read(order);
        expect(scope().budget.used.queries).toBe(4);
        return page;
      });
      expect(result.queries.map((e: any) => e.query)).toEqual(order);
      expect(result.queries[order.indexOf('needle')]).toMatchObject(hybrid);
      expect(result.queries[order.indexOf('sibling')]).toMatchObject(stopped);
    }
  }
);

test('C7 direct ranking preserves the position of an unfunded occurrence', async () => {
  await withCall(async () => {
    scope().budget.charge('queries', 3);
    const batch = await retrieval.settleQueries(['sibling', 'needle'], async query => {
      scope().budget.queries(query);
      return query;
    });
    expect(batch.attempts).toEqual([undefined, 'needle']);
    expect(scope().budget.used.queries).toBe(4);
  });
});

test('C8 continuation advances by delivered UTF-8 bytes or emits no cursor', async () => {
  const page = async (offset: number, bytes: number) =>
    withCall(async () =>
      settleEvidence([{ query: 'needle', source: url, score: 1, text: 'π😀abc', offset }], {
        bytes,
        tokens: 100,
      })
    );
  expect(await page(0, 2)).toMatchObject([{ text: 'π', cursor: 2, truncated: true }]);
  expect(await page(2, 4)).toMatchObject([{ text: '😀', cursor: 6, truncated: true }]);
  expect((await page(2, 3))[0]).toEqual({ text: '', truncated: true });
  expect((await page(6, 3))[0]).toEqual({ text: 'abc', truncated: false });
});

test('C7 continuation charges the same last submission and returned text', async () => {
  for (const order of [pair, [...pair].reverse()]) {
    await withCall(async () => {
      scope().budget.charge('queries', 3);
      const output = settleEvidence(
        order.map(query => ({
          query,
          source: url,
          score: 1,
          text: 'aπ',
          offset: 1,
        })),
        { bytes: 10, tokens: 10 }
      );
      expect(output[order.indexOf('needle')].text).toBe('π');
      expect(output[order.indexOf('sibling')]).toMatchObject({ text: '', truncated: true });
      expect(scope().budget.used).toMatchObject({ queries: 4, textBytes: 2 });
    });
  }
});

test('§9 direct 304 duplicates share one source cap and mark truncation', async () => {
  await cached('needle sibling '.repeat(300));
  const { queries } = await read(pair);
  expect(queries.map((row: any) => row.results[0].text.length)).toEqual([2800, 400]);
  expect(queries.map((row: any) => row.note)).toEqual(['truncated', 'truncated']);
});

test('C6 a new unconfigured write revokes the previous model even at the same width and hash', async () => {
  await cached('needle');
  await replaceChunksForUrl(url, [{ id: 'one', text: 'other', tokens: 10, embedding: [1, 0] }], {
    document: { content_hash: 'contract', etag: 'v1' },
  });
  expect(await similaritySearch(url, [1, 0], 1)).toEqual([]);
});

test('C9 one funded success cannot replace both occurrences with a limit error (#65)', async () => {
  await cached('needle'.padEnd(420, 'a'));
  const result = await withCall(() => read(pair), undefined, { queries: 1, textBytes: 700 });
  expect(result.queries).toMatchObject([
    { ...hybrid, results: [], note: 'limit_exceeded' },
    stopped,
  ]);
});

test('§9 rank after floors, cap duplicate sources and ignore display cost', async () => {
  const rows = [
    { query: 'b', source: url, text: 'b'.repeat(4000), score: 0.64 },
    { query: 'a', source: url, text: 'a'.repeat(4000), score: 0.96 },
  ];
  const allocate = async (items: typeof rows) =>
    withCall(async () => settleEvidence(items, { bytes: 24000, tokens: 2400 }));
  const output = await allocate(rows);
  expect(output.map(row => row.text.length)).toEqual([400, 2800]);
  expect(output.every(row => row.truncated)).toBe(true);
  expect(await allocate(rows.map(row => ({ ...row, title: 'z'.repeat(30000) })))).toEqual(output);
  expect(await allocate([...rows].reverse())).toEqual([...output].reverse());
});
test('§9 short evidence is never padded and escaped text fits remaining capacity', async () => {
  const rows = [
    { query: 'a', source: url, text: 'π', score: 1 },
    { query: 'b', source: url, text: '"'.repeat(300), score: 0.8 },
  ];
  const output = await withCall(async () => settleEvidence(rows, { bytes: 8, tokens: 2000 }));
  expect(output.map(row => row.text)).toEqual(['π', '"""']);
});
