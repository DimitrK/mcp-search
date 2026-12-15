import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { clearEnvironmentCache, getDatabasePath } from '../../src/config/environment';
import * as http from '../../src/core/content/httpContentFetcher';
import { fetchAndPersistDocument } from '../../src/core/content/httpFetchAndPersist';
import { getPageText } from '../../src/core/content/pageTextCache';
import { SimilaritySearchManager } from '../../src/core/similarity/similaritySearchManager';
import { indexGeneration } from '../../src/core/security/policy';
import { assertDirectoryScope } from '../../src/core/security/persistence';
import { track, withCall } from '../../src/core/security/budget';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { mcpServer } from '../../src/mcp/mcpServer';
import { GoogleClient } from '../../src/core/search/googleClient';
import { EmbeddingIntegrationService } from '../../src/core/vector/embeddingIntegrationService';
import { HttpEmbeddingProvider } from '../../src/core/vector/providers/httpEmbeddingProvider';
import * as store from '../../src/core/vector/store';
import { promisifyAll } from '../../src/core/vector/store/connection';
import * as worker from '../../src/core/vector/store/worker/db-client';
import { closeGlobalPool, getPool } from '../../src/core/vector/store/pool';
import { handleReadFromPage } from '../../src/handlers/readFromPage';
import { handleWebSearch } from '../../src/handlers/webSearch';
import { createLogger } from '../../src/utils/logger';
import { sha256Hex } from '../../src/utils/contentHash';

const original = process.env;
const logger = createLogger({ write() {} });
const url = 'https://example.test/article';
const text = Array.from({ length: 14 }, (_, i) => 'marigold ' + i + '.').join(' ');
const body = { bodyText: '<article>' + text + '</article>', statusCode: 200, etag: 'v1' };
const unchanged = { bodyText: '', statusCode: 304, notModified: true };
const chunk = { id: 'one', text, tokens: 40, sectionPath: [], overlapTokens: 0 };
const config = { modelName: 'fixture', dimension: 2 };
let data: string;
function configure(scope = 'alpha', dir = data) {
  process.env = {
    ...original,
    DATA_DIR: dir,
    VECTOR_DB_MODE: 'inline',
    DEPLOYMENT_SCOPE: scope,
    DEPLOYMENT_CLASSIFICATION: 'public',
    INPUT_CLASSIFICATION: 'public',
    DOCUMENT_CLASSIFICATION: 'public',
    ALLOW_RETENTION: 'true',
    ALLOW_EMBEDDING_DISCLOSURE: 'true',
    EMBEDDING_MODEL_NAME: config.modelName,
    EMBEDDING_TOKENS_SIZE: '16',
  };
  clearEnvironmentCache();
}
beforeEach(async () => {
  data = await mkdtemp(join(process.cwd(), '.i2a-'));
  configure();
  jest.spyOn(http, 'fetchUrl').mockResolvedValue(body);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await closeGlobalPool();
  process.env = original;
  clearEnvironmentCache();
  await rm(data, { recursive: true, force: true });
});

async function read(options: object = { query: 'marigold' }) {
  const result = await handleReadFromPage({ url, ...options }, logger);
  const body = JSON.parse(result.content[0].text);
  expect(body).toEqual(result.structuredContent);
  expect(body).not.toHaveProperty('provenance');
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
    4 * Number(process.env.MAX_RESPONSE_TOKENS ?? 2000)
  );
  return body.payload ? { ...body.payload, retrieval: body.retrieval } : body;
}
function service() {
  return new EmbeddingIntegrationService(
    new HttpEmbeddingProvider({
      type: 'http',
      serverUrl: 'https://example.test',
      apiKey: 'fixture',
      modelName: config.modelName,
    })
  );
}
function index(hash = sha256Hex(text)) {
  return store.replaceChunksForUrl(url, [{ ...chunk, embedding: [1, 0] }], {
    document: { content_hash: hash, etag: 'v1' },
    embeddingConfig: config,
  });
}
async function physical(sql: string) {
  return (await getPool()).withConnection(c => promisifyAll(c, sql));
}
async function restart() {
  await closeGlobalPool();
  const stdout = execFileSync(
    process.execPath,
    ['--import', 'tsx', 'test/fixtures/persistenceRestart.ts', url],
    { env: process.env, encoding: 'utf8' }
  );
  const result = JSON.parse(stdout.trim().split('\n').at(-1)!);
  expect(result.pid).not.toBe(process.pid);
  return result;
}

describe.each(['inline', 'thread', 'process'])('round 4 B4 %s cancellation', mode => {
  test.each(['same hash', 'changed hash', 'delete', 'chunks'])('after %s COMMIT', async action => {
    process.env.VECTOR_DB_MODE = mode;
    process.env.VECTOR_DB_RESTART_ON_CRASH = 'true';
    process.env.VECTOR_DB_WORKER_PATH = join(
      process.cwd(),
      'src/core/vector/store/worker/db-worker.js'
    );
    clearEnvironmentCache();
    const connect = jest.spyOn(worker, 'connectToWorker');
    const page = (title: string) => ({
      ...body,
      bodyText:
        '<html><head><title>' + title + '</title></head><body>' + body.bodyText + '</body></html>',
    });
    jest
      .mocked(http.fetchUrl)
      .mockResolvedValueOnce(page('Old title'))
      .mockResolvedValue(page('New title'));
    jest
      .spyOn(HttpEmbeddingProvider.prototype, 'embed')
      .mockImplementation(async texts => texts.map(() => [1, 0]));
    await read();
    const old = indexGeneration(url)!;
    expect(old.incomplete).toBe(false);
    expect(getPageText(url)?.metadata.title).toBe('Old title');
    const controller = new AbortController();
    if (mode === 'inline') {
      const run = DuckDBConnection.prototype.run;
      jest.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(async function (
        this: DuckDBConnection,
        sql,
        ...params
      ) {
        const result = await run.call(this, sql, ...params);
        if (sql === 'COMMIT') controller.abort();
        return result;
      });
    } else {
      const session = await worker.connectToWorker();
      connect.mockResolvedValueOnce({
        ...session,
        dbRun: async (sql, params) => {
          await session.dbRun(sql, params);
          if (sql === 'COMMIT') controller.abort();
        },
      });
    }
    const hash = action === 'changed hash' ? 'replacement' : old.identity;
    await expect(
      withCall(() => {
        if (action === 'delete') return store.deleteDocument(url);
        if (action === 'chunks') return store.upsertChunks([{ ...chunk, url, embedding: [0, 1] }]);
        return store.upsertDocument({ url, content_hash: hash, title: 'New title' });
      }, controller.signal)
    ).rejects.toThrow();
    expect(controller.signal.aborted).toBe(true);
    if (action === 'delete') {
      expect(
        await physical(
          'SELECT count(*)::INT AS docs, (SELECT count(embedding)::INT FROM chunks) AS n FROM documents'
        )
      ).toEqual([{ docs: 0, n: 0 }]);
    } else if (action === 'chunks') {
      expect(await physical("SELECT id FROM chunks WHERE id = 'one'")).toEqual([{ id: 'one' }]);
    } else {
      expect(await physical('SELECT title, content_hash FROM documents')).toEqual([
        { title: 'New title', content_hash: hash },
      ]);
    }
    const admission = indexGeneration(url);
    const cached = getPageText(url)?.metadata.title;
    const result = await read({ find: { pattern: 'marigold' } });
    expect({
      cached,
      title: result.title,
      fetches: jest.mocked(http.fetchUrl).mock.calls.length,
    }).toEqual({ cached: undefined, title: 'New title', fetches: 2 });
    if (action !== 'same hash') expect(admission).toBeUndefined();
  });
});

test.each(['alpha', 'bravo'])(
  'round 4 B2 equal literal hits with more escaping on %s',
  async escaped => {
    const path = (query: string) => '"'.repeat(query === escaped ? 2100 : 1350).padEnd(2100, 'x');
    await store.replaceChunksForUrl(
      url,
      [
        { ...chunk, text: 'unrelated', embedding: [1, 0] },
        ...['alpha', 'bravo'].map(id => ({
          id,
          text: id,
          section_path: path(id),
          tokens: 2,
          embedding: null,
        })),
      ],
      { document: { etag: 'v1' }, embeddingConfig: config }
    );
    jest.mocked(http.fetchUrl).mockResolvedValue(unchanged);
    jest.spyOn(HttpEmbeddingProvider.prototype, 'embed').mockResolvedValue([[0, 1]]);
    const winners = [];
    for (const query of [
      ['alpha', 'bravo'],
      ['bravo', 'alpha'],
    ]) {
      const page = await read({ query, maxResults: 1 });
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(8000);
      winners.push(
        page.queries.flatMap((entry: { results: { text: string }[] }) =>
          entry.results.map(c => c.text)
        )
      );
    }
    expect(winners).toEqual([['alpha'], ['alpha']]);
  }
);

test.each([768, 2000])('round 4 B2 configured response ceiling %i', async limit => {
  process.env.MAX_RESPONSE_TOKENS = String(limit);
  clearEnvironmentCache();
  await store.replaceChunksForUrl(
    url,
    [{ ...chunk, text: 'marigold'.repeat(500), embedding: [1, 0] }],
    { document: { etag: 'v1' }, embeddingConfig: config }
  );
  jest.mocked(http.fetchUrl).mockResolvedValue(unchanged);
  jest.spyOn(HttpEmbeddingProvider.prototype, 'embed').mockResolvedValue([[1, 0]]);
  const page = await read();
  expect(page.queries[0].results[0].text).toContain('marigold');
  expect(JSON.stringify(page).length).toBeLessThanOrEqual(4 * limit);
});

test.each(['release', 'send', 'stable'])(
  'round 4 B1 stdio serialization during %s',
  async phase => {
    process.env.CONCURRENCY = '2';
    clearEnvironmentCache();
    await index();
    jest.mocked(http.fetchUrl).mockResolvedValue(unchanged);
    const old = indexGeneration(url)!;
    const closed = barrier();
    const drained = barrier();
    const close = SimilaritySearchManager.prototype.close;
    jest.spyOn(SimilaritySearchManager.prototype, 'close').mockImplementationOnce(async function (
      this: SimilaritySearchManager
    ) {
      await close.call(this);
      setImmediate(closed.open);
    });
    jest.spyOn(HttpEmbeddingProvider.prototype, 'embed').mockImplementation(async () => {
      if (phase === 'release') track(drained.wait);
      return [[0, 1]];
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const transport = new StdioServerTransport(input, output);
    const sending = barrier();
    const send = transport.send.bind(transport);
    const pool = await getPool();
    const observer = await pool.acquire();
    let vectors;
    transport.send = async message => {
      sending.open();
      if (phase === 'send') await drained.wait;
      vectors = await promisifyAll(observer, 'SELECT count(embedding)::INT AS n FROM chunks');
      return send(message);
    };
    await mcpServer.connect(transport);
    try {
      const reply = once(output, 'data');
      input.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'web.readFromPage', arguments: { url, query: 'absent' } },
        }) + '\n'
      );
      if (phase !== 'stable') {
        await Promise.race([phase === 'release' ? closed.wait : sending.wait, reply]);
        await store.replaceChunksForUrl(url, [{ ...chunk, embedding: null }], {
          document: { content_hash: old.identity, etag: 'v1' },
          embeddingConfig: config,
        });
      }
      drained.open();
      const [wire] = await reply;
      const { result } = JSON.parse(wire.toString());
      const page = JSON.parse(result.content[0].text);
      expect(vectors).toEqual([{ n: phase === 'stable' ? 1 : 0 }]);
      if (phase === 'stable') {
        expect(page.retrieval.semanticCoverage).toBe('complete');
        expect(page.payload.note).toContain('no_relevant_content');
      } else {
        expect(page).toHaveProperty('error');
        expect(page.error.code).toBe('internal_error');
        expect(result.isError).toBe(true);
        expect(wire.toString()).not.toMatch(/no_match|no_relevant_content|semanticCoverage/);
      }
    } finally {
      drained.open();
      pool.release(observer);
      await mcpServer.close();
    }
  }
);

test('round 3 B1 discards a full miss superseded during manager close', async () => {
  await index();
  const old = indexGeneration(url);
  jest.mocked(http.fetchUrl).mockResolvedValue(unchanged);
  jest.spyOn(HttpEmbeddingProvider.prototype, 'embed').mockResolvedValue([[0, 1]]);
  const close = SimilaritySearchManager.prototype.close;
  jest.spyOn(SimilaritySearchManager.prototype, 'close').mockImplementationOnce(async function (
    this: SimilaritySearchManager
  ) {
    await close.call(this);
    await store.replaceChunksForUrl(url, [{ ...chunk, embedding: null }], {
      document: { content_hash: old!.identity, etag: 'v1' },
      embeddingConfig: config,
    });
  });
  const result = await read({ query: 'absent' });
  expect(indexGeneration(url)).not.toBe(old);
  expect(await physical('SELECT count(embedding)::INT AS n FROM chunks')).toEqual([{ n: 0 }]);
  expect(result).toHaveProperty('error');
  expect(result).not.toHaveProperty('retrieval');
  expect(result).not.toHaveProperty('queries');
});

function barrier() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => {
    open = resolve;
  });
  return { wait, open };
}

test('round 3 B1 rejects a replacement visible after ranking before COMMIT acknowledgement', async () => {
  process.env.CONCURRENCY = '2';
  clearEnvironmentCache();
  jest
    .spyOn(HttpEmbeddingProvider.prototype, 'embed')
    .mockImplementation(async texts => texts.map(() => [1, 0]));
  const ranked = barrier();
  const visible = barrier();
  const acknowledge = barrier();
  const search = SimilaritySearchManager.prototype.searchMultiple;
  let score: number | undefined;
  jest
    .spyOn(SimilaritySearchManager.prototype, 'searchMultiple')
    .mockImplementationOnce(async function (this: SimilaritySearchManager, ...args) {
      const result = await search.apply(this, args);
      score = result.attempts[0]?.[0]?.score;
      ranked.open();
      await visible.wait;
      return result;
    });
  const reader = read({ query: 'absent' });
  await Promise.race([ranked.wait, reader]);
  expect(score).toBe(1);
  const old = indexGeneration(url)!;
  const rows = await store.getAllChunksByUrl(url);
  const run = DuckDBConnection.prototype.run;
  jest.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(async function (
    this: DuckDBConnection,
    sql,
    ...params
  ) {
    const result = await run.call(this, sql, ...params);
    if (sql === 'COMMIT') {
      visible.open();
      await acknowledge.wait;
    }
    return result;
  });
  const writer = store.replaceChunksForUrl(
    url,
    rows.map(({ id, text }) => ({ id, text, tokens: 10, embedding: null })),
    { document: { content_hash: old.identity, etag: 'v1' }, embeddingConfig: config }
  );
  try {
    await Promise.race([visible.wait, writer]);
    expect(
      await physical('SELECT count(*)::INT AS total, count(embedding)::INT AS n FROM chunks')
    ).toEqual([{ total: rows.length, n: 0 }]);
    const result = await reader;
    expect(result).toHaveProperty('error');
    expect(result).not.toHaveProperty('retrieval');
    expect(result).not.toHaveProperty('queries');
  } finally {
    acknowledge.open();
    await writer;
  }
  expect(indexGeneration(url)).not.toBe(old);
});

test.each(['inline', 'thread', 'process'])(
  'round 3 B4 cancelling immediately after %s COMMIT evicts the old index and find title',
  async mode => {
    process.env.VECTOR_DB_MODE = mode;
    process.env.VECTOR_DB_RESTART_ON_CRASH = 'true';
    process.env.VECTOR_DB_WORKER_PATH = join(
      process.cwd(),
      'src/core/vector/store/worker/db-worker.js'
    );
    clearEnvironmentCache();
    const connect = jest.spyOn(worker, 'connectToWorker');
    const page = (title: string) => ({
      ...body,
      bodyText:
        '<html><head><title>' + title + '</title></head><body>' + body.bodyText + '</body></html>',
    });
    jest
      .mocked(http.fetchUrl)
      .mockResolvedValueOnce(page('Old title'))
      .mockResolvedValue(page('New title'));
    jest
      .spyOn(HttpEmbeddingProvider.prototype, 'embed')
      .mockImplementation(async texts => texts.map(() => [1, 0]));
    await read();
    const old = indexGeneration(url)!;
    expect(old.incomplete).toBe(false);
    expect(getPageText(url)?.metadata.title).toBe('Old title');
    const controller = new AbortController();
    if (mode === 'inline') {
      const run = DuckDBConnection.prototype.run;
      jest.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(async function (
        this: DuckDBConnection,
        sql,
        ...params
      ) {
        const result = await run.call(this, sql, ...params);
        if (sql === 'COMMIT') controller.abort();
        return result;
      });
    } else {
      const session = await worker.connectToWorker();
      connect.mockResolvedValueOnce({
        ...session,
        dbRun: async (sql, params) => {
          await session.dbRun(sql, params);
          if (sql === 'COMMIT') controller.abort();
        },
      });
    }
    await expect(
      withCall(
        () =>
          store.replaceChunksForUrl(url, [{ ...chunk, embedding: null }], {
            document: { content_hash: old.identity, etag: 'v2', title: 'New title' },
            embeddingConfig: config,
          }),
        controller.signal
      )
    ).rejects.toThrow();
    expect(controller.signal.aborted).toBe(true);
    expect(
      await physical(
        'SELECT title, etag, (SELECT count(embedding)::INT FROM chunks) AS n FROM documents'
      )
    ).toEqual([{ title: 'New title', etag: 'v2', n: 0 }]);
    expect(indexGeneration(url)).not.toBe(old);
    expect(indexGeneration(url)?.incomplete).not.toBe(false);
    expect(getPageText(url)).toBeUndefined();
    expect(await read({ find: { pattern: 'marigold' } })).toMatchObject({
      title: 'New title',
      totalMatches: 14,
    });
    expect(http.fetchUrl).toHaveBeenCalledTimes(2);
  }
);

test('round 2 #1 rejects a same-hash replacement during 304 ranking', async () => {
  await index();
  jest.mocked(http.fetchUrl).mockResolvedValue(unchanged);
  jest.spyOn(HttpEmbeddingProvider.prototype, 'embed').mockImplementationOnce(async () => {
    await store.replaceChunksForUrl(url, [{ ...chunk, embedding: null }], {
      document: { content_hash: sha256Hex(text), etag: 'v1' },
      embeddingConfig: config,
    });
    return [[1, 0]];
  });
  const result = await read({ query: 'missing' });
  expect(await store.getAllChunksByUrl(url)).toMatchObject([{ embedded: false }]);
  expect(result).toHaveProperty('error');
  expect(result).not.toHaveProperty('retrieval');
});

test('round 2 #2 sole unembedded hit survives source allocation', async () => {
  process.env.ALLOW_SEARCH_DISCLOSURE = 'true';
  clearEnvironmentCache();
  const ranked = Array.from({ length: 5 }, (_, i) => ({
    id: 'ranked' + i,
    text: 'garden '.repeat(130) + i,
    section_path: 'Section ' + i,
    tokens: 230,
    embedding: [1, 0],
  }));
  await store.replaceChunksForUrl(
    url,
    [...ranked, { id: 'last', text: 'saffron', tokens: 2, embedding: null }],
    { document: { etag: 'v1' }, embeddingConfig: config }
  );
  jest.mocked(http.fetchUrl).mockResolvedValue(unchanged);
  jest.spyOn(HttpEmbeddingProvider.prototype, 'embed').mockResolvedValue([[1, 0]]);
  const result = await read({ query: 'saffron', maxResults: 6 });
  const entry = result.queries[0];
  expect(entry.note).toBe('truncated');
  expect(entry.results[0]).toMatchObject({ id: 'last', text: 'saffron', score: 0.5 });
  expect(entry.results[1].score).toBe(1);
  const search = jest.spyOn(GoogleClient.prototype, 'search');
  for (const query of ['saffron', 'missing']) {
    search.mockResolvedValueOnce({
      queries: [
        {
          query,
          result: {
            provider: 'google',
            items: [
              { title: 'Flowers', link: url, displayLink: url, formattedUrl: url, snippet: '' },
            ],
          },
        },
      ],
    });
    if (query === 'missing')
      jest.mocked(HttpEmbeddingProvider.prototype.embed).mockResolvedValue([[0, 1]]);
    const response = await handleWebSearch({ query }, logger);
    const item = JSON.parse(response.content[0].text).payload.queries[0].result.items[0];
    expect(item.retrieval.semanticCoverage).toBe('partial');
    if (query === 'missing') expect(item.retrieval.outcome).toBe('not_attempted');
    else
      expect(item.inPageMatchingReferences.relevantChunks[0]).toMatchObject({
        text: 'saffron',
        score: 0.5,
      });
  }
});

test('round 2 #3 immediate find sees all 14 saffron matches after failed embedding', async () => {
  const submit = jest
    .spyOn(HttpEmbeddingProvider.prototype, 'embed')
    .mockImplementation(async texts => texts.map(() => [1, 0]));
  await read();
  expect(await store.getDocument(url)).toMatchObject({ etag: 'v1' });
  submit.mockRejectedValue(new Error('offline'));
  jest.mocked(http.fetchUrl).mockResolvedValue({
    ...body,
    etag: 'v2',
    bodyText: body.bodyText.replaceAll('marigold', 'saffron'),
  });
  const result = await read({ query: 'saffron' });
  expect(result.queries[0]).toMatchObject({ outcome: 'lexical_match' });
  expect(result.queries[0].results[0].text).toContain('saffron');
  const find = { pattern: 'saffron' };
  const immediate = await read({ find });
  expect(immediate.totalMatches).toBe(14);
  expect(http.fetchUrl).toHaveBeenCalledTimes(2);
  expect(await store.getDocument(url)).toMatchObject({ etag: 'v1' });
  jest.mocked(http.fetchUrl).mockResolvedValueOnce(unchanged);
  const revalidated = await read();
  expect(revalidated.queries[0].results[0].text).toContain('marigold');
  expect(getPageText(url)).toBeUndefined();
  const forced = await read({ find, forceRefresh: true });
  expect(forced.totalMatches).toBe(14);
  expect(immediate).toEqual(forced);
});

test('round 2 #4 direct partial batch merges the unembedded hit and reports coverage', async () => {
  await store.replaceChunksForUrl(
    url,
    [
      { ...chunk, embedding: [1, 0] },
      { id: 'last', text: 'saffron', tokens: 2, embedding: null },
    ],
    { document: { etag: 'v1' }, embeddingConfig: config }
  );
  jest.spyOn(HttpEmbeddingProvider.prototype, 'embed').mockResolvedValue([[1, 0]]);
  const manager = (await SimilaritySearchManager.create(logger))!;
  try {
    const batch = await manager.searchMultiple(['saffron'], url, 2);
    expect(batch.get('saffron')).toMatchObject([
      { id: 'last', text: 'saffron', score: 0.5 },
      { id: 'one', score: 1 },
    ]);
    expect(batch.attempts).toMatchObject([[{ id: 'one', score: 1 }]]);
    expect(batch).toMatchObject({
      retrieval: {
        method: 'hybrid',
        semanticCoverage: 'partial',
        totalChunks: 2,
        embeddedChunks: 1,
      },
      outcomes: [{ outcome: 'hybrid_match' }],
    });
  } finally {
    await manager.close();
  }
});

test('round 2 #5 same-text replacement evicts the old find title', async () => {
  const page = (title: string) => ({
    ...body,
    bodyText:
      '<html><head><title>' + title + '</title></head><body>' + body.bodyText + '</body></html>',
  });
  const find = { pattern: 'marigold' };
  jest
    .mocked(http.fetchUrl)
    .mockResolvedValueOnce(page('Old title'))
    .mockResolvedValue(page('New title'));
  expect(await read({ find })).toMatchObject({ title: 'Old title', totalMatches: 14 });
  const hash = sha256Hex(getPageText(url)!.text);
  await store.replaceChunksForUrl(url, [{ ...chunk, embedding: [1, 0] }], {
    document: { content_hash: hash, title: 'New title' },
    embeddingConfig: config,
  });
  expect(await read({ find })).toMatchObject({ title: 'New title', totalMatches: 14 });
  expect(http.fetchUrl).toHaveBeenCalledTimes(2);
});

test.each([0, 1])('round 2 #6 qualifies misses with %i of two vectors', async count => {
  await store.replaceChunksForUrl(
    url,
    [
      { ...chunk, embedding: count ? [1, 0] : null },
      { id: 'last', text: 'saffron', tokens: 2, embedding: null },
    ],
    { document: { etag: 'v1' }, embeddingConfig: config }
  );
  jest.mocked(http.fetchUrl).mockResolvedValue(unchanged);
  jest.spyOn(HttpEmbeddingProvider.prototype, 'embed').mockResolvedValue([[0, 1]]);
  const page = await read({ query: 'missing' });
  expect(page.retrieval.semanticCoverage).toBe(count ? 'partial' : 'failed');
  expect(page.note ?? '').not.toContain('no_relevant_content');
  expect(page.queries[0]).toMatchObject({
    outcome: 'not_attempted',
    note: count ? 'semantic_coverage_partial' : 'embedding_unavailable',
    results: [],
  });
});

test.each(['replace', 'upsert', 'delete'])(
  'round 2 #8 failed %s commit preserves admission and find',
  async action => {
    await index();
    await read({ find: { pattern: 'marigold' } });
    const snapshot = getPageText(url);
    expect(snapshot?.text).toContain('marigold');
    const run = DuckDBConnection.prototype.run;
    let rejected = false;
    jest.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(function (
      this: DuckDBConnection,
      sql,
      ...params
    ) {
      if (sql === 'COMMIT') {
        rejected = true;
        return Promise.reject(new Error('commit failed'));
      }
      return run.call(this, sql, ...params);
    });
    const write =
      action === 'replace'
        ? index('replacement')
        : action === 'upsert'
          ? store.upsertDocument({ url, content_hash: 'replacement' })
          : store.deleteDocument(url);
    await expect(write).rejects.toThrow();
    expect(rejected).toBe(true);
    jest.mocked(DuckDBConnection.prototype.run).mockRestore();
    expect(await physical('SELECT etag FROM documents')).toEqual([{ etag: 'v1' }]);
    expect(getPageText(url)).toBe(snapshot);
    expect(await store.getDocument(url)).toMatchObject({ etag: 'v1' });
    expect(await store.getAllChunksByUrl(url)).toMatchObject([{ id: 'one', embedded: true }]);
  }
);

test('round 2 #9 changed 200 clears both validators on the next request', async () => {
  const validators = { etag: 'v1', lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' };
  const fetch = jest
    .mocked(http.fetchUrl)
    .mockResolvedValueOnce({ ...body, ...validators })
    .mockResolvedValue({ bodyText: 'replacement', statusCode: 200 });
  await fetchAndPersistDocument(url);
  await fetchAndPersistDocument(url);
  expect(fetch.mock.calls[1][1]).toEqual(validators);
  await fetchAndPersistDocument(url);
  expect(fetch.mock.calls[2][1]?.etag).toBeFalsy();
  expect(fetch.mock.calls[2][1]?.lastModified).toBeFalsy();
  expect(await store.getDocument(url)).toMatchObject({ etag: null, last_modified: null });
});

function expectMissCoverage(
  result: {
    retrieval?: unknown;
    note?: string;
    queries?: { outcome?: string; note?: string }[];
    outcomes?: { outcome?: string; note?: string }[];
  },
  total: number,
  embedded: number
) {
  const full = total > 0 && embedded === total;
  expect(result.retrieval).toMatchObject({
    totalChunks: total,
    embeddedChunks: embedded,
    semanticCoverage: result.queries
      ? full
        ? 'complete'
        : embedded
          ? 'partial'
          : 'failed'
      : full
        ? 'full'
        : embedded
          ? 'partial'
          : 'none',
  });
  const entries = result.queries ?? result.outcomes;
  expect(entries).toHaveLength(1);
  const partial = embedded > 0 && embedded < total;
  expect(entries![0].note === 'semantic_coverage_partial').toBe(partial);
  if (result.queries) {
    const notes = result.note?.split('. ') ?? [];
    expect(notes.includes('semantic_coverage_partial')).toBe(partial);
    if (partial) expect(notes).not.toContain('semantic_coverage_complete');
  }
  if (full) {
    expect(entries![0].outcome).toBe('no_match');
    expect(result.note).toContain('no_relevant_content');
  } else {
    expect(entries![0].outcome).toBe('not_attempted');
    expect(entries![0].note).not.toBe('no_match');
    expect(result.note ?? '').not.toContain('no_relevant_content');
  }
}

test('coverage property across every two- and three-row vector mask on 304 and incomplete direct batches', async () => {
  jest.mocked(http.fetchUrl).mockResolvedValue(unchanged);
  jest.spyOn(HttpEmbeddingProvider.prototype, 'embed').mockResolvedValue([[0, 1]]);
  const manager = (await SimilaritySearchManager.create(logger))!;
  try {
    const checkMask = async (ids: string[], mask: number) => {
      const rows = ids.map((id, i) => ({
        id,
        text: id,
        tokens: 1,
        embedding: mask & (1 << i) ? [1, 0] : null,
      }));
      await store.replaceChunksForUrl(url, rows, {
        document: { etag: 'v1', content_hash: 'same' },
        embeddingConfig: config,
      });
      const count = rows.filter(row => row.embedding).length;
      expectMissCoverage(await read({ query: 'missing' }), rows.length, count);
      if (count < rows.length)
        expectMissCoverage(await manager.searchMultiple(['missing'], url, 2), rows.length, count);
    };
    for (const ids of [
      ['one', 'two'],
      ['one', 'two', 'three'],
    ]) {
      for (let mask = 0; mask < 2 ** ids.length; mask++) await checkMask(ids, mask);
    }
  } finally {
    await manager.close();
  }
});

test.each([true, false])('coverage property for fresh reads with retention=%s', async retain => {
  const paragraphs = ['first', 'second', 'third'].map(
    id => '<p>The ' + id + ' flower in the garden is marigold.</p>'
  );
  jest
    .mocked(http.fetchUrl)
    .mockResolvedValue({ ...body, bodyText: '<article>' + paragraphs.join('') + '</article>' });
  const submit = jest
    .spyOn(HttpEmbeddingProvider.prototype, 'embed')
    .mockImplementation(async texts => texts.map(t => (t === 'missing' ? [0, 1] : [1, 0])));
  for (const count of [0, 1, 2, 3]) {
    process.env.ALLOW_RETENTION = String(retain);
    process.env.MAX_EMBEDDING_INPUTS = String(count + 1);
    clearEnvironmentCache();
    submit.mockClear();
    const page = await read({ query: 'missing', forceRefresh: true });
    expect(
      submit.mock.calls.flatMap(([inputs]) => inputs).filter(t => t !== 'missing')
    ).toHaveLength(count);
    expectMissCoverage(page, paragraphs.length, count);
  }
});

test('1 document, chunks and embedding inherit the same durable decision', async () => {
  jest
    .spyOn(HttpEmbeddingProvider.prototype, 'embed')
    .mockImplementation(async texts => texts.map(() => [1, 0]));
  jest.mocked(http.fetchUrl).mockResolvedValueOnce({
    ...body,
    bodyText:
      '<article><p>First marigold specimen from the garden.</p><p>Second marigold specimen from the garden.</p><p>Last marigold specimen from the garden.</p></article>',
  });
  const output = await read();
  expect(output.queries[0].results.length).toBeGreaterThan(0);
  expect(output).not.toHaveProperty('provenance');
  const doc = await store.getDocument(url);
  const decision = {
    classification: 'public',
    scope: 'alpha',
    policyVersion: expect.any(String),
    scannerVersion: 'none',
    contentHash: sha256Hex(getPageText(url)!.text),
    quarantined: false,
    retain: true,
    embed: true,
  };
  expect(doc).toMatchObject({ provenance: decision });
  const rows = await store.getAllChunksByUrl(url);
  expect(rows.length).toBeGreaterThan(1);
  for (const row of rows) expect(row).toMatchObject({ provenance: decision, embedded: true });
  expect(await restart()).toMatchObject({ state: decision });
});

test('1 internal HTTP and page results retain provenance without changing the MCP envelope', async () => {
  const fresh = await fetchAndPersistDocument(url);
  expect(fresh).toMatchObject({
    provenance: { classification: 'public', contentHash: sha256Hex(body.bodyText) },
  });
  jest.mocked(http.fetchUrl).mockResolvedValueOnce(unchanged);
  expect(await fetchAndPersistDocument(url)).toMatchObject({
    notModified: true,
    provenance: { classification: 'public', contentHash: sha256Hex(body.bodyText) },
  });
  jest
    .spyOn(HttpEmbeddingProvider.prototype, 'embed')
    .mockImplementation(async texts => texts.map(() => [1, 0]));
  for (const options of [{ query: 'marigold' }, { find: { pattern: 'marigold' } }]) {
    const response = await handleReadFromPage({ url, ...options }, logger);
    expect(response).toHaveProperty('provenance.classification', 'public');
    expect(JSON.stringify(response)).not.toContain('provenance');
    expect({ ...response }).not.toHaveProperty('provenance');
  }
});

test.each(['document', 'chunk'])(
  '2 restrictive %s on disk overrides an existing admission',
  async source => {
    await index();
    await read({ find: { pattern: 'marigold' } });
    const submit = jest.spyOn(HttpEmbeddingProvider.prototype, 'embed').mockResolvedValue([[1, 0]]);
    const table = source === 'document' ? 'documents' : 'chunks';
    await physical(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS provenance JSON`);
    await physical(
      `UPDATE ${table} SET provenance=json_merge_patch(coalesce(provenance,'{}'),'{"classification":"confidential"}')`
    );
    expect(await service().searchSimilar(url, 'marigold', 1)).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
    expect(await store.getDocument(url)).toBeNull();
    expect(await store.getAllChunksByUrl(url)).toEqual([]);
    expect(getPageText(url)).toBeUndefined();
  }
);

test.each(['document', 'chunk'])(
  '2 confidential %s stops before the provider, with no index or replay',
  async source => {
    const submitted = jest
      .spyOn(HttpEmbeddingProvider.prototype, 'embed')
      .mockImplementation(async () => {
        throw new Error('confidential submission');
      });
    const restricted = {
      provenance: {
        classification: 'confidential' as const,
        contentHash: 'secret',
        scope: 'alpha',
        policyVersion: 'i2a.1',
        scannerVersion: 'none',
        quarantined: false,
        retain: true,
        embed: true,
      },
    };
    const input = { ...chunk, ...(source === 'chunk' && restricted) };
    const document = { content_hash: 'secret', ...(source === 'document' && restricted) };
    const outcome = await service()
      .storeWithEmbeddings(url, [input], { document })
      .catch(error => error);
    expect(submitted).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ reason: 'disclosure_denied' });
    await expect(
      store.replaceChunksForUrl(url, [{ ...input, embedding: [1, 0] }], {
        document,
        embeddingConfig: config,
      })
    ).rejects.toThrow('disclosure_denied');
    expect(await store.getDocument(url)).toBeNull();
    expect(await store.getAllChunksByUrl(url)).toEqual([]);
    expect(await physical('SELECT id FROM chunks')).toEqual([]);
  }
);
test('2 a confidential deployment document is withheld on fresh read and find', async () => {
  process.env.DOCUMENT_CLASSIFICATION = 'confidential';
  clearEnvironmentCache();
  const submit = jest
    .spyOn(HttpEmbeddingProvider.prototype, 'embed')
    .mockRejectedValue(new Error('submission'));
  for (const options of [{ query: 'marigold' }, { find: { pattern: 'marigold' } }]) {
    expect(await read(options)).toMatchObject({ error: { code: 'disclosure_denied' } });
  }
  expect(submit).not.toHaveBeenCalled();
  expect(getPageText(url)).toBeUndefined();
});

test('3 old schema is restricted on access and the unknown reassessment survives restart', async () => {
  const path = getDatabasePath().replace(
    /\.duckdb$/,
    '.w' + process.env.JEST_WORKER_ID + '.duckdb'
  );
  await mkdir(dirname(path), { recursive: true });
  const db = await DuckDBInstance.create(path);
  const c = await db.connect();
  await c.run(`CREATE TABLE documents(url TEXT PRIMARY KEY,title TEXT,etag TEXT,last_modified TEXT,last_crawled TIMESTAMP,content_hash TEXT);
    CREATE TABLE chunks(id TEXT PRIMARY KEY,url TEXT NOT NULL,section_path TEXT,text TEXT NOT NULL,tokens INTEGER NOT NULL,embedding FLOAT[2],created_at TIMESTAMP,updated_at TIMESTAMP);
    INSERT INTO documents VALUES ('${url}','legacy','v1',NULL,now(),'old');
    INSERT INTO chunks VALUES ('old','${url}',NULL,'legacy',1,[1,0],now(),now())`);
  c.closeSync();
  db.closeSync();
  const submit = jest
    .spyOn(HttpEmbeddingProvider.prototype, 'embed')
    .mockRejectedValue(new Error('submission'));
  expect(await store.getDocument(url)).toBeNull();
  expect(await store.getAllChunksByUrl(url)).toEqual([]);
  expect(await service().searchSimilar(url, 'legacy', 1)).toEqual([]);
  expect(submit).not.toHaveBeenCalled();
  for (const table of ['documents', 'chunks']) {
    const [row] = (await physical('SELECT * FROM ' + table)) as { provenance?: string }[];
    expect(row.provenance && JSON.parse(row.provenance)).toMatchObject({
      classification: 'unknown',
      retain: false,
      embed: false,
    });
  }
  expect(await restart()).toMatchObject({
    doc: null,
    rows: [],
    state: { classification: 'unknown', retain: false },
  });
  await index('fresh');
  expect(await store.getDocument(url)).toMatchObject({
    content_hash: 'fresh',
    provenance: { classification: 'public' },
  });
});

async function quarantine() {
  await (
    store as typeof store & { quarantineDocument?: (url: string) => Promise<void> }
  ).quarantineDocument?.(url);
}
test.each(['refresh', '304', 'fallback'])(
  '4 quarantine during %s blocks delivery and persists across processes',
  async route => {
    await index();
    const submit = jest
      .spyOn(HttpEmbeddingProvider.prototype, 'embed')
      .mockImplementation(async () => {
        await quarantine();
        throw new Error('unavailable');
      });
    if (route !== 'fallback')
      jest.mocked(http.fetchUrl).mockImplementationOnce(async () => {
        await quarantine();
        return route === '304' ? unchanged : body;
      });
    const result = await read({ query: 'marigold', forceRefresh: route !== '304' });
    expect(result).toMatchObject({ error: { code: 'disclosure_denied' } });
    expect(submit).toHaveBeenCalledTimes(route === 'fallback' ? 1 : 0);
    expect(await read({ query: 'marigold', forceRefresh: true })).toMatchObject({
      error: { code: 'disclosure_denied' },
    });
    expect(await restart()).toMatchObject({
      doc: null,
      rows: [],
      state: { quarantined: true },
      attempted: 0,
      denial: 'disclosure_denied',
    });
    await expect(index('changed')).rejects.toThrow('disclosure_denied');
  }
);

test('checking an unclaimed scope creates nothing and verifies subsequent claims', () => {
  const root = join(data, 'new');
  const marker = join(root, '.deployment-scope');
  configure('alpha', root);
  assertDirectoryScope(false);
  expect(fs.existsSync(root)).toBe(false);
  fs.mkdirSync(root);
  assertDirectoryScope(false);
  expect(fs.readdirSync(root)).toEqual([]);
  assertDirectoryScope();
  expect(fs.readFileSync(marker, 'utf8')).toBe('alpha');
  assertDirectoryScope(false);
  assertDirectoryScope();
  configure('bravo', root);
  expect(() => assertDirectoryScope(false)).toThrow('disclosure_denied');
  expect(() => assertDirectoryScope()).toThrow('disclosure_denied');
  expect(fs.readFileSync(marker, 'utf8')).toBe('alpha');
});

test('the first writer publishes a complete scope and opens the marker only once', () => {
  const root = join(data, 'new');
  configure('alpha', root);
  const marker = join(root, '.deployment-scope');
  const opens = jest.spyOn(fs, 'openSync');
  assertDirectoryScope();
  expect(opens.mock.calls.filter(([path]) => path === marker)).toHaveLength(1);
  expect(fs.readFileSync(marker, 'utf8')).toBe('alpha');
  expect(fs.statSync(marker).mode & 0o777).toBe(0o600);
  expect(fs.readdirSync(root)).toEqual(['.deployment-scope']);
});

test.each(['alpha', 'bravo'])(
  'a competing %s process can claim before the first write finishes',
  scope => {
    const marker = join(data, '.deployment-scope');
    const write = fs.writeSync;
    let winner: string | undefined;
    jest.spyOn(fs, 'writeSync').mockImplementationOnce((...args) => {
      execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          "import { assertDirectoryScope } from './src/core/security/persistence.ts'; assertDirectoryScope();",
        ],
        { env: { ...process.env, DEPLOYMENT_SCOPE: scope } }
      );
      winner = fs.readFileSync(marker, 'utf8');
      return write(...args);
    });
    if (scope === 'alpha') expect(() => assertDirectoryScope()).not.toThrow();
    else expect(() => assertDirectoryScope()).toThrow('disclosure_denied');
    expect(winner).toBe(scope);
    expect(fs.readFileSync(marker, 'utf8')).toBe(scope);
    expect(fs.readdirSync(data)).toEqual(['.deployment-scope']);
  }
);

test('a read-only check during the first write leaves the marker absent', () => {
  const marker = join(data, '.deployment-scope');
  const write = fs.writeSync;
  let absent = false;
  jest.spyOn(fs, 'writeSync').mockImplementationOnce((...args) => {
    assertDirectoryScope(false);
    absent = !fs.existsSync(marker);
    return write(...args);
  });
  assertDirectoryScope();
  expect(absent).toBe(true);
  expect(fs.readFileSync(marker, 'utf8')).toBe('alpha');
});

test('a failed first write leaves no partial claim', () => {
  jest.spyOn(fs, 'writeSync').mockReturnValueOnce(0);
  expect(() => assertDirectoryScope()).toThrow('disclosure_denied');
  expect(fs.readdirSync(data)).toEqual([]);
});

test.each(['alpha', 'bravo', '', 'alph'])(
  'a lost exclusive claim proceeds only for the same scope (winner wrote %j)',
  winner => {
    const marker = join(data, '.deployment-scope');
    const competing = join(data, 'competing');
    fs.writeFileSync(competing, winner);
    jest.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => {
      fs.renameSync(competing, marker);
      return undefined;
    });
    const opens = jest.spyOn(fs, 'openSync');
    if (winner === 'alpha') expect(() => assertDirectoryScope()).not.toThrow();
    else expect(() => assertDirectoryScope()).toThrow('disclosure_denied');
    expect(opens.mock.calls.filter(([path]) => path === marker)).toHaveLength(1);
    expect(fs.readFileSync(marker, 'utf8')).toBe(winner);
  }
);

test('an empty marker or directory fails closed', () => {
  const marker = join(data, '.deployment-scope');
  fs.writeFileSync(marker, '');
  expect(() => assertDirectoryScope(false)).toThrow('disclosure_denied');
  expect(() => assertDirectoryScope()).toThrow('disclosure_denied');
  fs.unlinkSync(marker);
  fs.mkdirSync(marker);
  expect(() => assertDirectoryScope(false)).toThrow('disclosure_denied');
  expect(() => assertDirectoryScope()).toThrow('disclosure_denied');
});

test('a non-file scope marker cannot delegate ownership through a symlink', () => {
  const target = join(data, 'target');
  fs.writeFileSync(target, 'alpha');
  fs.symlinkSync(target, join(data, '.deployment-scope'));
  expect(() => assertDirectoryScope(false)).toThrow('disclosure_denied');
  expect(() => assertDirectoryScope()).toThrow('disclosure_denied');
});

test('a read-only directory still requires a matching scope', () => {
  fs.writeFileSync(join(data, '.deployment-scope'), 'alpha');
  jest.spyOn(fs, 'mkdirSync').mockImplementation(() => {
    throw Object.assign(new Error('read-only directory'), { code: 'EROFS' });
  });
  assertDirectoryScope();
  configure('bravo');
  expect(() => assertDirectoryScope()).toThrow('disclosure_denied');
});

test('an unreadable scope cannot be accepted by either kind of check', () => {
  const marker = join(data, '.deployment-scope');
  fs.writeFileSync(marker, 'alpha');
  for (const claim of [false, true]) {
    jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    expect(() => assertDirectoryScope(claim)).toThrow('disclosure_denied');
  }
  expect(fs.readFileSync(marker, 'utf8')).toBe('alpha');
});

test('5 deployment scope is bound once per directory, across model files', async () => {
  await index('alpha-content');
  await closeGlobalPool();
  configure('beta');
  await expect(index('beta-content')).rejects.toThrow('disclosure_denied');
  await expect(store.getDocument(url)).rejects.toThrow('disclosure_denied');
  process.env.EMBEDDING_MODEL_NAME = 'another';
  clearEnvironmentCache();
  await expect(index()).rejects.toThrow('disclosure_denied');
  configure('beta', join(data, 'other'));
  expect(await store.getDocument(url)).toBeNull();
  await index('beta-content');
  expect(await store.getDocument(url)).toMatchObject({ content_hash: 'beta-content' });
});

test('6 U8 30 of 186 embedded, lexical hit in chunk 186 on fresh and 304, partial miss never implies absence', async () => {
  const paragraphs = Array.from(
    { length: 186 },
    (_, i) =>
      '<p>Row ' +
      (i + 1) +
      ' contains the ' +
      (i === 185 ? 'saffron' : 'ordinary') +
      ' sample text.</p>'
  );
  jest
    .mocked(http.fetchUrl)
    .mockResolvedValueOnce({ ...body, bodyText: '<article>' + paragraphs.join('') + '</article>' })
    .mockResolvedValue(unchanged);
  const sent: string[] = [];
  jest
    .spyOn(HttpEmbeddingProvider.prototype, 'embed')
    .mockImplementation(async (texts, queryCount) => {
      if (!queryCount) sent.push(...texts);
      return texts.map(t => (t === 'saffron' || t === 'absent' ? [0, 1] : [1, 0]));
    });
  for (const pass of [1, 2]) {
    const result = await read({ query: ['ordinary', 'saffron'] });
    expect(result.error).toBeUndefined();
    expect(result.queries[1]).toMatchObject({
      method: 'lexical',
      results: [{ text: expect.stringContaining('Row 186 contains the saffron'), score: 0.5 }],
    });
    expect(result.retrieval).toMatchObject({
      method: 'hybrid',
      semanticCoverage: 'partial',
      totalChunks: 186,
      embeddedChunks: 30,
    });
    expect(sent).toHaveLength(30);
    expect(sent.join('')).not.toContain('saffron');
    if (pass === 2)
      expect(jest.mocked(http.fetchUrl).mock.calls[1][1]).toMatchObject({ etag: 'v1' });
  }
  expect(
    await physical('SELECT count(*)::INT AS total, count(embedding)::INT AS embedded FROM chunks')
  ).toEqual([{ total: 186, embedded: 30 }]);
  const crowded = await read({ query: 'SAFFRON', maxResults: 1 });
  expect(crowded.queries[0]).toMatchObject({
    method: 'hybrid',
    results: [{ text: expect.stringContaining('saffron'), score: 0.5 }],
  });
  // Round 3 B2. Framing a larger top-k must leave room for the priority hit.
  for (const maxResults of [8, 50]) {
    for (const query of ['SAFFRON', ['ordinary', 'SAFFRON'], ['aaa', 'bbb', 'ccc', 'SAFFRON']]) {
      const page = await read({ query, maxResults });
      expect(page.retrieval).toMatchObject({
        semanticCoverage: 'partial',
        totalChunks: 186,
        embeddedChunks: 30,
      });
      expect(page.queries.at(-1).results[0]).toMatchObject({
        text: expect.stringContaining('Row 186 contains the saffron'),
        score: 0.5,
      });
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(8000);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(24 * 1024);
    }
  }
  const miss = await read({ query: 'absent' });
  expect(miss.retrieval.semanticCoverage).toBe('partial');
  expect(miss.note).toContain('semantic_coverage_partial');
  expect(miss.note).not.toContain('no_relevant_content');
});

test('7 a changed find refresh revokes stale DuckDB validators even without embedding', async () => {
  await index('obsolete');
  await read({ find: { pattern: 'marigold' }, forceRefresh: true });
  expect(getPageText(url)?.text).toContain('marigold');
  expect(await store.getDocument(url)).toBeNull();
  expect(await store.getAllChunksByUrl(url)).toEqual([]);
});

test.each(['purge', 'quarantine', 'replace', 'delete chunks'])(
  '7 U9 %s invalidates the find snapshot synchronously with the operation',
  async action => {
    await index();
    expect((await read({ find: { pattern: 'marigold' } })).error).toBeUndefined();
    expect(getPageText(url)?.text).toContain('marigold');
    if (action === 'purge') await store.deleteDocument(url);
    if (action === 'quarantine') await quarantine();
    if (action === 'replace') await index('replacement');
    if (action === 'delete chunks') await store.deleteChunksByUrl(url);
    expect(getPageText(url)).toBeUndefined();
  }
);
