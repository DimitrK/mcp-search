import '../fixtures/publicDeployment';
import type { SearchPayload } from '../../src/mcp/results/contract';
import * as pages from '../../src/mcp/results/pages';
import * as selection from '../../src/mcp/results/search';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { clearEnvironmentCache } from '../../src/config/environment';
import { ControlError, HttpStatusError } from '../../src/core/errors';
import { BatchedSearchProvider } from '../../src/core/search/searchProvider';
import { createSearchProviderFromEnvironment } from '../../src/core/search/searchProviderFactory';
import {
  withCall,
  withPage,
  withRequest,
  scope,
  onCancel,
  settleQueryBatch,
} from '../../src/core/security/budget';
import { fetchUrl } from '../../src/core/content/httpContentFetcher';
import { serviceRequest } from '../../src/core/security/fetchGuard';
import { SimilaritySearchManager } from '../../src/core/similarity/similaritySearchManager';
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
  jest.clearAllMocks();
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

async function read(query: string[], forceRefresh = false) {
  const body = JSON.parse(
    (await handleReadFromPage({ url, query, forceRefresh }, log)).content[0].text
  );
  return body.payload ?? body;
}

// Check the exact per-owner allocation before the envelope prices both MCP
// representations. Also require the public response to carry the same ordered
// evidence, clipped only at the delivery boundary.
async function settledRead(query: string[]) {
  const deliver = jest.spyOn(pages, 'readPage');
  try {
    const wire = await read(query);
    const settled = deliver.mock.calls.at(-1)![0].payload;
    expect(wire.queries).toHaveLength(settled.queries.length);
    for (const [i, entry] of settled.queries.entries()) {
      const actual = wire.queries[i];
      expect(actual).toEqual({ ...entry, results: actual.results });
      expect(actual.results).toHaveLength(entry.results.length);
      for (const [j, c] of entry.results.entries()) {
        const sent = actual.results[j];
        expect(sent.text.length).toBeGreaterThan(0);
        expect(sent).toEqual({ ...c, text: c.text.slice(0, sent.text.length) });
      }
    }
    return { ...settled, published: wire.queries };
  } finally {
    deliver.mockRestore();
  }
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
        return JSON.parse(page.content[0].text).payload;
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
        return JSON.parse(response.content[0].text).payload;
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

test.each(['inline', 'thread', 'process'])(
  'C6 %s unconfigured 304 has no semantic verdict (#74)',
  async mode => {
    Object.assign(process.env, {
      VECTOR_DB_MODE: mode,
      VECTOR_DB_WORKER_PATH: join(process.cwd(), 'src/core/vector/store/worker/db-worker.js'),
    });
    await cached('needle');
    await replaceChunksForUrl(url, [{ id: 'one', text: 'needle', tokens: 1, embedding: [1, 0] }], {
      document: { content_hash: 'contract', etag: 'v1' },
    });
    for (const order of [['needle', 'absent'], ['absent', 'needle'], ['absent']]) {
      const page = await read(order);
      expect(page.warnings).toContain('embedding_unavailable');
      expect(page.note).not.toContain('no_relevant_content');
      for (const entry of page.queries) {
        expect(entry).toMatchObject({ method: 'lexical', warnings: ['embedding_unavailable'] });
        if (entry.query === 'needle')
          expect(entry).toMatchObject({ outcome: 'lexical_match', results: [{ score: 0.5 }] });
        else {
          expect(entry.results).toEqual([]);
          expect(entry.outcome).not.toBe('no_match');
        }
      }
    }
    expect(serviceRequest).not.toHaveBeenCalled();
  }
);

test.each(['inline', 'thread', 'process'])(
  'C7 %s direct unconfigured search pays for lexical outcomes in either order (#87)',
  async mode => {
    Object.assign(process.env, {
      VECTOR_DB_MODE: mode,
      VECTOR_DB_WORKER_PATH: join(process.cwd(), 'src/core/vector/store/worker/db-worker.js'),
    });
    await cached('needle');
    await replaceChunksForUrl(url, [{ id: 'one', text: 'needle', tokens: 1, embedding: [1, 0] }], {
      document: { content_hash: 'contract', etag: 'v1' },
    });
    const manager = (await SimilaritySearchManager.create(log))!;
    try {
      for (const order of [
        ['needle', 'absent'],
        ['absent', 'needle'],
      ]) {
        await withCall(async () => {
          const batch = await manager.searchMultiple(order, url, 1);
          expect(batch.attempts).toStrictEqual([undefined, undefined]);
          expect(batch.get('needle')).toMatchObject([{ text: 'needle', score: 0.5 }]);
          expect(batch.get('absent')).toEqual([]);
          expect(batch).toMatchObject({
            warnings: ['embedding_unavailable'],
            outcomes: order.map(query => ({
              query,
              method: 'lexical',
              warnings: ['embedding_unavailable'],
              ...(query === 'needle'
                ? { outcome: 'lexical_match', results: [{ text: 'needle', score: 0.5 }] }
                : { outcome: 'not_attempted', note: 'embedding_unavailable', results: [] }),
            })),
          });
          expect(batch.budgets.map(owner => owner?.used.queries)).toEqual([1, 1]);
          expect(scope().budget.used).toMatchObject({
            queries: 2,
            embeddingInputs: 0,
            chunks: 1,
            textBytes: 12,
          });
        });
      }
      expect(serviceRequest).not.toHaveBeenCalled();
    } finally {
      await manager.close();
    }
  }
);

test.each([1, 2])(
  'C2 concurrent direct searches respect %i transport slots (#75)',
  async concurrency => {
    process.env.CONCURRENCY = String(concurrency);
    clearEnvironmentCache();
    let active = 0,
      peak = 0;
    await withCall(async () => {
      const attempts = await Promise.all(
        ['a', 'b', 'c'].map(q =>
          retrieval.settleQueries([q], async query => {
            const { budget } = scope();
            return budget.slot(async () => {
              budget.queries(query);
              peak = Math.max(peak, ++active);
              await wait(15);
              active--;
              return query;
            });
          })
        )
      );
      expect(peak).toBe(concurrency);
      expect(attempts.flatMap(batch => batch.attempts).filter(Boolean)).toHaveLength(concurrency);
      expect(scope().budget.used.queries).toBe(concurrency);
    });
  }
);

test.each([false, true])(
  'C2 expired same-URL owner releases before cleanup, retained=%s (#76)',
  async retain => {
    process.env.ALLOW_RETENTION = String(retain);
    clearEnvironmentCache();
    for (const order of [pair, [...pair].reverse()]) {
      const starts: number[] = [];
      jest.mocked(fetchUrl).mockImplementation(async () => {
        starts.push(performance.now());
        if (starts.length === 1) {
          onCancel(() => wait(400));
          await scope().budget.slot(() => wait(5000));
        } else {
          await scope().budget.slot(() => wait(10));
        }
        throw new Error('fixture complete');
      });
      const output = await timed(() =>
        withCall(
          async () => {
            const { settled } = await settleQueryBatch(order, async q => read([q]));
            return { settled };
          },
          undefined,
          { callMs: 1000, concurrency: 1 }
        )
      );
      expect(starts).toEqual([0, 450]);
      if ('error' in output) throw new Error(output.error);
      expect(output.settled[1]).toMatchObject({
        status: 'fulfilled',
        value: { error: { code: expect.not.stringMatching(/timeout|limit_exceeded/) } },
      });
    }
  }
);

test.each([
  [1, false],
  [2, false],
  [1, true],
  [2, true],
] as const)(
  'C2 independent page allowances respect concurrency %i, enclosing page=%s (#88)',
  async (concurrency, nested) => {
    process.env.CONCURRENCY = String(concurrency);
    clearEnvironmentCache();
    const run = async () => {
      let active = 0;
      let peak = 0;
      const batches = await Promise.all(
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
      expect(peak).toBe(concurrency);
      const results = batches.flatMap(batch => batch.settled);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(concurrency);
      for (const result of results)
        if (result.status === 'rejected') expect(result.reason.message).toBe('limit_exceeded');
    };
    await withCall(() => (nested ? withPage(run) : run()));
  }
);

test('C2 page-scoped settlement owns its page slot independently', async () => {
  await withCall(
    () =>
      withPage(async () => {
        const result = await settleQueryBatch(pair, async q => withPage(async () => q));
        expect(result.settled).toMatchObject([{ value: 'needle' }, { value: 'sibling' }]);
      }),
    undefined,
    { concurrency: 1 }
  );
});

test('C2 shared document expiry preserves lexical time and charges the submitted input (#77)', async () => {
  for (const order of [pair, [...pair].reverse()]) {
    const submitted: number[] = [];
    jest.mocked(serviceRequest).mockImplementation(async (_, req, _op, timeout) =>
      withRequest(async () => {
        const input = JSON.parse(req.body!).input;
        scope().budget.submitEmbedding(input.length, []);
        submitted.push(scope().budget.used.embeddingInputs);
        onCancel(() => wait(400));
        await wait(5000);
        throw new Error('expired');
      }, timeout)
    );
    const page = await timed(() =>
      withCall(
        async () => {
          const response = await read(order);
          return {
            ...response,
            elapsed: performance.now(),
            inputs: scope().budget.used.embeddingInputs,
          };
        },
        undefined,
        { callMs: 1000 }
      )
    );
    expect(submitted).toEqual([1]);
    expect(page.queries).toMatchObject(
      order.map(query => ({ query, method: 'lexical', warnings: ['embedding_unavailable'] }))
    );
    expect(page.inputs).toBe(1);
    expect(page.elapsed).toBeLessThan(1000);
    expect(page.returnedAt).toBeLessThanOrEqual(1000);
  }
});

class FixtureProvider extends BatchedSearchProvider {
  readonly name = 'google' as const;
  readonly displayName = 'fixture';
  constructor(private links: string[] = []) {
    super(4, log);
  }
  protected async searchSingle(query: string) {
    scope().budget.queries(query);
    const items = this.links.map(link => ({
      title: query,
      link,
      displayLink: '',
      formattedUrl: '',
      snippet: '',
    }));
    return { query, result: { provider: this.name, items } };
  }
}

test.each(['web', 'provider', 'manager'])(
  'C9 %s settles two occurrences with one submission (#78)',
  async route => {
    if (route === 'manager') await cached(pair.join(' '));
    for (const order of [pair, [...pair].reverse()]) {
      const provider = new FixtureProvider();
      jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(provider);
      await withCall(
        async () => {
          if (route === 'manager') {
            const manager = (await SimilaritySearchManager.create(log))!;
            try {
              const result = await manager.searchMultiple(order, url, 1);
              expect(result.attempts[order.indexOf('needle')]).toMatchObject([{ score: 1 }]);
              expect(result.attempts[order.indexOf('sibling')]).toBeUndefined();
            } finally {
              await manager.close();
            }
          } else {
            const response =
              route === 'web'
                ? JSON.parse((await handleWebSearch({ query: order }, log)).content[0].text).payload
                : await provider.search(order);
            expect(response).toHaveProperty('queries');
            expect(response.queries).toMatchObject(
              order.map(query =>
                query === 'needle'
                  ? { query, result: { provider: 'google' } }
                  : { query, error: { code: 'limit_exceeded' } }
              )
            );
          }
          expect(scope().budget.used.queries).toBe(1);
        },
        undefined,
        { queries: 1 }
      );
    }
  }
);

test.each([1, 2])(
  'C7 failed transient embedding charges each of %i lexical queries once (#79)',
  async count => {
    for (const order of [pair, [...pair].reverse()]) {
      const queries = order.slice(0, count);
      embeddings(() => [0, 0]);
      await withCall(async () => {
        const page = await read(queries);
        expect(page.queries).toMatchObject(
          queries.map(query => ({ query, method: 'lexical', warnings: ['embedding_unavailable'] }))
        );
        expect(scope().budget.used.queries).toBe(count);
        expect(scope().budget.used.embeddingInputs).toBe(count === 1 ? 2 : 1);
      });
    }
  }
);

test.each(['\u0001', '"', '漢'])(
  '§9 web serialized evidence includes framing and escapes %j (#80)',
  async point => {
    const links = [url + '/a', url + '/b', url + '/c'];
    jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(new FixtureProvider(links));
    jest
      .mocked(fetchUrl)
      .mockResolvedValue({ statusCode: 200, bodyText: 'needle' + point.repeat(5000) });
    // Price both stages. A second wire limit must not mask over-allocation
    // of escaped evidence in the settled query.
    let settled = '';
    const select = selection.selectSearch;
    jest.spyOn(selection, 'selectSearch').mockImplementation((plan, links, options) => {
      const [entry] = plan.payload.queries;
      settled = JSON.stringify({
        ...plan.payload,
        queries: [
          {
            ...entry,
            result: { ...entry.result, items: links.map(link => link.item) },
          },
        ],
      });
      return select(plan, links, options);
    });
    const serialized = (await handleWebSearch({ query: 'needle' }, log)).content[0].text;
    expect(settled.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(settled)).toBeLessThanOrEqual(24576);
    expect(Math.ceil(settled.length / 4)).toBeLessThanOrEqual(2000);
    const items = JSON.parse(serialized).payload.queries[0].result.items;
    expect(items).toHaveLength(3);
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(24576);
    expect(Math.ceil(serialized.length / 4)).toBeLessThanOrEqual(2000);
    expect(items.every((item: any) => item.truncated)).toBe(true);
    for (const item of items) {
      const text = item.inPageMatchingReferences.relevantChunks[0].text;
      expect(text.startsWith('needle')).toBe(true);
      expect(text.length).toBeLessThanOrEqual(3200);
    }
  }
);

test('C7 direct owner positions include unfunded occurrences (#86)', async () => {
  for (const order of [pair, [...pair].reverse()]) {
    await withCall(
      async () => {
        const batch = await retrieval.settleQueries(order, async query => {
          scope().budget.queries(query);
          return query;
        });
        expect(batch.budgets).toHaveLength(2);
        expect(batch.budgets[order.indexOf('sibling')]).toBeUndefined();
        expect(batch.budgets[order.indexOf('needle')]?.used.queries).toBe(1);
      },
      undefined,
      { queries: 1 }
    );
  }
});

test('C7 direct output charges only admitted UTF-8 bytes to the ranking owners (#81)', async () => {
  const text = 'needle sibling '.repeat(300);
  await cached(text);
  for (const order of [pair, [...pair].reverse()]) {
    await withCall(async () => {
      const page = await settledRead(order);
      expect(page.queries[order.indexOf('needle')].results[0].text).toHaveLength(2800);
      expect(page.queries[order.indexOf('sibling')].results[0].text).toHaveLength(400);
      expect(scope().budget.used.textBytes).toBe(4500 + 14 + 3200);
    });
  }
});
test('C7 web charges delivered evidence once after truncation (#81)', async () => {
  const provider = new FixtureProvider([url]);
  jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(provider);
  jest.mocked(fetchUrl).mockResolvedValue({ statusCode: 200, bodyText: 'needle'.repeat(800) });
  const deliver = jest.spyOn(selection, 'selectSearch');
  const entry = await provider.search('needle');
  const cost = Buffer.byteLength(JSON.stringify(entry.queries[0]));
  await withCall(async () => {
    const page = JSON.parse(
      (await handleWebSearch({ query: 'needle' }, log)).content[0].text
    ).payload;
    const settled =
      deliver.mock.calls[0][1][0].item.inPageMatchingReferences!.relevantChunks[0].text;
    expect(settled).toHaveLength(3200);
    const sent = page.queries[0].result.items[0].inPageMatchingReferences.relevantChunks[0].text;
    expect(sent.length).toBeGreaterThan(0);
    expect(sent).toBe(settled.slice(0, sent.length));
    expect(scope().budget.used.textBytes).toBe(cost + 13 + 3200);
  });
});

test.each(['needle', 'sibling'])(
  'C1 delivered text stays with its owner when %s fails (#82)',
  async failed => {
    await cached('x'.repeat(4500));
    const other = pair.find(q => q !== failed)!;
    for (const order of [pair, [...pair].reverse()]) {
      embeddings();
      const control = await settledRead(order);
      embeddings(q => (q === failed ? [0, 0] : [1, 0]));
      const degraded = await settledRead(order);
      expect(degraded.queries[order.indexOf(failed)].warnings).toContain('embedding_unavailable');
      const before = control.queries[order.indexOf(other)];
      expect(before.results[0].text).toHaveLength(other === 'needle' ? 2800 : 400);
      expect(degraded.queries[order.indexOf(other)]).toEqual(before);
      expect(degraded.published[order.indexOf(other)]).toEqual(
        control.published[order.indexOf(other)]
      );
    }
  }
);

// The large provider snippet leaves room for a hybrid hit, but the
// lexical fallback's warning pushes that entry over its settlement share.
function checkEmbeddingEntry(
  entry: SearchPayload['queries'][number],
  { isDegraded }: { isDegraded: boolean }
) {
  if (isDegraded) {
    expect(entry.result).toMatchObject({ truncated: true, items: [] });
  } else {
    expect(entry.result?.items[0]).toMatchObject({
      retrieval: { method: 'hybrid', outcome: 'hybrid_match' },
      inPageMatchingReferences: { relevantChunks: [{ score: 1 }] },
    });
    expect(entry.result?.items[0].warnings).toBeUndefined();
  }
}

describe.each([pair, [...pair].reverse()])('C1 public pricing, %s then %s', (first, second) => {
  const order = [first, second];
  test.each([
    { mode: 'zero', target: 'needle', resultTokens: 2000 },
    { mode: 'error', target: 'needle', resultTokens: 2000 },
    { mode: 'dimension', target: 'needle', resultTokens: 2000 },
    { mode: 'zero', target: 'sibling', resultTokens: 2000 },
    { mode: '503', target: 'needle', resultTokens: 2000 },
    { mode: '503', target: 'needle', resultTokens: 768 },
    { mode: 'timeout', target: 'needle', resultTokens: 2000 },
    { mode: 'withheld', target: 'needle', resultTokens: 2000 },
  ])('$target keeps its bytes after $mode at $resultTokens', async ({ mode, target, resultTokens }) => {
    const isEmbedding = ['zero', 'error', 'dimension'].includes(mode);
    const isDistinct = mode === 'withheld' || (isEmbedding && target === 'needle');
    const text = isEmbedding || resultTokens === 768
      ? 'needle sibling '.repeat(resultTokens === 768 ? 300 : 400)
      : '"'.repeat(6000);
    const select = jest.spyOn(selection, 'selectSearch');
    const row = async ({ isDegraded }: { isDegraded: boolean }) => {
      class Provider extends FixtureProvider {
        protected async searchSingle(q: string) {
          const entry = await super.searchSingle(q);
          if (q !== target) {
            if (isDegraded && mode === '503') throw new HttpStatusError(503);
            if (isDegraded && mode === 'timeout') await wait(5000);
            if (isDistinct) entry.result.items[0].link = url + '/other';
            if (isEmbedding) entry.result.items[0].snippet = 's'.repeat(3480);
          }
          return entry;
        }
      }
      jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(new Provider([url]));
      jest.mocked(fetchUrl).mockImplementation(async link => {
        if (isDegraded && mode === 'withheld' && link.endsWith('/other'))
          throw new ControlError('inspection_failed');
        return { statusCode: 200, bodyText: text };
      });
      const affected = order.find(q => q !== target)!;
      embeddings(q => {
        if (isDegraded && q === affected) {
          if (mode === 'zero') return [0, 0];
          if (mode === 'error') throw new Error('embedding unavailable');
          if (mode === 'dimension') return [1, 0, 0];
        }
        return [1, 0];
      });
      select.mockClear();
      const run = await timed(() =>
        withCall(
          async () => ({ reply: await handleWebSearch({ query: order }, log) }),
          undefined,
          { resultTokens, callMs: 3000, concurrency: 1 }
        )
      );
      jest.useRealTimers();
      const reply = (run as { reply: Awaited<ReturnType<typeof handleWebSearch>> }).reply;
      const body = JSON.parse(reply.content[0].text);
      expect(body).toEqual(reply.structuredContent);
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(4 * resultTokens);
      const entries = body.payload.queries;
      const other = entries[order.indexOf(affected)];
      if (isEmbedding) checkEmbeddingEntry(other, { isDegraded });
      if (isDegraded && isEmbedding) expect(body.payload.warnings).toContain('embedding_unavailable');
      if (isDegraded && mode === '503') expect(other.error.code).toBe('http_error');
      if (isDegraded && mode === 'timeout') expect(other.error.code).toBe('timeout');
      if (isDegraded && mode === 'withheld') {
        expect(body.delivery.conditions).toContain('withheld');
        expect(other.result.items).toHaveLength(0);
      }
      const index = order.indexOf(target);
      const settled = select.mock.calls[0][1].find(c => c.group === index)!.item
        .inPageMatchingReferences!.relevantChunks[0].text;
      const delivered = entries[index].result.items[0]?.inPageMatchingReferences?.relevantChunks[0]?.text ?? '';
      return { settled, bytes: Buffer.from(delivered, 'utf8') };
    };
    const control = await row({ isDegraded: false });
    const degraded = await row({ isDegraded: true });
    expect(control.bytes.length).toBeGreaterThan(0);
    expect(degraded.settled).toBe(control.settled);
    expect(degraded.bytes.length).toBe(control.bytes.length);
    expect(degraded.bytes.equals(control.bytes)).toBe(true);
  });
});

describe.each(['read', 'search', 'minimal'])('published %s evidence', mode => {
  test.each([
    { lexical: false, resultTokens: 2000 },
    { lexical: true, resultTokens: 2000 },
    { lexical: false, resultTokens: 768 },
    { lexical: true, resultTokens: 768 },
  ])(
    'survives sibling failure and quarantine, lexical=$lexical, tokens=$resultTokens',
    async ({ lexical, resultTokens }) => {
      const read = mode === 'read';
      const part = lexical ? 'needle sibling ' : read ? 'x' : '"';
      const text = part.repeat((read || resultTokens === 768 ? 4500 : 6000) / part.length);
      if (read) await cached(text);
      else jest.mocked(fetchUrl).mockResolvedValue({ statusCode: 200, bodyText: text });
      let expected: string[] | undefined;
      for (const order of [pair, [...pair].reverse()]) {
        const row = async (failure?: 'failed' | 'quarantined') => {
          if (!read)
            jest
              .mocked(createSearchProviderFromEnvironment)
              .mockReturnValue(new FixtureProvider([url]));
          embeddings(q => {
            if (q !== 'sibling' || !failure) return [1, 0];
            if (failure === 'failed') throw new Error('embedding unavailable');
            // A successful HTTP response with a zero vector is rejected by validateVector.
            return [0, 0];
          });
          const response = await withCall(
            () =>
              read
                ? handleReadFromPage({ url, query: order }, log)
                : handleWebSearch({ query: order, minimal: mode === 'minimal' }, log),
            undefined,
            { resultTokens }
          );
          const body = JSON.parse(response.content[0].text);
          expect(body).toEqual(response.structuredContent);
          expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(4 * resultTokens);
          const item = (query: string) => {
            const entry = body.payload.queries[order.indexOf(query)];
            return read ? entry : entry.result.items[0];
          };
          const other = item('sibling');
          expect((read ? other : other.retrieval).outcome).toBe(
            failure
              ? lexical
                ? 'lexical_match'
                : 'no_match'
              : lexical
                ? 'hybrid_match'
                : 'semantic_match'
          );
          if (failure) expect(other.warnings).toContain('embedding_unavailable');
          else expect(other.warnings).toBeUndefined();
          const owner = item('needle');
          expect((read ? owner : owner.retrieval).outcome).toBe(
            lexical ? 'hybrid_match' : 'semantic_match'
          );
          const chunks = read ? owner.results : owner.inPageMatchingReferences.relevantChunks;
          return chunks.map((chunk: { text: string }) => chunk.text);
        };
        const control = await row();
        const failed = await row('failed');
        const quarantined = await row('quarantined');
        expected ??= control;
        expect(control).toEqual(expected);
        expect(control[0].length).toBeGreaterThan(0);
        if (lexical && resultTokens === 768) expect(control[0]).toHaveLength(read ? 144 : 46);
        expect(failed).toEqual(control);
        expect(quarantined).toEqual(control);
      }
    }
  );
});

test('C1 web delivered escaped text is independent of sibling failure (#82)', async () => {
  for (const order of [pair, [...pair].reverse()]) {
    const get = async (fail: boolean) => {
      jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(new FixtureProvider([url]));
      jest.mocked(fetchUrl).mockResolvedValue({ statusCode: 200, bodyText: '"'.repeat(6000) });
      embeddings(q => (fail && q === 'needle' ? [0, 0] : [1, 0]));
      const page = JSON.parse(
        (await handleWebSearch({ query: order }, log)).content[0].text
      ).payload;
      return page.queries[order.indexOf('sibling')].result.items[0].inPageMatchingReferences
        .relevantChunks[0].text;
    };
    const control = await get(false);
    expect(control.length).toBeGreaterThan(0);
    expect((await get(true)).length).toBe(control.length);
  }
});

test.each([
  ['é', 'e\u0301'],
  ['z', 'a'],
])('C4 evidence ties use code units for %s and %s (#83)', async (last, first) => {
  for (const order of [
    [first, last],
    [last, first],
  ]) {
    const rows = order.map(query => ({ query, source: url, text: 'x'.repeat(4000), score: 1 }));
    const portions = await withCall(async () =>
      settleEvidence(rows, { bytes: 24576, tokens: 2000 })
    );
    expect(portions[order.indexOf(first)].text).toHaveLength(2800);
    expect(portions[order.indexOf(last)].text).toHaveLength(400);
  }
});

test('C3 semantic work cannot spend admitted lexical output at 1069/1070 ms (#84)', async () => {
  jest.mocked(fetchUrl).mockImplementation(async () => {
    await wait(800);
    return { statusCode: 200, bodyText: pair.join(' ') };
  });
  for (const order of [pair, [...pair].reverse()]) {
    for (const callMs of [1069, 1070, 1500]) {
      const page = await timed(() =>
        withCall(
          async () => {
            const result = await read(order);
            return { ...result, used: scope().budget.used };
          },
          undefined,
          { callMs, textBytes: 35, concurrency: 1 }
        )
      );
      expect(page.queries).toMatchObject(
        order.map(query => ({ query, results: [{ text: 'needle sibling' }] }))
      );
      expect(page.used.textBytes).toBe(35);
      expect(page.used.queries).toBe(2);
    }
  }
});
test.each([pair, [...pair].reverse()])(
  'C3 partial lexical reservation survives longer deadlines for %s then %s (#84)',
  async (first, second) => {
    const order = [first, second];
    jest.mocked(fetchUrl).mockImplementation(async () => {
      await wait(800);
      return { statusCode: 200, bodyText: 'needle sibling '.repeat(300) };
    });
    const deadlines = [1050, 1068, 1069, 1070, 1071, 1080, 1100, 1500];
    const curve = [];
    for (const callMs of deadlines) {
      const page = await timed(() =>
        withCall(
          async () => ({ ...(await settledRead(order)), used: scope().budget.used }),
          undefined,
          {
            callMs,
            textBytes: 5607,
            concurrency: 1,
          }
        )
      );
      if ('error' in page) throw new Error(page.error);
      expect(page.used.queries).toBe(2);
      expect(page.used.textBytes).toBeLessThanOrEqual(5607);
      curve.push([
        callMs,
        ...pair.map(q => page.queries[order.indexOf(q)].results[0]?.text.length ?? 0),
      ]);
    }
    expect(curve).toEqual(deadlines.map(ms => [ms, 2800, 400]));
  }
);

test('C3 shared embedding preserves an asymmetric lexical reservation (#84)', async () => {
  const text = 'needle'.padEnd(2800, 'x');
  jest.mocked(fetchUrl).mockImplementation(async () => {
    await wait(800);
    return { statusCode: 200, bodyText: text };
  });
  for (const order of [pair, [...pair].reverse()]) {
    for (const callMs of [1067, 1068, 1069, 1070, 1500]) {
      const page = await timed(() =>
        withCall(() => settledRead(order), undefined, { callMs, textBytes: 5600, concurrency: 1 })
      );
      if ('error' in page) throw new Error(page.error);
      expect(page.queries[order.indexOf('needle')].results[0]?.text.length ?? 0).toBe(2800);
    }
  }
});

test('C3 later partial windows preserve every millisecond across 100 ms', async () => {
  for (const order of [pair, [...pair].reverse()]) {
    const later = [];
    for (const callMs of [1222, 1223, 1230, 1300]) {
      const { slices } = await web(order, callMs, 700);
      later.push(slices.sibling);
    }
    expect(later).toEqual([99, 100, 107, 170]);
  }
});

test('C5 sorted crawl progress uses visit position (#85)', async () => {
  const links = ['z', 'y', 'x', 'w', 'v', 'a'].map(s => url + '/' + s);
  jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(new FixtureProvider(links));
  const progress: number[] = [];
  await handleWebSearch({ query: 'needle', resultsPerQuery: 6 }, log, {
    sendProgress: async (n, total) => {
      expect(total).toBe(100);
      progress.push(n);
    },
  });
  expect(progress).toEqual([0, 20, 43, 67, 100]);
});

test('C7 output retains the original owners after both submissions are spent', async () => {
  await cached('needle sibling'.padEnd(420, 'x'));
  for (const order of [pair, [...pair].reverse()]) {
    const page = await withCall(() => read(order), undefined, { queries: 2, textBytes: 1000 });
    expect(page.queries).toMatchObject(
      order.map(query => ({ query, ...hybrid, results: [], note: 'limit_exceeded' }))
    );
  }
});

test('C1 continuation cannot inherit an empty sibling source share (#82)', async () => {
  for (const order of [pair, [...pair].reverse()]) {
    const run = (empty: boolean) =>
      withCall(async () =>
        settleEvidence(
          order.map(query => ({
            query,
            source: url,
            score: query === 'sibling' ? 0.96 : 0.64,
            text: empty && query === 'sibling' ? '' : 'x'.repeat(4000),
          })),
          { bytes: 24576, tokens: 2000 }
        )
      );
    const full = await run(false);
    expect(full[order.indexOf('sibling')].text).toHaveLength(2800);
    expect(full[order.indexOf('needle')].text).toHaveLength(400);
    const empty = await run(true);
    expect(empty[order.indexOf('needle')].text.length).toBe(400);
  }
});

test('§9 rank reserves a preference across distinct sources before spending the pool', async () => {
  const portions = await withCall(async () =>
    settleEvidence(
      [
        { query: 'a', source: url, text: 'a'.repeat(4000), score: 0.64 },
        { query: 'z', source: url + '/second', text: 'b'.repeat(4000), score: 0.96 },
      ],
      { bytes: 24576, tokens: 800 }
    )
  );
  expect(portions.map(row => row.text.length)).toEqual([400, 2800]);
});

test('§9 optional provider data cannot displace admitted evidence (#80)', async () => {
  class FullProvider extends FixtureProvider {
    protected async searchSingle(query: string) {
      const row = await super.searchSingle(query);
      return {
        ...row,
        result: { ...row.result, raw: query === 'needle' ? 'x'.repeat(25000) : 'ok' },
      };
    }
  }
  jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(new FullProvider([url]));
  const serialized = (await handleWebSearch({ query: pair, minimal: false }, log)).content[0].text;
  expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(24576);
  expect(Math.ceil(serialized.length / 4)).toBeLessThanOrEqual(2000);
  expect(JSON.parse(serialized).payload.queries).toMatchObject(
    pair.map(query => ({
      query,
      result: { items: [{ inPageMatchingReferences: { relevantChunks: [{ score: 1 }] } }] },
    }))
  );
});

test('C9 mandatory framing exhaustion is local to the oversized provider entry (#80)', async () => {
  class LongProvider extends FixtureProvider {
    protected async searchSingle(query: string) {
      const row = await super.searchSingle(query);
      if (query === 'needle') row.result.items[0].snippet = 'x'.repeat(25000);
      return row;
    }
  }
  for (const order of [pair, [...pair].reverse()]) {
    jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(new LongProvider([url]));
    const serialized = (await handleWebSearch({ query: order }, log)).content[0].text;
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(24576);
    expect(Math.ceil(serialized.length / 4)).toBeLessThanOrEqual(2000);
    const entries = JSON.parse(serialized).payload.queries;
    expect(entries).toHaveLength(2);
    expect(entries[order.indexOf('needle')].result.truncated).toBe(true);
    expect(entries[order.indexOf('sibling')].result.items[0].retrieval.method).toBe('hybrid');
  }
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
        const page = await read(order, route === 'fresh');
        const fetch = jest.mocked(fetchUrl).mock;
        expect(fetch.calls.at(-1)?.[1]?.etag).toBe(route === '304' ? 'v1' : undefined);
        expect((await fetch.results.at(-1)?.value).statusCode).toBe(route === '304' ? 304 : 200);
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
  expect((await page(9, 3))[0]).toEqual({ text: '', truncated: false });
  await expect(page(10, 3)).rejects.toThrow('limit_exceeded');
  await expect(page(3, 3)).rejects.toThrow('limit_exceeded');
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
  const { queries } = await settledRead(pair);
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

// Record the actual grant requests, including unsuccessful display attempts.
// Whole ASCII characters alone cannot distinguish adjacent wire prices.
function observeSearchDebits() {
  const reserve = selection.reserveSearch;
  const debits: { rank: number; bytes: number; wire: number; accepted: boolean }[] = [];
  jest.spyOn(selection, 'reserveSearch').mockImplementation(input =>
    reserve(input).map(grant => ({
      ...grant,
      take(...args) {
        const accepted = grant.take(...args);
        debits.push({ rank: grant.rank, bytes: args[1], wire: args[2], accepted });
        return accepted;
      },
    }))
  );
  return debits;
}

describe.each(pair)('enriched search when %s fails', failed => {
  const target = pair.find(q => q !== failed)!;
  test.each([
    { mode: '503' },
    { mode: '503', resultTokens: 768 },
    { mode: '503', manyUrls: true },
    { mode: 'provider deadline' },
    { mode: 'crawl deadline', distinct: true },
    { mode: 'withheld', distinct: true },
    { mode: 'empty' },
    { mode: 'zero', embedding: true },
    { mode: 'zero', embedding: true, distinct: true },
    { mode: 'dimension', embedding: true, distinct: true },
    { mode: 'exception', embedding: true, distinct: true },
  ])('publishes identical evidence for %j in either order', async scenario => {
    const { mode, resultTokens = 2000, distinct, embedding, manyUrls } = scenario;
    const text =
      resultTokens === 768
        ? 'needle sibling '.repeat(300)
        : embedding
          ? 'needle sibling '.repeat(400)
          : '"'.repeat(6000);

    async function published(order: string[], { isDegraded: degraded }: { isDegraded: boolean }) {
      class Provider extends FixtureProvider {
        protected async searchSingle(q: string) {
          const entry = await super.searchSingle(q);
          if (q !== failed) return entry;
          if (degraded && mode === '503') throw new HttpStatusError(503);
          if (degraded && mode === 'provider deadline') await wait(5000);
          if (manyUrls) {
            // The healthy provider moves the survivor's ID from s1 to s10.
            entry.result.items = Array.from({ length: 9 }, (_, i) => ({
              ...entry.result.items[0],
              link: 'https://a.example.org/' + i,
            }));
          }
          if (distinct) entry.result.items[0].link += '/other';
          if (embedding) entry.result.items[0].snippet = 's'.repeat(3480);
          if (degraded && mode === 'empty') entry.result.items = [];
          return entry;
        }
      }
      jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(new Provider([url]));
      jest.mocked(fetchUrl).mockImplementation(async link => {
        if (degraded && link.endsWith('/other')) {
          if (mode === 'crawl deadline') await wait(5000);
          if (mode === 'withheld') throw new ControlError('inspection_failed');
        }
        return { statusCode: 200, bodyText: text };
      });
      embeddings(q => {
        if (degraded && q === failed) {
          if (mode === 'zero') return [0, 0];
          if (mode === 'dimension') return [1, 0, 0];
          if (mode === 'exception') throw new Error('embedding unavailable');
        }
        return [1, 0];
      });
      const run = await timed(() =>
        withCall(
          () => handleWebSearch({ query: order, resultsPerQuery: manyUrls ? 10 : 5 }, log),
          undefined,
          { resultTokens, callMs: 3000, concurrency: 1 }
        )
      );
      jest.useRealTimers();
      if (!('content' in run)) throw new Error(run.error);
      const { returnedAt: _time, ...reply } = run;
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(4 * resultTokens);
      const body = JSON.parse(reply.content[0].text);
      expect(body).toEqual(reply.structuredContent);
      const other = body.payload.queries[order.indexOf(failed)];
      if (embedding) checkEmbeddingEntry(other, { isDegraded: degraded });
      if (degraded) {
        if (mode === '503') expect(other.error.code).toBe('http_error');
        if (mode === 'provider deadline') expect(other.error.code).toBe('timeout');
        if (mode === 'crawl deadline') expect(other.result.items[0].error.code).toBe('timeout');
        if (mode === 'empty') expect(other.outcome).toBe('no_relevant_content');
        if (mode === 'withheld') {
          expect(body.delivery.conditions).toContain('withheld');
          expect(other.result.items).toHaveLength(0);
        }
        if (embedding) expect(body.payload.warnings).toContain('embedding_unavailable');
      }
      const item = body.payload.queries[order.indexOf(target)].result.items[0];
      if (manyUrls) expect(item.sourceId).toBe(degraded ? 's1' : 's10');
      const chunks = item?.inPageMatchingReferences?.relevantChunks ?? [];
      const bytes: Buffer[] = chunks.map((chunk: { text: string }) =>
        Buffer.from(chunk.text, 'utf8')
      );
      const { title, snippet, displayLink, formattedUrl } = item;
      return { bytes, title, snippet, displayLink, formattedUrl };
    }

    const debits = observeSearchDebits();
    const samples = [];
    for (const order of [pair, [...pair].reverse()]) {
      debits.length = 0;
      const healthy = await published(order, { isDegraded: false });
      if (resultTokens === 768 && target === 'sibling') {
        // URL plus first scalar. The 678-byte frame includes the second source.
        const opening = debits.find(d => d.rank === 1 && d.accepted && d.bytes > 0);
        expect(opening).toMatchObject({ bytes: 28, wire: 680 });
      }
      const degraded = await published(order, { isDegraded: true });
      samples.push({ healthy, degraded });
    }
    for (const { healthy, degraded } of samples) {
      expect(healthy).toEqual(samples[0].healthy);
      expect(healthy.bytes[0]?.length).toBeGreaterThan(0);
      if (resultTokens === 768 && target === 'needle') {
        expect(healthy.bytes[0]).toHaveLength(46);
        expect(degraded.bytes[0]).toHaveLength(46);
      }
      if (resultTokens === 768 && target === 'sibling') {
        // The extra compact source consumes 12 wire bytes, or six ASCII characters.
        expect(healthy.bytes[0]).toHaveLength(40);
        expect(degraded.bytes[0]).toHaveLength(40);
      }
      expect(degraded).toEqual(healthy);
    }
  });
});

describe.each([pair, [...pair].reverse()])('owner grants, %s then %s', (first, second) => {
  const order = [first, second];
  describe.each([false, true])('minimal=%s', minimal => {
    test.each(pair)('%s keeps reference and provider bytes when source IDs widen', async target => {
      async function sample(host: string) {
        class Provider extends FixtureProvider {
          protected async searchSingle(q: string) {
            const entry = await super.searchSingle(q);
            const item = entry.result.items[0];
            if (q === target) item.snippet = 's'.repeat(3480);
            else
              entry.result.items = Array.from({ length: 9 }, (_, i) => ({
                ...item,
                link: `https://${host}.example.org/${i}`,
              }));
            return entry;
          }
        }
        jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(new Provider([url]));
        jest.mocked(fetchUrl).mockResolvedValue({
          statusCode: 200,
          bodyText: 'needle sibling third '.repeat(210),
        });
        const reply = await handleWebSearch({ query: order, resultsPerQuery: 10, minimal }, log);
        const body = JSON.parse(reply.content[0].text);
        expect(body).toEqual(reply.structuredContent);
        expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8000);
        const index = order.indexOf(target);
        const other = body.payload.queries[1 - index].result;
        expect(other.items).toHaveLength(9);
        const item = body.payload.queries[index].result.items[0];
        expect(item.retrieval.outcome).toBe('hybrid_match');
        expect(item.sourceId).toBe(host === 'a' ? 's10' : 's1');
        const refs = item.inPageMatchingReferences;
        expect(refs.sourceId).toBe(item.sourceId);
        expect(refs.relevantChunks[0].sourceId).toBe(item.sourceId);
        const text = refs.relevantChunks[0].text;
        expect(text.length).toBeGreaterThan(0);
        return { text, title: item.title, snippet: item.snippet };
      }
      const oneDigit = await sample('z');
      const twoDigits = await sample('a');
      expect(oneDigit.text).toHaveLength(target === 'needle' ? 28 : 24);
      expect(twoDigits).toEqual(oneDigit);
    });

    test.each(pair)('%s keeps fallback fields through a sibling 503', async target => {
      async function sample({ isFailed, isWithheld = false }: { isFailed: boolean; isWithheld?: boolean }) {
        class Provider extends FixtureProvider {
          protected async searchSingle(q: string) {
            const entry = await super.searchSingle(q);
            const item = entry.result.items[0];
            if (q === target) {
              item.title = 'résumé';
              item.snippet = 's'.repeat(1600);
              item.displayLink = 'www.example.org';
              item.formattedUrl = 'example.org/article';
            } else {
              if (isFailed) throw new HttpStatusError(503);
              item.link = 'https://example.org/articlf';
            }
            return entry;
          }
        }
        jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(new Provider([url]));
        jest.mocked(fetchUrl).mockImplementation(async link => {
          if (link === url) await wait(5000);
          else if (isWithheld) throw new ControlError('disclosure_denied');
          return { statusCode: 200, bodyText: 'needle sibling third '.repeat(210) };
        });
        const run = await timed(() =>
          withCall(() => handleWebSearch({ query: order, minimal }, log), undefined, {
            resultTokens: 2000,
            callMs: 3000,
            concurrency: 1,
          })
        );
        jest.useRealTimers();
        if (!('content' in run)) throw new Error(run.error);
        const { returnedAt: _time, ...reply } = run;
        const body = JSON.parse(reply.content[0].text);
        expect(body).toEqual(reply.structuredContent);
        expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8000);
        const index = order.indexOf(target);
        const other = body.payload.queries[1 - index];
        if (isFailed) expect(other.error.code).toBe('http_error');
        else if (isWithheld) {
          expect(body.delivery.conditions).toContain('withheld');
          expect(body.delivery.withheldSources).toBe(1);
          expect(other.result.items).toHaveLength(0);
        } else expect(other.result.items[0].retrieval.outcome).toBe('hybrid_match');
        const item = body.payload.queries[index].result.items[0];
        expect(item.error.code).toBe('timeout');
        expect(item.snippet.length).toBeGreaterThan(0);
        const { title, snippet, displayLink, formattedUrl } = item;
        return { title, snippet, displayLink, formattedUrl };
      }
      const healthy = await sample({ isFailed: false });
      const failed = await sample({ isFailed: true });
      const withheld = await sample({ isFailed: false, isWithheld: true });
      expect(withheld).toEqual(healthy);
      expect(Buffer.byteLength(failed.snippet)).toBe(Buffer.byteLength(healthy.snippet));
      expect(failed).toEqual(healthy);
    });
  });
  test.each([1100, 4500])('keeps section paths on the same portions of %i bytes', async size => {
    process.env.ALLOW_RETENTION = 'true';
    clearEnvironmentCache();
    const text = 'x'.repeat(size);
    await replaceChunksForUrl(
      url,
      [
        {
          id: 'one',
          text,
          tokens: 10,
          section_path: 'Chapter|Overview',
          embedding: [1, 0],
        },
      ],
      {
        embeddingConfig: { modelName: process.env.EMBEDDING_MODEL_NAME!, dimension: 2 },
        document: { content_hash: 'contract', etag: 'v1' },
      }
    );
    async function walk({ isDegraded }: { isDegraded: boolean }) {
      embeddings(q => (isDegraded && q === 'sibling' ? [0, 0] : [1, 0]));
      const start = jest.mocked(fetchUrl).mock.calls.length;
      const portions: { text: string; sectionPath?: string[] }[] = [];
      let input: { url: string; query: string[] } | { cursor: string } = { url, query: order };
      for (let page = 0; page < 20; page++) {
        const reply = await handleReadFromPage(input, log);
        const body = JSON.parse(reply.content[0].text);
        expect(body).toEqual(reply.structuredContent);
        expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8000);
        const queries = body.payload.queries;
        if (!page) {
          const other = queries[order.indexOf('sibling')];
          expect(other.outcome).toBe(isDegraded ? 'no_match' : 'semantic_match');
          if (isDegraded) expect(other.warnings).toContain('embedding_unavailable');
        }
        for (const chunk of queries[order.indexOf('needle')].results) {
          portions.push({ text: chunk.text, sectionPath: chunk.sectionPath });
        }
        if (!body.delivery.cursor) break;
        input = { cursor: body.delivery.cursor };
      }
      expect(jest.mocked(fetchUrl).mock.calls.length - start).toBe(1);
      expect(portions.map(c => c.text).join('')).toEqual(text);
      if (size === 4500) expect(portions.length).toBeGreaterThan(1);
      return portions;
    }
    const healthy = await walk({ isDegraded: false });
    const degraded = await walk({ isDegraded: true });
    expect(degraded.map(c => c.text)).toEqual(healthy.map(c => c.text));
    expect(degraded.map(c => c.sectionPath)).toEqual(healthy.map(c => c.sectionPath));
    expect(healthy.map(c => Buffer.byteLength(c.text))).toEqual(
      size === 4500 ? [1372, 1393, 1393, 342] : [1100]
    );
    expect(healthy.at(-1)?.sectionPath).toEqual(['Chapter', 'Overview']);
  });
});

test('enriched search prices both nonempty display labels against the owner grant', async () => {
  const debits = observeSearchDebits();
  const labels = { displayLink: 'www.example.org', formattedUrl: 'example.org/article' };
  const fields = { title: 'résumé', snippet: 's'.repeat(75) };
  jest.mocked(fetchUrl).mockResolvedValue({ statusCode: 200, bodyText: 'needle sibling' });
  for (const sibling of ['healthy', '503']) {
    class Provider extends FixtureProvider {
      protected async searchSingle(q: string) {
        const entry = await super.searchSingle(q);
        if (q === 'needle') Object.assign(entry.result.items[0], fields, labels);
        else if (sibling === '503') throw new HttpStatusError(503);
        return entry;
      }
    }
    for (const order of [pair, [...pair].reverse()]) {
      // The labels and their JSON framing cost 146 bytes across both copies.
      for (const resultTokens of [873, 874]) {
        jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(new Provider([url]));
        debits.length = 0;
        const reply = await withCall(() => handleWebSearch({ query: order }, log), undefined, {
          resultTokens,
        });
        expect(debits.find(d => d.rank === 0 && d.bytes === 34)).toMatchObject({
          wire: 146,
          accepted: resultTokens === 874,
        });
        const body = JSON.parse(reply.content[0].text);
        expect(body).toEqual(reply.structuredContent);
        expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(4 * resultTokens);
        const entries = body.payload.queries;
        const other = entries[order.indexOf('sibling')];
        if (sibling === '503') expect(other.error.code).toBe('http_error');
        else expect(other.result.items[0].retrieval.outcome).toBe('hybrid_match');
        const item = entries[order.indexOf('needle')].result.items[0];
        expect(item).toMatchObject({
          ...fields,
          inPageMatchingReferences: { relevantChunks: [{ text: 'needle sibling' }] },
        });
        if (resultTokens === 874) expect(item).toMatchObject(labels);
        else {
          expect(item.displayLink).toBeUndefined();
          expect(item.formattedUrl).toBeUndefined();
        }
      }
    }
  }
});

test('a complete four-query read fits at 768 tokens without a cursor reserve', async () => {
  const { pageRecord } = await import('../../src/mcp/results/envelope');
  const { publish } = await import('../../src/mcp/results/publish');
  process.env.ALLOW_RETENTION = 'true';
  clearEnvironmentCache();
  const id = 'chunk-12345678901234567890123456';
  const text = 'aaa bbb ccc saffron';
  const query = ['aaa', 'bbb', 'ccc', 'SAFFRON'];
  await replaceChunksForUrl(url, [{ id, text, tokens: 10, embedding: [1, 0] }], {
    embeddingConfig: { modelName: process.env.EMBEDDING_MODEL_NAME!, dimension: 2 },
    document: { content_hash: 'contract', etag: 'v1' },
  });
  const spy = jest.spyOn(pages, 'readPage');
  const limit = { resultTokens: 768 };
  const actual = await withCall(
    () => handleReadFromPage({ url, query, maxResults: 8 }, log),
    undefined,
    limit
  );
  expect(jest.mocked(fetchUrl).mock.calls.at(-1)?.[1]?.etag).toBe('v1');
  const state = spy.mock.calls.at(-1)![0];
  expect(state.ownerRanks).toEqual([1, 2, 3, 0]);
  expect(state.payload.queries.map(q => q.results.length)).toEqual([1, 1, 1, 1]);
  const complete = await withCall(
    async () => publish({
      sources: [pageRecord()],
      payload: state.payload,
      retrieval: state.retrieval,
    }),
    undefined,
    limit
  );
  expect(Buffer.byteLength(JSON.stringify(complete))).toBeLessThanOrEqual(3072);
  expect(complete.structuredContent.delivery.outcome).toBe('complete');
  expect(JSON.parse(actual.content[0].text)).toEqual(actual.structuredContent);
  const body = JSON.parse(actual.content[0].text);
  expect(body.payload.queries.map((q: { results: unknown[] }) => q.results.length)).toEqual([
    1, 1, 1, 1,
  ]);
  expect(body).toEqual(complete.structuredContent);
});
