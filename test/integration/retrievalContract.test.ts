import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expireDeadline, holdEmbeddingDeadlines } from '../fixtures/retrievalClock';
import { clearEnvironmentCache } from '../../src/config/environment';
import { TavilySearchProvider } from '../../src/core/search/providers/tavilySearchProvider';
import { GoogleClient } from '../../src/core/search/googleClient';
import * as budget from '../../src/core/security/budget';
import { scope, withCall } from '../../src/core/security/budget';
import {
  authorizeEndpoints,
  indexCommitPending,
  invalidateRecord,
} from '../../src/core/security/policy';
import * as addresses from '../../src/core/security/publicHttpUrl';
import {
  getAllChunksByUrl,
  replaceChunksForUrl,
  similaritySearch,
} from '../../src/core/vector/store/chunks';
import { EmbeddingIntegrationService } from '../../src/core/vector/embeddingIntegrationService';
import { HttpEmbeddingProvider } from '../../src/core/vector/providers/httpEmbeddingProvider';
import { promisifyAll, promisifyRun } from '../../src/core/vector/store/connection';
import { unitVector } from '../../src/core/vector/validateVector';
import { getDocument } from '../../src/core/vector/store/documents';
import { ensureEmbeddingConfigOnConnection } from '../../src/core/vector/store/meta';
import { closeGlobalPool, getPool } from '../../src/core/vector/store/pool';
import { handleReadFromPage, handleWebSearch } from '../../src/handlers';
import { EmbeddingError, TimeoutError } from '../../src/mcp/errors';
import type { ReadFromPageOutputType } from '../../src/mcp/schemas';
import { createLogger } from '../../src/utils/logger';

const original = process.env;
const logger = createLogger({ write() {} });
const servers: Server[] = [];
let data: string;
const routes = ['fresh', '304', 'transient'] as const;
const orders = [
  ['needle', 'sibling'],
  ['sibling', 'needle'],
];
type Route = (typeof routes)[number];
type Reply = number[] | 302 | 400 | 503 | 'stall';

async function listen(handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

beforeEach(async () => {
  data = await mkdtemp(join(process.cwd(), '.retrieval-'));
});

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  await closeGlobalPool();
  process.env = original;
  clearEnvironmentCache();
  await rm(data, { recursive: true, force: true });
});

async function fixture(
  route: Route,
  settings: NodeJS.ProcessEnv = {},
  vector = [1, 0],
  article = 'needle sibling '.repeat(14)
) {
  const expireEmbedding = holdEmbeddingDeadlines();
  // Backoff uses node:timers/promises, which Jest's fake clock does not drive.
  jest.spyOn(budget, 'delay').mockImplementation(async ms => {
    budget.checkDeadline();
    jest.advanceTimersByTime(ms);
    return undefined;
  });
  const posts: string[] = [];
  const searches: string[] = [];
  const responses: number[] = [];
  const page = await listen((req, res) => {
    if (route === '304' && req.headers['if-none-match']) {
      responses.push(304);
      return res.writeHead(304).end();
    }
    responses.push(200);
    res.writeHead(200, { etag: '"contract"' }).end('<article>' + article + '</article>');
  });
  const url = page + '/article';
  const validate = addresses.assertPublicHttpUrl;
  jest
    .spyOn(addresses, 'assertPublicHttpUrl')
    .mockImplementation(value => (new URL(value).origin === page ? value : validate(value)));
  const replies = new Map<string, (Reply | (() => Promise<Reply>))[]>();
  const endpoint = await listen(async (req, res) => {
    if (req.method === 'POST' && req.url === '/search') {
      searches.push(req.url);
      return res.end(JSON.stringify({ results: [] }));
    }
    if (req.method === 'GET') {
      searches.push(req.url!);
      return res.end(JSON.stringify({ items: [{ link: url, title: 'article' }] }));
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const input: string[] = JSON.parse(body).input;
    posts.push(...input);
    const vectors = await Promise.all(
      input.map(text => {
        const reply = replies.get(text)?.shift() ?? vector;
        return typeof reply === 'function' ? reply() : reply;
      })
    );
    if (vectors.includes('stall')) {
      res.writeHead(200).write('[');
      expireEmbedding(input[0]);
      return;
    }
    const failure = vectors.find(v => typeof v === 'number');
    if (typeof failure === 'number') return res.writeHead(failure).end('{}');
    res.end(JSON.stringify({ data: vectors.map((embedding, index) => ({ index, embedding })) }));
  });
  process.env = {
    ...original,
    DATA_DIR: data,
    VECTOR_DB_MODE: 'inline',
    DEPLOYMENT_CLASSIFICATION: 'public',
    INPUT_CLASSIFICATION: 'public',
    DOCUMENT_CLASSIFICATION: 'public',
    ALLOW_RETENTION: String(route !== 'transient'),
    ALLOW_EMBEDDING_DISCLOSURE: 'true',
    ALLOW_SEARCH_DISCLOSURE: 'true',
    SEARCH_PROVIDER_URL: endpoint + '/search',
    EMBEDDING_SERVER_URL: endpoint,
    SIMILARITY_THRESHOLD: '0.7',
    CONCURRENCY: '1',
    ...settings,
  };
  clearEnvironmentCache();
  await authorizeEndpoints();
  async function read(query: string[], maxResults = 2): Promise<ReadFromPageOutputType> {
    const result = await handleReadFromPage(
      { url, query, maxResults, forceRefresh: route === 'fresh' },
      logger
    );
    const output = JSON.parse(result.content[0].text);
    expect(output.error).toBeUndefined();
    expect(responses.at(-1)).toBe(route === '304' && responses.length > 1 ? 304 : 200);
    const absent = output.payload.queries.every(
      (q: { outcome: string; method: string }) => q.outcome === 'no_match' && q.method === 'hybrid'
    );
    expect((output.delivery.conditions ?? []).includes('no_relevant_content')).toBe(absent);
    return output.payload;
  }
  if (route === '304') {
    await read(['warmup']);
    expect(responses).toEqual([200]);
    posts.length = 0;
  }
  async function index(rows: [string, string, number[]][]) {
    const document = await getDocument(url);
    await replaceChunksForUrl(
      url,
      rows.map(([id, text, embedding]) => ({
        id,
        text,
        embedding,
        tokens: 40,
        section_path: 'article',
      })),
      {
        document: document ?? { content_hash: 'contract' },
        embeddingConfig: { modelName: original.EMBEDDING_MODEL_NAME!, dimension: 2 },
      }
    );
  }
  return { read, replies, posts, searches, url, index, responses };
}

describe('document batch recovery', () => {
  async function article(count: number, size: number, route: Route = 'fresh') {
    const rows = Array.from(
      { length: count },
      (_, i) => `Row ${i + 1} contains the ${i === count - 1 ? 'saffron' : 'ordinary'} sample text.`
    );
    const { url, posts, replies, responses } = await fixture(
      route,
      { EMBEDDING_BATCH_SIZE: String(size), EMBEDDING_TOKENS_SIZE: '16', CONCURRENCY: '2' },
      [0, 1, 0],
      rows.map(row => '<p>' + row + '</p>').join('')
    );
    replies.set('absent', [[0, 0, 1]]);
    replies.set('cobalt', [[1, 0, 0]]);
    replies.set(rows[3], [[1, 0, 0]]);
    replies.set('saffron', [[0, 0, 1]]);
    async function read(first = 'absent', forceRefresh = false) {
      const reply = await handleReadFromPage(
        { url, query: [first, 'saffron'], maxResults: 1, forceRefresh },
        logger
      );
      const body = JSON.parse(reply.content[0].text);
      expect(body).toEqual(reply.structuredContent);
      expect(body.error).toBeUndefined();
      return body;
    }
    return { rows, url, posts, replies, read, responses };
  }

  test.each(['fresh', 'transient'] as const)(
    '%s keeps 16/24 after a third batch failure',
    async route => {
      const { rows, url, replies, read } = await article(24, 8, route);
      replies.set(rows[16], [400]);
      const body = await read();
      expect(body.retrieval).toMatchObject({
        semanticCoverage: 'partial',
        totalChunks: 24,
        embeddedChunks: 16,
      });
      expect(body.delivery.conditions).toContain('semantic_coverage_partial');
      expect(body.payload.note).toContain('semantic_coverage_partial');
      expect(body.payload.queries).toMatchObject([
        { outcome: 'not_attempted', note: 'semantic_coverage_partial', results: [] },
        { outcome: 'lexical_match', results: [{ text: rows[23], score: 0.5 }] },
      ]);
      if (route === 'fresh') {
        expect(await getAllChunksByUrl(url)).toMatchObject(
          rows.map((text, i) => ({ text, embedded: i < 16 }))
        );
      }
    }
  );

  test('a first batch failure reports 0/24 without claiming absence or partial coverage', async () => {
    const { rows, replies, read, posts } = await article(24, 8);
    replies.set(rows[0], [400]);
    const body = await read();
    expect(posts).toEqual(rows.slice(0, 8));
    expect(body.retrieval).toMatchObject({
      semanticCoverage: 'failed',
      totalChunks: 24,
      embeddedChunks: 0,
      error: { code: 'embedding_unavailable' },
    });
    expect(body.payload.queries).toMatchObject([
      { outcome: 'no_match', method: 'lexical', note: 'no_match', results: [] },
      { outcome: 'lexical_match', results: [{ text: rows[23], score: 0.5 }] },
    ]);
    expect(JSON.stringify(body)).not.toContain('semantic_coverage_partial');
    expect(body.delivery.conditions ?? []).not.toContain('no_relevant_content');
  });

  test('two failed transient queries do not publish full coverage', async () => {
    const { replies, read } = await article(24, 8, 'transient');
    replies.set('absent', [400]);
    replies.set('saffron', [400]);
    const body = await read();
    expect(body.retrieval).toMatchObject({
      semanticCoverage: 'failed',
      embeddedChunks: 0,
      totalChunks: 24,
      error: { code: 'embedding_unavailable' },
    });
  });

  test('zero document capacity with a lexical hit is failed, never partial', async () => {
    const { read, posts } = await article(24, 8);
    const body = await withCall(() => read(), undefined, { embeddingInputs: 2 });
    expect(posts).toEqual([]);
    expect(body.retrieval).toMatchObject({
      semanticCoverage: 'failed',
      embeddedChunks: 0,
      error: { code: 'embedding_unavailable' },
    });
    expect(JSON.stringify(body)).not.toContain('semantic_coverage_partial');
  });

  // Cross the page midpoint while leaving time for document settlement and ranking.
  function lateVector(vector: number[]) {
    return async () => {
      jest.advanceTimersByTime(2200);
      return vector;
    };
  }

  test.each(['fresh', 'transient'] as const)(
    '%s finishes the selected rows before dividing the last input',
    async route => {
      const { rows, replies, posts, read } = await article(3, 1, route);
      replies.set(rows[1], [lateVector([0, 1, 0])]);
      replies.set(rows[2], [[1, 0, 0]]);
      const body = await withCall(() => read('cobalt'), undefined, {
        pageMs: 4000,
        embeddingInputs: 4,
      });
      expect(posts).toEqual([...rows, 'cobalt']);
      expect(body.payload.queries[0].results).toMatchObject([{ text: rows[2], score: 1 }]);
    }
  );

  test('a late final write precedes both rankings and each runs once', async () => {
    const { rows, replies, read, posts } = await article(3, 2);
    replies.set(rows[2], [lateVector([1, 0, 0])]);
    const pool = await getPool();
    const transaction = jest.spyOn(pool, 'runInTransaction');
    const body = await withCall(() => read('cobalt'), undefined, { pageMs: 4000 });
    expect(body.payload.queries[0].results).toMatchObject([{ text: rows[2], score: 1 }]);
    expect(posts.slice(0, 3)).toEqual(rows);
    expect(posts.slice(3).sort()).toEqual(['cobalt', 'saffron']);
    expect(transaction).toHaveBeenCalledTimes(4);
  });

  test('an ordinary rollback after SQL keeps the committed generation searchable', async () => {
    const { rows, url, read } = await article(6, 4);
    const pool = await getPool();
    const run = pool.runInTransaction.bind(pool);
    jest
      .spyOn(pool, 'runInTransaction')
      .mockImplementationOnce(run)
      .mockImplementationOnce(fn =>
        run(async conn => {
          await fn(conn);
          throw new Error('second write failed');
        })
      );
    const body = await read('cobalt');
    expect(body.retrieval).toMatchObject({
      semanticCoverage: 'partial',
      embeddedChunks: 4,
      totalChunks: 6,
    });
    expect(body.payload.note).toContain('semantic_coverage_partial');
    expect(body.payload.queries[0].results).toMatchObject([{ text: rows[3], score: 1 }]);
    expect((await getAllChunksByUrl(url)).filter(row => row.embedded)).toHaveLength(4);
  });

  test('a hidden rollback defers the verified count and rank to revalidation', async () => {
    const { rows, url, read, responses, posts } = await article(6, 4, '304');
    const store = jest.spyOn(EmbeddingIntegrationService.prototype, 'storeWithEmbeddings');
    const pool = await getPool();
    const run = pool.runInTransaction.bind(pool);
    const readPage = (forceRefresh: boolean) =>
      withCall(() => read('cobalt', forceRefresh), undefined, { pageMs: 4000 });
    jest
      .spyOn(pool, 'runInTransaction')
      .mockImplementationOnce(run)
      .mockImplementationOnce(fn =>
        run(async conn => {
          await fn(conn);
          // Expire only after the second write hides the committed generation.
          expireDeadline();
          throw scope().signal.reason;
        })
      );
    const fresh = await readPage(true);
    expect(posts).toEqual(rows);
    expect(fresh.retrieval).toMatchObject({ semanticCoverage: 'failed' });
    expect(fresh.retrieval).not.toHaveProperty('embeddedChunks');
    expect(fresh.retrieval).not.toHaveProperty('totalChunks');
    expect(fresh.payload.queries).toMatchObject([
      { outcome: 'not_attempted', note: 'embedding_unavailable', results: [] },
      { outcome: 'lexical_match', results: [{ text: rows[5], score: 0.5 }] },
    ]);
    await expect(store.mock.results[0].value).rejects.toThrow();
    const body = await readPage(false);
    expect(responses.slice(-2)).toEqual([200, 304]);
    expect(body.retrieval).toMatchObject({
      semanticCoverage: 'partial',
      embeddedChunks: 4,
      totalChunks: 6,
    });
    expect(body.payload.queries[0].results).toMatchObject([{ text: rows[3], score: 1 }]);
    expect((await getAllChunksByUrl(url)).filter(row => row.embedded)).toHaveLength(4);
  });

  test('the next document POST can finish while a vector update is pending', async () => {
    const { rows, replies, read, posts } = await article(6, 2);
    const pool = await getPool();
    const run = pool.runInTransaction.bind(pool);
    let release!: () => void;
    const posted = new Promise<void>(resolve => {
      release = resolve;
    });
    replies.set(rows[4], [
      async () => {
        release();
        return [0, 1, 0];
      },
    ]);
    let duringWrite: string[] = [];
    jest
      .spyOn(pool, 'runInTransaction')
      .mockImplementationOnce(run)
      .mockImplementationOnce(async fn => {
        await posted;
        duringWrite = posts.slice();
        return run(fn);
      });
    const body = await read('cobalt');
    expect(duringWrite).toEqual(rows);
    expect(body.retrieval.semanticCoverage).toBe('complete');
    expect(body.payload.queries[0].results).toMatchObject([{ text: rows[3], score: 1 }]);
  });

  test.each(
    (['304', 'transient'] as const).flatMap(route => [
      { route, third: 'fails', embeddedChunks: 6, submitted: 18, hit: 3 },
      { route, third: 'succeeds', embeddedChunks: 24, submitted: 30, hit: 12 },
    ])
  )(
    '$route ranks committed rows after a refused second POST when the third $third',
    async ({ route, third, embeddedChunks, submitted, hit }) => {
      const { rows, url, replies, read, posts, responses } = await article(30, 6, route);
      replies.set(rows[6], [302]);
      if (third === 'fails') replies.set(rows[12], [400]);
      else {
        replies.set(rows[3], [[0, 1, 0]]);
        replies.set(rows[12], [[1, 0, 0]]);
      }
      const fresh = await read('cobalt', true);
      expect(fresh.retrieval).toMatchObject({
        semanticCoverage: 'partial',
        embeddedChunks,
        totalChunks: 30,
      });
      expect(fresh.payload.queries).toMatchObject([
        { outcome: 'semantic_match', results: [{ text: rows[hit], score: 1 }] },
        { outcome: 'lexical_match', results: [{ text: rows[29], score: 0.5 }] },
      ]);
      expect(posts.slice(0, submitted)).toEqual(rows.slice(0, submitted));
      expect(posts.slice(submitted).sort()).toEqual(['cobalt', 'saffron']);
      if (route === '304') {
        expect(await getAllChunksByUrl(url)).toMatchObject(
          rows.map((text, i) => ({ text, embedded: i < 6 || (i >= 12 && third === 'succeeds') }))
        );
        replies.set('cobalt', [[1, 0, 0]]);
        replies.set('saffron', [[0, 0, 1]]);
        const replay = await read('cobalt');
        expect(responses.slice(-2)).toEqual([200, 304]);
        expect(posts.slice(submitted + 2).sort()).toEqual(['cobalt', 'saffron']);
        expect(replay.retrieval).toEqual(fresh.retrieval);
        expect(replay.payload.queries).toEqual(fresh.payload.queries);
      }
    }
  );

  test.each(['304', 'transient'] as const)(
    '%s keeps a single query aligned across a refused document on three rows',
    async route => {
      const { rows, url, replies, posts, responses } = await article(3, 1, route);
      replies.set(rows[0], [[1, 0, 0]]);
      replies.set('cobalt', [
        [1, 0, 0],
        [1, 0, 0],
      ]);
      replies.set(rows[1], [302]);
      for (const forceRefresh of route === '304' ? [true, false] : [true]) {
        const reply = await handleReadFromPage(
          { url, query: 'cobalt', maxResults: 1, forceRefresh },
          logger
        );
        expect(reply.structuredContent).toMatchObject({
          retrieval: { semanticCoverage: 'partial', embeddedChunks: 2, totalChunks: 3 },
          payload: { queries: [{ results: [{ text: rows[0], score: 1 }] }] },
        });
      }
      if (route === '304') {
        expect(responses.slice(-2)).toEqual([200, 304]);
        expect(posts).toEqual([...rows, 'cobalt', 'cobalt']);
      } else expect(posts).toEqual(['cobalt', ...rows]);
    }
  );

  test('a stalled second batch preserves 6/30 and the literal until ranking on 304', async () => {
    const { rows, replies, read, posts, responses } = await article(30, 6, '304');
    // Let the first transaction publish before expiring the document on POST two.
    replies.set(rows[6], ['stall']);
    await withCall(
      async () => {
        const body = await read('cobalt', true);
        expect(body.payload.queries).toMatchObject([
          {
            query: 'cobalt',
            outcome: 'not_attempted',
            note: 'semantic_coverage_partial',
            results: [],
          },
          { query: 'saffron', outcome: 'lexical_match', results: [{ text: rows[29], score: 0.5 }] },
        ]);
        expect(body.retrieval).toMatchObject({
          semanticCoverage: 'partial',
          totalChunks: 30,
          embeddedChunks: 6,
        });
        expect(posts).toEqual(rows.slice(0, 12));
        expect(scope().budget.used).toMatchObject({ queries: 2, embeddingInputs: 12 });
      },
      undefined,
      { pageMs: 4000 }
    );
    const replay = await read('cobalt');
    expect(responses.slice(-2)).toEqual([200, 304]);
    expect(posts.slice(12).sort()).toEqual(['cobalt', 'saffron']);
    expect(replay.retrieval).toMatchObject({
      semanticCoverage: 'partial',
      totalChunks: 30,
      embeddedChunks: 6,
    });
    expect(replay.payload.queries).toMatchObject([
      { query: 'cobalt', outcome: 'semantic_match', results: [{ text: rows[3], score: 1 }] },
      { query: 'saffron', outcome: 'lexical_match', results: [{ text: rows[29], score: 0.5 }] },
    ]);
  });

  test('expiry during the first write publishes embedding_unavailable before POST two', async () => {
    const { rows, read, posts } = await article(30, 6, '304');
    const pool = await getPool();
    const run = pool.runInTransaction.bind(pool);
    jest.spyOn(pool, 'runInTransaction').mockImplementationOnce(fn =>
      run(async conn => {
        await fn(conn);
        expireDeadline();
        throw scope().signal.reason;
      })
    );
    const body = await withCall(() => read('cobalt', true), undefined, { pageMs: 4000 });
    expect(posts).toEqual(rows.slice(0, 6));
    expect(body.payload.queries).toMatchObject([
      { query: 'cobalt', outcome: 'not_attempted', note: 'embedding_unavailable', results: [] },
      { query: 'saffron', outcome: 'lexical_match', results: [{ text: rows[29], score: 0.5 }] },
    ]);
    expect(body.retrieval).toMatchObject({
      semanticCoverage: 'failed',
      error: { code: 'embedding_unavailable' },
    });
    expect(body.retrieval).not.toHaveProperty('embeddedChunks');
    expect(body.retrieval).not.toHaveProperty('totalChunks');
  });

  test('a service returning 503 on both attempts publishes embedding_unavailable', async () => {
    const { rows, replies, read, posts } = await article(30, 6, '304');
    replies.set(rows[0], [503, 503]);
    const body = await withCall(() => read('cobalt', true), undefined, { pageMs: 4000 });
    expect(posts).toEqual([...rows.slice(0, 6), ...rows.slice(0, 6)]);
    expect(body.retrieval).toMatchObject({
      semanticCoverage: 'failed',
      embeddedChunks: 0,
      totalChunks: 30,
      error: { code: 'embedding_unavailable' },
    });
    expect(body.payload.queries).toMatchObject([
      {
        query: 'cobalt',
        outcome: 'no_match',
        note: 'no_match',
        warnings: ['embedding_unavailable'],
        results: [],
      },
      { query: 'saffron', outcome: 'lexical_match', results: [{ text: rows[29], score: 0.5 }] },
    ]);
    expect(JSON.stringify(body)).not.toContain('semantic_coverage_partial');
  });

  test.each([
    { query: ['saffron'], maxResults: 2 },
    { query: ['cobalt', 'saffron'], maxResults: 1 },
  ])('document expiry preserves publication for $query with $maxResults slots', async options => {
    const { rows, url, posts, replies } = await article(3, 2);
    replies.set(rows[2], ['stall']);
    for (const query of options.query) replies.set(query, ['stall']);
    const reply = await withCall(() => handleReadFromPage({ url, ...options }, logger), undefined, {
      pageMs: 4000,
    });
    expect(reply.structuredContent).toMatchObject({
      retrieval: { semanticCoverage: 'partial', embeddedChunks: 2, totalChunks: 3 },
      payload: {
        queries: expect.arrayContaining([
          expect.objectContaining({ query: 'saffron', outcome: 'lexical_match' }),
        ]),
      },
    });
    const body = JSON.parse(reply.content[0].text);
    expect(body.payload.queries.at(-1).results).toMatchObject([{ text: rows[2], score: 0.5 }]);
    expect(posts).toEqual(rows);
  });

  test('a hidden commit drains separately from the local literal reply', async () => {
    const { rows, url } = await article(3, 2);
    const store = jest.spyOn(EmbeddingIntegrationService.prototype, 'storeWithEmbeddings');
    const pool = await getPool();
    const run = pool.runInTransaction.bind(pool);
    let release!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    jest
      .spyOn(pool, 'runInTransaction')
      .mockImplementationOnce(run)
      .mockImplementationOnce(async fn => {
        const result = await run(fn);
        // SQL committed, but the writer has not acknowledged it to the reader.
        expireDeadline();
        await held;
        return result;
      });
    try {
      const reply = await withCall(
        () => handleReadFromPage({ url, query: 'saffron', maxResults: 1 }, logger),
        undefined,
        { pageMs: 4000 }
      );
      expect(indexCommitPending(url)).toBe(true);
      expect(reply.structuredContent).toMatchObject({
        retrieval: { method: 'lexical', semanticCoverage: 'failed' },
        payload: { queries: [{ results: [{ text: rows[2], score: 0.5 }] }] },
      });
      const { retrieval } = JSON.parse(reply.content[0].text);
      expect(retrieval).not.toHaveProperty('embeddedChunks');
      expect(retrieval).not.toHaveProperty('totalChunks');
    } finally {
      release();
      await Promise.allSettled([store.mock.results[0].value]);
    }
    expect(indexCommitPending(url)).toBe(false);
    const stored = await pool.withConnection(conn =>
      promisifyAll(conn, 'SELECT id FROM chunks WHERE embedding IS NOT NULL')
    );
    expect(stored).toHaveLength(3);
  });

  test.each([
    { query: 'sample', maxResults: 1, hits: [[1, 0.5]] },
    { query: 'saffron', maxResults: 1, hits: [[2, 0.5]] },
    {
      query: 'saffron',
      maxResults: 2,
      hits: [
        [2, 0.5],
        [0, 1],
      ],
    },
  ])(
    'ranks $query with $maxResults slots when time remains after rollback',
    async ({ query, maxResults, hits }) => {
      const { rows, url, replies, posts, responses } = await article(3, 1, '304');
      replies.set(rows[0], [[1, 0, 0]]);
      replies.set(query, [
        [1, 0, 0],
        [1, 0, 0],
      ]);
      const pool = await getPool();
      const run = pool.runInTransaction.bind(pool);
      jest
        .spyOn(pool, 'runInTransaction')
        .mockImplementationOnce(run)
        .mockImplementationOnce(fn =>
          run(async conn => {
            await fn(conn);
            throw new TimeoutError('timeout', 0);
          })
        );
      for (const forceRefresh of [true, false]) {
        const reply = await handleReadFromPage({ url, query, maxResults, forceRefresh }, logger);
        expect(reply.structuredContent).toMatchObject({
          retrieval: {
            method: 'hybrid',
            semanticCoverage: 'partial',
            embeddedChunks: 1,
            totalChunks: 3,
          },
          payload: {
            queries: [
              { method: 'hybrid', results: hits.map(([i, score]) => ({ text: rows[i], score })) },
            ],
          },
        });
      }
      expect(responses.slice(-2)).toEqual([200, 304]);
      expect(posts.filter(text => text === query)).toHaveLength(2);
    }
  );

  test('a delayed prefix write expires before lexical publication and before POST two', async () => {
    const { rows, url, posts, replies } = await article(3, 2);
    replies.set(rows[2], ['stall']);
    const pool = await getPool();
    jest.spyOn(pool, 'runInTransaction').mockImplementationOnce(async () => {
      expireDeadline();
      throw scope().signal.reason;
    });
    const reply = await withCall(
      () => handleReadFromPage({ url, query: 'saffron', maxResults: 1 }, logger),
      undefined,
      { pageMs: 4000 }
    );
    expect(reply.structuredContent).toMatchObject({
      payload: {
        queries: [{ outcome: 'lexical_match', results: [{ text: rows[2], score: 0.5 }] }],
      },
    });
    expect(posts).toEqual(rows.slice(0, 2));
  });

  test('a single transient query keeps its mixed batch when the next POST stalls', async () => {
    const { rows, url, replies } = await article(30, 6, 'transient');
    replies.set(rows[5], ['stall']);
    await withCall(
      async () => {
        const reply = await handleReadFromPage({ url, query: 'cobalt', maxResults: 1 }, logger);
        expect(reply.structuredContent).toMatchObject({
          retrieval: { semanticCoverage: 'partial', embeddedChunks: 5, totalChunks: 30 },
          payload: {
            queries: [{ outcome: 'semantic_match', results: [{ text: rows[3], score: 1 }] }],
          },
        });
        expect(scope().budget.used).toMatchObject({ queries: 1, embeddingInputs: 12 });
      },
      undefined,
      { pageMs: 4000 }
    );
  });

  test('a later byte limit leaves the first transaction paid and committed', async () => {
    const { url, posts } = await fixture('fresh');
    const provider = new HttpEmbeddingProvider({
      type: 'http',
      serverUrl: process.env.EMBEDDING_SERVER_URL,
      apiKey: process.env.EMBEDDING_SERVER_API_KEY,
      modelName: process.env.EMBEDDING_MODEL_NAME,
      batchSize: 2,
    });
    const chunks = Array.from('abcdef', text => ({
      id: text,
      text,
      tokens: 1,
      sectionPath: [],
      overlapTokens: 0,
    }));
    await withCall(
      async () => {
        await new EmbeddingIntegrationService(provider).storeWithEmbeddings(url, chunks);
        expect(posts).toEqual(['a', 'b', 'c', 'd']);
        expect(scope().budget.used).toMatchObject({ embeddingInputs: 4, chunks: 6, textBytes: 19 });
        expect(await getAllChunksByUrl(url)).toMatchObject(
          chunks.map(({ text }, i) => ({ text, embedded: i < 2 }))
        );
      },
      undefined,
      { textBytes: 25 }
    );
  });

  test('a retry leaves the last batch unsent and stored vectors are paid once', async () => {
    const { url, posts, replies } = await fixture('fresh');
    const provider = new HttpEmbeddingProvider({
      type: 'http',
      serverUrl: process.env.EMBEDDING_SERVER_URL,
      apiKey: process.env.EMBEDDING_SERVER_API_KEY,
      modelName: process.env.EMBEDDING_MODEL_NAME,
      batchSize: 2,
    });
    const chunks = ['a', 'b', 'c', 'd', 'e', 'f'].map(text => ({
      id: text,
      text,
      tokens: 1,
      sectionPath: [],
      overlapTokens: 0,
    }));
    replies.set('c', [503, [1, 0]]);
    await withCall(
      async () => {
        await new EmbeddingIntegrationService(provider).storeWithEmbeddings(url, chunks);
        expect(posts).toEqual(['a', 'b', 'c', 'd', 'c', 'd']);
        expect(scope().budget.used).toMatchObject({
          embeddingInputs: 6,
          chunks: 6,
          textBytes: 6 + Buffer.byteLength('[[1,0],[1,0],[1,0],[1,0]]'),
        });
        expect(await getAllChunksByUrl(url)).toMatchObject(
          chunks.map(({ text }, i) => ({ text, embedded: i < 4 }))
        );
      },
      undefined,
      { embeddingInputs: 6 }
    );
  });
});

const fallback = {
  outcome: 'lexical_match',
  method: 'lexical',
  warnings: ['embedding_unavailable'],
  results: [{ score: 0.5, text: expect.stringContaining('needle') }],
};
const hybrid = { outcome: 'hybrid_match', method: 'hybrid', results: [{ score: 1 }] };
const miss = { outcome: 'no_match', method: 'hybrid', results: [], note: 'no_match' };

// §8.7.1 outcomes, independence, warnings and absence through the serialized page tool.
describe.each(routes)('%s', route => {
  test.each([1e-30, 1e20])('identical vectors at %s retain cosine one (#56)', async magnitude => {
    const { read } = await fixture(route, {}, [magnitude, 0]);
    const result = await read(['synonym']);
    expect(result.queries).toMatchObject([
      { outcome: 'semantic_match', method: 'semantic', results: [{ score: 1 }] },
    ]);
    expect(result.note).toBeUndefined();
    expect(result.warnings ?? []).toEqual([]);
  });

  test('semantic_match, hybrid_match and completed no_match retain independent scores and notes', async () => {
    const { read, replies } = await fixture(route);
    replies.set('missing', [[0, 1]]);
    const result = await read(['synonym', 'needle', 'missing']);
    expect(result.queries).toMatchObject([
      { query: 'synonym', outcome: 'semantic_match', method: 'semantic', results: [{ score: 1 }] },
      { query: 'needle', ...hybrid },
      { query: 'missing', ...miss },
    ]);
    expect(result.note).toBeUndefined();
    expect(result.warnings ?? []).toEqual([]);
  });

  test('completed semantic miss plus lexical hit is lexical_match without degradation (#53)', async () => {
    const { read, replies } = await fixture(route);
    replies.set('needle', [[0, 1]]);
    const result = await read(['needle']);
    expect(result.queries).toMatchObject([
      { outcome: 'lexical_match', method: 'lexical', results: [{ score: 0.5 }] },
    ]);
    expect(result.queries[0].warnings ?? []).toEqual([]);
    expect(result.warnings ?? []).toEqual([]);
    expect(result.note).toBeUndefined();
  });

  test('absence requires every query to miss both paths', async () => {
    const { read, replies } = await fixture(route);
    replies.set('missing', [
      [0, 1],
      [0, 1],
      [0, 1],
    ]);
    replies.set('absent', [
      [0, 1],
      [0, 0],
    ]);
    const complete = await read(['missing', 'absent']);
    expect(complete.queries).toMatchObject([miss, miss]);
    expect(complete.note).toContain('no_relevant_content');
    const degraded = await read(['missing', 'absent']);
    expect(degraded.queries).toMatchObject([
      miss,
      {
        outcome: 'no_match',
        method: 'lexical',
        results: [],
        note: 'no_match',
        warnings: ['embedding_unavailable'],
      },
    ]);
    expect(degraded.warnings).toContain('embedding_unavailable');
    expect(degraded.note ?? '').not.toContain('no_relevant_content');
  });
  test('not_attempted has no method and cannot establish absence alongside a completed miss', async () => {
    const { read, replies } = await fixture(route);
    replies.set('missing', [[0, 1]]);
    const unfinished = await withCall(() => read(['missing', 'needle']), undefined, { queries: 1 });
    expect(unfinished.queries[0]).toMatchObject(miss);
    expect(unfinished.queries[1]).toEqual({
      query: 'needle',
      outcome: 'not_attempted',
      results: [],
      note: 'limit_exceeded',
    });
    expect(unfinished.note).toBeUndefined();
  });

  test('duplicate queries keep separate valid, zero, wrong-size and rejected attempts', async () => {
    const { read, replies } = await fixture(route);
    replies.set('needle', [[1, 0], [0, 0], [1, 0, 0], 400]);
    const result = await read(['needle', 'needle', 'needle', 'needle']);
    expect(result.queries).toMatchObject([hybrid, fallback, fallback, fallback]);
    expect(result.queries[0].warnings).toBeUndefined();
    expect(result.warnings).toContain('embedding_unavailable');
  });

  test.each([
    { reason: 'single 503', reply: 503, slots: 2 },
    { reason: 'retry exhaustion', reply: 503, slots: 3 },
    { reason: 'stalled embedding', reply: 'stall', slots: 2 },
    { reason: 'embedding input ceiling', reply: 503, slots: 4 },
  ] as const)(
    '$reason cannot consume a sibling first attempt (#43)',
    async ({ reason, reply, slots }) => {
      const { read, replies, posts } = await fixture(route, {
        MAX_QUERIES: String(slots),
        REQUEST_TIMEOUT_MS: reason === 'stalled embedding' ? '3000' : '6000',
        ...(reason === 'embedding input ceiling'
          ? { MAX_EMBEDDING_INPUTS: route === '304' ? '2' : '3' }
          : {}),
      });
      const control = await read(['sibling']);
      expect(control.queries[0]).toMatchObject(hybrid);
      posts.length = 0;
      replies.set('needle', reason === 'retry exhaustion' ? [503, 503, 503] : [reply]);
      const result = await read(['needle', 'sibling']);
      expect(result.queries[1]).toEqual(control.queries[0]);
      expect(result.queries[0]).toMatchObject(fallback);
      expect(result.warnings).toContain('embedding_unavailable');
      expect(posts.filter(p => p === 'sibling')).toHaveLength(1);
      expect(posts.filter(p => p === 'needle')).toHaveLength(reason === 'retry exhaustion' ? 2 : 1);
    }
  );

  test('a spare retry recovers without degrading either query', async () => {
    const { read, replies, posts } = await fixture(route, { MAX_QUERIES: '3' });
    replies.set('needle', [503]);
    const result = await read(['needle', 'sibling']);
    expect(result.queries).toMatchObject([hybrid, hybrid]);
    expect(result.warnings ?? []).toEqual([]);
    expect(posts.filter(p => p === 'needle')).toHaveLength(2);
  });
});

// NaN and infinity are supplied directly because JSON cannot encode them.
test.each([
  { name: 'zero', vector: [0, 0] },
  { name: 'NaN', vector: [1, NaN] },
  { name: 'infinity', vector: [1, Infinity] },
  { name: 'wrong dimension with matching caller hint', vector: [1, 0, 0] },
])('validity rejects $name before any database access (#44)', async ({ vector }) => {
  const { url, index } = await fixture('fresh');
  await index([['real', 'needle', [1, 0]]]);
  expect(await similaritySearch(url, [1, 0], 1, 2)).toMatchObject([{ id: 'real', score: 1 }]);
  const access = jest.spyOn(await getPool(), 'acquire');
  const [attempt] = await Promise.allSettled([similaritySearch(url, vector, 1, vector.length)]);
  expect(access).not.toHaveBeenCalled();
  expect(attempt.status).toBe('rejected');
});

test('304 selects the highest cosine over the entire index even at limit one (#50)', async () => {
  const { read, index, responses } = await fixture('304');
  await index([
    ['near', 'orthogonal', [0, 1]],
    ['best', 'parallel', [10, 0]],
  ]);
  const two = await read(['synonym'], 2);
  expect(two.queries[0]).toMatchObject({
    outcome: 'semantic_match',
    results: [{ id: 'best', score: 1 }],
  });
  const one = await read(['synonym'], 1);
  expect(responses).toEqual([200, 304, 304]);
  expect(one.queries).toEqual(two.queries);
  expect(one.note).toBeUndefined();
});

test('304 hybrid merge counts both consolidated sources once and retains unique lexical evidence (#51)', async () => {
  const { read, index, responses } = await fixture('304');
  const overlap =
    'needle evidence enables computers to learn and improve from experience without being explicitly programmed.';
  await index([
    ['a', 'Machine learning is a subset of artificial intelligence. ' + overlap, [1, 0]],
    [
      'b',
      overlap + ' It focuses on the development of algorithms and statistical models.',
      [0.95, 0.1],
    ],
    ['c', 'needle in independent material', [0, 1]],
  ]);
  const result = await read(['needle'], 2);
  expect(responses).toEqual([200, 304]);
  const merged = result.queries[0].results[0];
  expect(merged.text).toContain(
    'It focuses on the development of algorithms and statistical models.'
  );
  expect(merged.text).toContain(overlap);
  expect(merged).not.toHaveProperty('sourceChunkIds');
  expect(result.queries[0]).toMatchObject({
    outcome: 'hybrid_match',
    method: 'hybrid',
    results: [
      { text: expect.stringContaining('Machine learning is a subset of artificial intelligence.') },
      { id: 'c', text: 'needle in independent material', score: 0.5 },
    ],
  });
});

test('304 ranks a merged maximum above a competing cosine (#50, #57)', async () => {
  const { read, index, responses } = await fixture('304');
  const overlap = 'Computers learn from examples and improve with experience.';
  await index([
    ['a', 'Start ' + overlap, [1, 0]],
    ['b', overlap + ' Final', [4, 3]],
    ['c', 'Unrelated material', [3, 1]],
  ]);
  const expected = {
    score: 1,
    scoreKind: 'merged_max',
    sourceScores: [
      { id: 'a', score: 1 },
      { id: 'b', score: expect.closeTo(0.8, 6) },
    ],
  };
  // The competing cosine falls between the merged average and its best source.
  const ranked = [expected, { id: 'c', score: expect.closeTo(0.948683, 6) }];
  const result = await read(['synonym'], 3);
  expect(result.queries[0].results).toMatchObject(ranked);
  const search = JSON.parse(
    (await handleWebSearch({ query: 'synonym' }, logger)).content[0].text
  ).payload;
  const item = search.queries[0].result.items[0];
  expect(item.inPageMatchingReferences.relevantChunks).toMatchObject(ranked);
  expect(responses).toEqual([200, 304, 304]);
});

test('304 word overlap retains the only lexical suffix with spare capacity (#51)', async () => {
  const { read, index } = await fixture('304');
  const common = 'learning algorithms improve through repeated observations';
  await index([
    ['a', 'First ' + common + ' needle', [1, 0]],
    ['b', 'Second ' + common + ' conclusion', [4, 3]],
  ]);
  const result = await read(['needle'], 3);
  expect(result.queries[0]).toMatchObject({ outcome: 'hybrid_match', method: 'hybrid' });
  const texts = result.queries[0].results.map(chunk => chunk.text);
  expect(texts.filter(text => text.includes('needle'))).toHaveLength(1);
  expect(texts.join(' ')).toContain('conclusion');
  expect(result.warnings ?? []).toEqual([]);
});

test.each([
  { ceiling: 'queries', MAX_QUERIES: '3', MAX_EMBEDDING_INPUTS: '4' },
  { ceiling: 'inputs', MAX_QUERIES: '4', MAX_EMBEDDING_INPUTS: '3' },
])('serial batches keep a fixed retry allocation under three $ceiling (#43)', async settings => {
  const { read, replies, posts } = await fixture('304', {
    MAX_QUERIES: settings.MAX_QUERIES,
    MAX_EMBEDDING_INPUTS: settings.MAX_EMBEDDING_INPUTS,
  });
  for (const order of orders) {
    replies.set('sibling', [503, [1, 0]]);
    const control = await read(order);
    replies.set('needle', [503, [1, 0]]);
    replies.set('sibling', [503, [1, 0]]);
    posts.length = 0;
    const contested = await withCall(async () => {
      const result = await read(order);
      expect(scope().budget.used).toMatchObject({ queries: 3, embeddingInputs: 3 });
      return result;
    });
    const sibling = order.indexOf('sibling');
    expect(contested.queries[sibling]).toEqual(control.queries[sibling]);
    expect(contested.queries[sibling]).toMatchObject({ query: 'sibling', ...fallback });
    const needle = contested.queries[order.indexOf('needle')];
    expect(needle).toMatchObject({ query: 'needle', ...hybrid });
    expect(needle.warnings).toBeUndefined();
    expect(contested.warnings).toEqual(['embedding_unavailable']);
    expect(posts).toEqual(
      sibling === 1 ? ['needle', 'needle', 'sibling'] : ['sibling', 'needle', 'needle']
    );
  }
});

test('a stalled sibling cannot change the time available for a funded retry (#55)', async () => {
  const { read, replies, posts } = await fixture('304', {
    MAX_QUERIES: '4',
    MAX_EMBEDDING_INPUTS: '4',
    REQUEST_TIMEOUT_MS: '2600',
  });
  jest.spyOn(Math, 'random').mockReturnValue(0.9); // 1400 ms backoff
  for (const [first, second] of orders) {
    replies.set(second, [503, [1, 0]]);
    const immediate = await read([first, second]);
    replies.set(first, ['stall']);
    replies.set(second, [503, [1, 0]]);
    posts.length = 0;
    const stalled = await read([first, second]);
    expect(stalled.queries[1]).toEqual(immediate.queries[1]);
    expect(stalled.queries).toMatchObject([fallback, fallback]);
    expect(posts).toEqual([first, second]);
  }
  // A retry that fits the same slice must still run after a stall.
  jest.spyOn(Math, 'random').mockReturnValue(0);
  replies.set('needle', ['stall']);
  replies.set('sibling', [503, [1, 0]]);
  posts.length = 0;
  expect((await read(['needle', 'sibling'])).queries).toMatchObject([fallback, hybrid]);
  expect(posts).toEqual(['needle', 'sibling', 'sibling']);
});

test('same-hash rebuild during admission never ranks a stale width (#44)', async () => {
  const { url, index } = await fixture('fresh');
  await index([['old', 'needle', [1, 0]]]);
  const pool = await getPool();
  // Hold the only lease and queue the rebuild before starting the width-2 read.
  // The read validates against the old admission before either can access DuckDB.
  const lease = await pool.acquire();
  const statements = jest.spyOn(lease, 'all');
  const acquire = pool.acquire.bind(pool);
  let queued!: () => void;
  const waiting = new Promise<void>(resolve => (queued = resolve));
  jest.spyOn(pool, 'acquire').mockImplementationOnce(() => {
    const connection = acquire();
    queued();
    return connection;
  });
  const rebuild = replaceChunksForUrl(
    url,
    [{ id: 'new', text: 'needle', tokens: 1, embedding: [1, 0, 0] }],
    {
      document: { content_hash: 'contract' },
      embeddingConfig: { modelName: original.EMBEDDING_MODEL_NAME!, dimension: 3 },
    }
  );
  await waiting;
  const stale = Promise.allSettled([similaritySearch(url, [1, 0], 1, 2)]);
  pool.release(lease);
  await rebuild;
  expect(await stale).toMatchObject([{ status: 'rejected', reason: expect.any(EmbeddingError) }]);
  expect(statements.mock.calls.filter(([sql]) => sql.includes('<=>'))).toHaveLength(0);
  expect(await similaritySearch(url, [1, 0, 0], 1)).toMatchObject([{ id: 'new', score: 1 }]);
});

test('two leases keep the ranking snapshot across a rebuild after width validation (#58)', async () => {
  const { url, index } = await fixture('fresh', { CONCURRENCY: '2' });
  await index([['old', 'needle', [1, 0]]]);
  const pool = await getPool();
  const writer = await pool.acquire();
  const reader = await pool.acquire();
  const all = reader.all.bind(reader);
  let rebuilt = false;
  // Interpose at the SQL boundary after the width check. Use a second lease
  // directly so the pool's transaction queue cannot serialize away the race.
  jest.spyOn(reader, 'all').mockImplementation((...args) => {
    if (!args[0].includes('<=>')) return all(...args);
    const rebuild = async () => {
      await promisifyRun(writer, 'BEGIN');
      await ensureEmbeddingConfigOnConnection(writer, original.EMBEDDING_MODEL_NAME!, 3);
      await promisifyRun(writer, 'COMMIT');
      rebuilt = true;
    };
    const done = args.at(-1);
    if (typeof done !== 'function') throw new Error('Missing ranking callback');
    void rebuild().then(() => all(...args), done);
  });
  pool.release(reader);
  try {
    expect(await similaritySearch(url, [1, 0], 1)).toMatchObject([{ id: 'old', score: 1 }]);
    expect(rebuilt).toBe(true);
  } finally {
    pool.release(writer);
  }
});

test.each([true, false])(
  'minimal=%s enrichment cannot spend a sibling query on a retry (#54)',
  async minimal => {
    const { replies, posts, searches } = await fixture('transient', { MAX_QUERIES: '4' });
    for (const [first, second] of orders) {
      replies.set(first, [503, [1, 0]]);
      posts.length = searches.length = 0;
      const response = await handleWebSearch({ query: [first, second], minimal }, logger);
      const result = JSON.parse(response.content[0].text).payload;
      expect(searches).toHaveLength(2);
      const sibling = result.queries[1].result.items[0];
      expect(sibling.retrieval).toEqual({ outcome: 'hybrid_match', method: 'hybrid' });
      expect(sibling.inPageMatchingReferences.relevantChunks).toMatchObject([{ score: 1 }]);
      expect(sibling.warnings).toBeUndefined();
      const failed = result.queries[0].result.items[0];
      expect(failed.retrieval).toEqual({ outcome: 'lexical_match', method: 'lexical' });
      expect(failed.inPageMatchingReferences.relevantChunks).toMatchObject([{ score: 0.5 }]);
      expect(failed.warnings).toEqual(['embedding_unavailable']);
      expect(result.warnings).toEqual(['embedding_unavailable']);
      expect(posts.filter(text => text === first || text === second)).toEqual([first, second]);
    }
  }
);

const replaySeeds = [56, 59, 60, 61, 62, 543, 6001, 20261213];
test.each(replaySeeds)('cold and warm retained permutations seed %i (#64, #67)', async seed => {
  const { url, posts, responses } = await fixture('304', {
    CONCURRENCY: String(1 + (seed % 2)),
    MAX_EMBEDDING_INPUTS: '3',
  });
  const search = async (query: string[]) => {
    posts.length = responses.length = 0;
    const response = await handleWebSearch({ query, minimal: !!(seed & 2) }, logger);
    const result = JSON.parse(response.content[0].text).payload;
    const items = orders[0].map(name => {
      const item = result.queries[query.indexOf(name)].result.items[0];
      return {
        ...item.retrieval,
        warnings: item.warnings,
        results: item.inPageMatchingReferences.relevantChunks,
      };
    });
    return { items, warnings: result.warnings, responses: [...responses], inputs: posts.length };
  };
  const warm = await search(orders[0]);
  expect(warm).toMatchObject({ items: [hybrid, hybrid], responses: [304, 304], inputs: 2 });
  expect(await search(orders[1])).toEqual(warm);
  const cold = [];
  for (const order of orders) {
    invalidateRecord('index:' + url);
    cold.push(await search(order));
  }
  expect(cold[0]).toEqual(cold[1]);
  expect(cold[0]).toMatchObject({
    items: [hybrid, fallback],
    warnings: ['embedding_unavailable'],
    responses: [200, 200],
    inputs: 2,
  });
});

test.each(replaySeeds)('direct 304 output shares seed %i (#65, #67)', async seed => {
  const { url, read, replies } = await fixture('304', { CONCURRENCY: String(1 + (seed % 2)) });
  const small = 'sibling'.padEnd(90 + (seed % 10), 'b');
  await replaceChunksForUrl(
    url,
    [
      { id: 'large', text: 'a'.repeat(420), tokens: 120, embedding: [1, 0] },
      { id: 'small', text: small, tokens: 120, embedding: [0, 1] },
    ],
    {
      document: { etag: '"contract"', content_hash: 'contract' },
      embeddingConfig: { modelName: original.EMBEDDING_MODEL_NAME!, dimension: 2 },
    }
  );
  const attempt = (order: string[], fail: boolean) =>
    withCall(
      async () => {
        replies.set('other', [fail ? 400 : [1, 0]]);
        replies.set('sibling', [[0, 1]]);
        const result = await read(order);
        const sibling = result.queries[order.indexOf('sibling')];
        expect(sibling).toMatchObject(hybrid);
        expect(sibling.warnings).toBeUndefined();
        expect(scope().budget.used.textBytes).toBe(420 + 2 * small.length + (fail ? 7 : 14));
        return {
          sibling,
          other: result.queries[order.indexOf('other')],
          warnings: result.warnings,
        };
      },
      undefined,
      { textBytes: 1000 }
    );
  const order = ['other', 'sibling'];
  const control = await attempt(order, true);
  const success = await attempt(order, false);
  expect(success.sibling).toEqual(control.sibling);
  expect(success.other).toMatchObject({ note: 'limit_exceeded', results: [] });
  expect(await attempt([...order].reverse(), false)).toEqual(success);
  expect(await attempt([...order].reverse(), true)).toEqual(control);
});

test.each(replaySeeds)('duplicate occurrence permutations seed %i (#67)', async seed => {
  const { read, posts } = await fixture('304', { CONCURRENCY: String(1 + (seed % 2)) });
  const run = async (query: string[]) => {
    posts.length = 0;
    const page = await withCall(() => read(query), undefined, { embeddingInputs: 1 });
    expect(page.queries.map(entry => entry.query)).toEqual(query);
    expect(posts).toEqual(['needle']);
    const entries = page.queries.sort((a, b) => a.query.localeCompare(b.query));
    expect(entries).toMatchObject([hybrid, fallback, fallback]);
    expect(page.warnings).toEqual(['embedding_unavailable']);
    return entries;
  };
  const prior = await run(['needle', 'needle', 'sibling']);
  expect(await run(['sibling', 'needle', 'needle'])).toEqual(prior);
  expect(await run(['needle', 'sibling', 'needle'])).toEqual(prior);
});

test('a document retry stays within its web query’s embedding inputs (#54)', async () => {
  const { read, replies, posts } = await fixture('fresh', { MAX_EMBEDDING_INPUTS: '4' });
  await read(['warmup']);
  const document = posts[0];
  replies.set(document, [503, [1, 0]]);
  posts.length = 0;
  await withCall(async () => {
    const response = await handleWebSearch({ query: ['needle', 'sibling'] }, logger);
    const result = JSON.parse(response.content[0].text).payload;
    expect(result.queries[0].result.items[0].warnings).toEqual(['embedding_unavailable']);
    const sibling = result.queries[1].result.items[0];
    expect(sibling.retrieval).toEqual({ outcome: 'hybrid_match', method: 'hybrid' });
    expect(sibling.warnings).toBeUndefined();
    expect(posts).toEqual([document, document, document, 'sibling']);
    expect(scope().budget.used).toMatchObject({ queries: 3, embeddingInputs: 4 });
  });
});

test('a stalled enrichment leaves time for a sibling on the same retained URL (#54, #55)', async () => {
  const { replies } = await fixture('304', { CONCURRENCY: '2', REQUEST_TIMEOUT_MS: '2600' });
  replies.set('needle', ['stall']);
  const response = await handleWebSearch({ query: ['needle', 'sibling'] }, logger);
  const result = JSON.parse(response.content[0].text).payload;
  const sibling = result.queries[1].result.items[0];
  expect(sibling.retrieval).toEqual({ outcome: 'hybrid_match', method: 'hybrid' });
  expect(sibling.inPageMatchingReferences.relevantChunks).toMatchObject([{ score: 1 }]);
  expect(sibling.warnings).toBeUndefined();
});

test.each([true, false])(
  'minimal=%s enrichment preserves degradation at item and request levels',
  async minimal => {
    await fixture('transient', { ALLOW_EMBEDDING_DISCLOSURE: 'false' });
    const result = JSON.parse(
      (await handleWebSearch({ query: 'needle', minimal }, logger)).content[0].text
    ).payload;
    expect(result.warnings).toContain('embedding_unavailable');
    const item = result.queries[0].result.items[0];
    expect(item.warnings).toContain('embedding_unavailable');
    expect(item.retrieval).toMatchObject({ outcome: 'lexical_match', method: 'lexical' });
    expect(item.inPageMatchingReferences.relevantChunks[0].text).toContain('needle');
  }
);

test.each(['batch', 'single'])(
  'Google %s reserves once per logical query across retries (#68)',
  async mode => {
    const attempts = new Map<string, number>();
    const endpoint = await listen((req, res) => {
      const query = new URL(req.url!, 'http://localhost').searchParams.get('q')!;
      const count = (attempts.get(query) ?? 0) + 1;
      attempts.set(query, count);
      res.writeHead(count === 1 ? 503 : 200).end('{"items":[]}');
    });
    process.env = {
      ...original,
      ALLOW_SEARCH_DISCLOSURE: 'true',
      SEARCH_PROVIDER_URL: endpoint,
      CONCURRENCY: '2',
    };
    clearEnvironmentCache();
    await authorizeEndpoints();
    const client = new GoogleClient(
      original.SEARCH_ENGINE_API_KEY!,
      original.GOOGLE_SEARCH_ENGINE_ID!,
      logger,
      2
    );
    const reserve = jest.spyOn(client.rate, 'reserve');
    await withCall(async () => {
      const queries = ['needle', 'sibling'];
      const results =
        mode === 'batch'
          ? (await client.search(queries)).queries
          : (await Promise.all(queries.map(query => client.search(query)))).flatMap(
              response => response.queries
            );
      expect(results).toMatchObject(
        queries.map(query => ({ query, result: { provider: 'google' } }))
      );
      expect(Object.fromEntries(attempts)).toEqual({ needle: 2, sibling: 2 });
      expect(scope().budget.used.queries).toBe(4);
      expect(reserve).toHaveBeenCalledTimes(2);
      expect(await client.rate.current()).toMatchObject({ remainingPoints: 0 });
    });
  }
);

test.each(['google', 'tavily'])(
  'only the admitted %s submission spends a query (#52)',
  async provider => {
    const { searches } = await fixture('transient', {
      MAX_QUERIES: '2',
      SEARCH_PROVIDER: provider,
    });
    const client = () =>
      provider === 'tavily'
        ? new TavilySearchProvider(original.SEARCH_ENGINE_API_KEY!, 1, logger)
        : new GoogleClient(
            original.SEARCH_ENGINE_API_KEY!,
            original.GOOGLE_SEARCH_ENGINE_ID!,
            logger,
            1
          );
    await withCall(async () => {
      await Promise.allSettled([client().search('first'), client().search('second')]);
      expect(searches).toHaveLength(1);
      expect(scope().budget.used.queries).toBe(1);
      await client().search('remaining');
      expect(searches).toHaveLength(2);
      expect(scope().budget.used.queries).toBe(2);
    });
  }
);

describe.each(routes)('%s unit cosine (#56)', route => {
  test.each([
    { doc: [5, 7], query: [5, 7], threshold: '1', score: 1 },
    { doc: [4, 3], query: [1, 0], threshold: '0.8', score: 0.7999999928474427 },
  ])('exact FLOAT roundtrip at threshold $threshold', async ({ doc, query, threshold, score }) => {
    const { read, replies, url } = await fixture(route, { SIMILARITY_THRESHOLD: threshold }, doc);
    replies.set('synonym', [query]);
    const result = await read(['synonym']);
    if (route !== 'transient') {
      const actual = await (
        await getPool()
      ).withConnection(conn =>
        promisifyAll(conn, 'SELECT embedding[1] AS x, embedding[2] AS y FROM chunks')
      );
      const rows = await similaritySearch(url, query, 1);
      const [x, y] = unitVector(doc);
      expect(actual).toEqual([{ x, y }]);
      expect(rows[0].score).toBe(score);
    }
    expect(result.queries[0]).toMatchObject(
      score === 1
        ? { outcome: 'semantic_match', method: 'semantic', results: [{ score: 1 }] }
        : miss
    );
    expect(result.warnings).toBeUndefined();
  });
  test('oblique roundtrip score before filtering', async () => {
    const { read, replies } = await fixture(route, {}, [4, 3]);
    replies.set('synonym', [[1, 0]]);
    expect((await read(['synonym'])).queries[0].results[0].score).toBe(0.7999999928474427);
  });

  test.each([
    { scale: 'FLOAT subnormal', vector: [8e-46, 7e-46, 7e-46, 7e-46] },
    { scale: 'roundoff', vector: [1, 1, 1, 1, 1] },
    { scale: 'minimum DOUBLE', vector: [Number.MIN_VALUE, Number.MIN_VALUE] },
    { scale: 'maximum DOUBLE', vector: [Number.MAX_VALUE, Number.MAX_VALUE] },
  ])('parallel $scale vectors stay bounded and match', async ({ vector }) => {
    const { read } = await fixture(route, {}, vector);
    const result = await read(['synonym']);
    expect(result.queries[0].outcome).toBe('semantic_match');
    const score = result.queries[0].results[0].score!;
    expect(score).toBeLessThanOrEqual(1);
    expect(1 - score).toBeLessThanOrEqual(1e-6);
    expect(result.note).toBeUndefined();
    expect(result.warnings).toBeUndefined();
  });

  test('identical directions survive a threshold of one', async () => {
    const { read } = await fixture(route, { SIMILARITY_THRESHOLD: '1' }, [1, 1]);
    expect((await read(['synonym'])).queries[0]).toMatchObject({
      outcome: 'semantic_match',
      results: [{ score: 1 }],
    });
  });

  test('changing only query scale preserves an oblique cosine', async () => {
    const { read, replies } = await fixture(route, {}, [4, 3]);
    replies.set('synonym', [[1e300, 0]]);
    const result = await read(['synonym']);
    expect(result.queries[0].outcome).toBe('semantic_match');
    expect(Math.abs(result.queries[0].results[0].score! - 0.8)).toBeLessThanOrEqual(1e-6);
  });
});

test('legacy FLOAT indexes are rebuilt from new embeddings, even at the same width (#56)', async () => {
  const { url, index } = await fixture('fresh');
  await index([['legacy', 'old', [1, 0]]]);
  const pool = await getPool();
  await pool.runInTransaction(async conn => {
    await promisifyRun(conn, "DELETE FROM meta WHERE key='embedding_format'");
    await promisifyRun(conn, 'UPDATE chunks SET embedding = [1e-45, 0]::FLOAT[2]');
  });
  const other = url + '/new';
  await replaceChunksForUrl(
    other,
    [{ id: 'new', text: 'new', tokens: 1, embedding: [8e-46, 7e-46] }],
    {
      embeddingConfig: { modelName: original.EMBEDDING_MODEL_NAME!, dimension: 2 },
    }
  );
  expect(await getDocument(url)).toBeNull();
  expect(await similaritySearch(url, [1, 0], 1)).toEqual([]);
  expect(await similaritySearch(other, [8, 7], 1)).toMatchObject([{ score: expect.closeTo(1, 6) }]);
  await index([['rebuilt', 'old', [8e-46, 7e-46]]]);
  for (const key of [url, other])
    expect(await similaritySearch(key, [8, 7], 1)).toMatchObject([{ score: expect.closeTo(1, 6) }]);
});
