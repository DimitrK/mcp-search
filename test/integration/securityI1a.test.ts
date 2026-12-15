import { BatchedSearchProvider } from '../../src/core/search/searchProvider';
import { DuckDBInstance } from '@duckdb/node-api';
import { once } from 'node:events';
import { Client as HttpClient } from 'undici';
import { createServer, type RequestListener, type Server } from 'node:http';
import dns from 'node:dns';
import type { AddressInfo, LookupFunction } from 'node:net';
import { gzipSync } from 'node:zlib';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { existsSync } from 'node:fs';
import {
  clearEnvironmentCache,
  getEnvironment,
  getDatabasePath,
} from '../../src/config/environment';
import { createLogger, generateCorrelationId } from '../../src/utils/logger';
import {
  providers,
  authorizeEndpoints,
  flows,
  admitRecord,
  hasDecision,
  publicDestination,
} from '../../src/core/security/policy';
import { serviceRequest } from '../../src/core/security/fetchGuard';
import {
  scope,
  withCall,
  withPage,
  Budget,
  browserRequest,
  withAcquisition,
  onCancel,
} from '../../src/core/security/budget';
import { capabilityState, probeBrowser, withBrowser } from '../../src/core/security/capabilities';
import * as addresses from '../../src/core/security/publicHttpUrl';
import { guardBrowserContext } from '../../src/core/content/extractors/browserContext';
import { handleReadFromPage, handleWebSearch } from '../../src/handlers';
import { fetchUrl } from '../../src/core/content/httpContentFetcher';
import { fetchAndPersistDocument } from '../../src/core/content/httpFetchAndPersist';
import { textBytes } from '../../src/core/content/textBytes';
import { getPageText } from '../../src/core/content/pageTextCache';
import { HttpEmbeddingProvider } from '../../src/core/vector/providers/httpEmbeddingProvider';
import * as documents from '../../src/core/vector/store/documents';
import {
  ensureEmbeddingConfig,
  ensureEmbeddingConfigOnConnection,
  clearEmbeddingConfig,
} from '../../src/core/vector/store/meta';
import {
  upsertChunks,
  deleteChunkById,
  deleteChunksByUrl,
  replaceChunksForUrl,
} from '../../src/core/vector/store/chunks';
import {
  initDuckDb,
  promisifyAll,
  promisifyRunParams,
} from '../../src/core/vector/store/connection';
import { getPool, closeGlobalPool } from '../../src/core/vector/store/pool';
import { InitializationService } from '../../src/services/initialization';
import { mcpServer } from '../../src/mcp/mcpServer';
import { TimeoutError } from '../../src/mcp/errors';
import type { BrowserContext, Route } from 'playwright';
import { chromium } from 'playwright';
import { SimilaritySearchManager } from '../../src/core/similarity/similaritySearchManager';
import { Worker } from 'node:worker_threads';
import { extractContent } from '../../src/core/content/htmlContentExtractor';
import { preparePage } from '../../src/core/content/pageProcessor';
import * as pageProcessor from '../../src/core/content/pageProcessor';
import { expireDeadline, holdDeadlines, holdEmbeddingDeadlines } from '../fixtures/retrievalClock';
import { WorkerDuckDbPool } from '../../src/core/vector/store/workerPool';
import { DuckDbPool } from '../../src/core/vector/store/pool';
import { getAllChunksByUrl, similaritySearch } from '../../src/core/vector/store/chunks';
import { EmbeddingIntegrationService } from '../../src/core/vector/embeddingIntegrationService';
import * as workerClient from '../../src/core/vector/store/worker/db-client';
import { dbRun, closeDb } from '../../src/core/vector/store/worker/db-client';
import * as spa from '../../src/core/content/extractors/spaExtractor';
import * as headings from '../../src/core/content/extractors/textHeadings';

jest.mock('playwright', () => ({ chromium: { launch: jest.fn() } }));
const original = process.env;
const servers: Server[] = [];
const fixtures = new Set<string>();
const lines: string[] = [];
const logger = createLogger({
  write(line: string) {
    lines.push(line);
  },
});
const MiB = 1024 ** 2;
const trusted = {
  DEPLOYMENT_CLASSIFICATION: 'public',
  INPUT_CLASSIFICATION: 'public',
  DOCUMENT_CLASSIFICATION: 'public',
  ALLOW_EMBEDDING_DISCLOSURE: 'true',
};
async function fixture(handler: RequestListener, publicPage = false) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  if (publicPage) fixtures.add(url);
  return url;
}
function configure(values: NodeJS.ProcessEnv = {}) {
  process.env = {
    ...original,
    ALLOW_RETENTION: 'false',
    ALLOW_SEARCH_DISCLOSURE: 'false',
    ALLOW_EMBEDDING_DISCLOSURE: 'false',
    DEPLOYMENT_CLASSIFICATION: 'unknown',
    INPUT_CLASSIFICATION: 'unknown',
    DOCUMENT_CLASSIFICATION: 'unknown',
    ...values,
  };
  clearEnvironmentCache();
}
function embedder(serverUrl: string) {
  return new HttpEmbeddingProvider({
    type: 'http',
    serverUrl,
    apiKey: original.EMBEDDING_SERVER_API_KEY,
    modelName: original.EMBEDDING_MODEL_NAME,
  });
}
function body(result: { content: [{ text: string }, ...unknown[]] }) {
  const data = JSON.parse(result.content[0].text);
  return { ...data, ...data.payload };
}
beforeEach(() => {
  configure();
  lines.length = 0;
  jest.mocked(chromium.launch).mockReset().mockRejectedValue(new Error('missing'));
  const validate = addresses.assertPublicHttpUrl;
  jest
    .spyOn(addresses, 'assertPublicHttpUrl')
    .mockImplementation(value => (fixtures.has(new URL(value).origin) ? value : validate(value)));
});
afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  fixtures.clear();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  process.env = original;
  clearEnvironmentCache();
});

test.each([200, 503])('40 MiB streamed HTTP %i stops at the wire limit', async status => {
  const url = await fixture((_req, res) => {
    res.writeHead(status);
    const chunk = Buffer.alloc(65536);
    let count = 0;
    function write() {
      while (!res.destroyed && count++ < 640)
        if (!res.write(chunk)) {
          res.once('drain', write);
          return;
        }
      res.end();
    }
    write();
  }, true);
  const result = await handleReadFromPage({ url }, logger);
  expect(body(result).error.code).toBe('limit_exceeded');
  expect(result.content[0].text.length).toBeLessThan(1000);
  expect(result.content[0].text).not.toContain('cursor');
});
test.each([200, 404])(
  '10 MiB gzip expansion on HTTP %i is rejected while decoding',
  async status => {
    const compressed = gzipSync(Buffer.alloc(10 * MiB));
    const url = await fixture(
      (_req, res) => res.writeHead(status, { 'content-encoding': 'gzip' }).end(compressed),
      true
    );
    await expect(fetchUrl(url)).rejects.toMatchObject({ reason: 'limit_exceeded' });
  }
);
test('one page deadline stops redirects and disconnects a stalled body', async () => {
  let closed = false;
  const url = await fixture((req, res) => {
    if (req.url === '/loop') return res.writeHead(302, { location: '/loop' }).end();
    res.on('close', () => {
      closed = true;
    });
    res.write('stalled');
  }, true);
  configure({ REQUEST_TIMEOUT_MS: '250' });
  const start = Date.now();
  await expect(fetchUrl(url + '/loop')).rejects.toThrow(/too many redirects/i);
  await expect(fetchUrl(url, { timeoutMs: 45000 })).rejects.toThrow(TimeoutError);
  await wait(50);
  expect(closed).toBe(true);
  expect(Date.now() - start).toBeLessThan(1500);
});
test('outer deadline aborts concurrent network work, including a late callback', async () => {
  let closed = 0;
  const url = await fixture((_req, res) => {
    res.on('close', () => closed++);
    res.write('waiting');
  }, true);
  let detached!: Promise<unknown>;
  await expect(
    withCall(
      async () => {
        detached = wait(360)
          .then(() => fetchUrl(url))
          .catch(error => error);
        await Promise.all([fetchUrl(url), fetchUrl(url)]);
      },
      undefined,
      { callMs: 250 }
    )
  ).rejects.toThrow(TimeoutError);
  expect(await detached).toBeInstanceOf(TimeoutError);
  expect(closed).toBe(2);
});
test('operator bounds, memory and time combinations, caller reductions and snapshot', () => {
  for (const entry of [
    { CONCURRENCY: '3' },
    { MAX_BUFFER_BYTES: '1000' },
    { MAX_QUERIES: '1', MAX_PAGES: '1', CONCURRENCY: '2' },
    { CALL_TIMEOUT_MS: '1000' },
    { MAX_WIRE_BYTES: String(3 * MiB) },
    { MAX_CHUNKS: '2.5' },
  ]) {
    configure(entry);
    expect(getEnvironment).toThrow();
  }
  configure({ MAX_CHUNKS: '3' });
  const b = new Budget({ chunks: 999, concurrency: 1 });
  expect(b.limits).toMatchObject({ chunks: 3, concurrency: 1, pageMs: 20000, callMs: 45000 });
  process.env.MAX_CHUNKS = '2000';
  Object.assign(process.env, trusted);
  expect(new Budget().limits.chunks).toBe(3);
  expect(flows().embed).toBe(false);
  expect(Object.isFrozen(getEnvironment())).toBe(true);
  expect(() => b.queries(['a', 'b', 'c', 'd', 'e'])).toThrow('limit_exceeded');
  expect(() => b.queries('π'.repeat(513))).toThrow('limit_exceeded');
  for (const key of ['chunks', 'textBytes', 'embeddingInputs', 'images'] as const) {
    b.charge(key, b.limits[key]);
    expect(() => b.charge(key)).toThrow('limit_exceeded');
  }
});
test('a configured Ollama operation accepts only embeddings, never a page URL or proxy request', async () => {
  const requests: string[] = [];
  const url = await fixture(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(req.method + ' ' + req.url + ' ' + raw);
    res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.5, 1] }] }));
  });
  configure({ ...trusted, EMBEDDING_SERVER_URL: url });
  await authorizeEndpoints();
  expect(await embedder(url).embed(['approved'])).toEqual([[0.5, 1]]);
  expect(body(await handleReadFromPage({ url: url + '/v1/embeddings' }, logger)).error.code).toBe(
    'blocked_address'
  );
  await withCall(async () => {
    for (const [path, method, data] of [
      ['/v1/embeddings', 'GET', {}],
      ['/proxy', 'POST', { model: original.EMBEDDING_MODEL_NAME, input: ['x'] }],
      [
        '/v1/embeddings',
        'POST',
        { model: original.EMBEDDING_MODEL_NAME, input: ['x'], url: 'http://localhost/' },
      ],
    ] as const) {
      await expect(
        serviceRequest(url + path, { method, body: JSON.stringify(data) }, 'embedding')
      ).rejects.toMatchObject({ reason: 'endpoint_denied' });
    }
    await expect(serviceRequest(url, { method: 'GET' }, 'google')).rejects.toThrow(
      'disclosure_denied'
    );
  });
  expect(requests).toEqual([
    'POST /v1/embeddings ' +
      JSON.stringify({ model: original.EMBEDDING_MODEL_NAME, input: ['approved'] }),
  ]);
});
test('both service roles reject redirects, even to another authorized service', async () => {
  let hits = 0;
  const url = await fixture((_req, res) => {
    hits++;
    res.writeHead(307, { location: url + '/relay' }).end();
  });
  configure({
    ...trusted,
    EMBEDDING_SERVER_URL: url,
    ALLOW_SEARCH_DISCLOSURE: 'true',
    SEARCH_PROVIDER_URL: url + '/search',
  });
  await authorizeEndpoints();
  await expect(embedder(url).embed(['a'])).rejects.toThrow('endpoint_denied');
  expect(body(await handleWebSearch({ query: 'a' }, logger)).queries[0].error.code).toBe(
    'endpoint_denied'
  );
  expect(hits).toBe(2);
});
test('socket DNS changes between startup, first request and retry fail closed', async () => {
  let hits = 0;
  const url = (
    await fixture((_req, res) => {
      hits++;
      res.writeHead(503).end('{}');
    })
  ).replace('127.0.0.1', 'service.test');
  let count = 0;
  jest
    .spyOn(dns as { lookup: LookupFunction }, 'lookup')
    .mockImplementation((_host, _options, done) =>
      done(null, [{ family: 4, address: ++count <= 2 ? '127.0.0.1' : '127.0.0.2' }])
    );
  configure({ ...trusted, EMBEDDING_SERVER_URL: url });
  await authorizeEndpoints();
  await expect(embedder(url).embed(['retry'])).rejects.toThrow('endpoint_denied');
  expect(count).toBe(3);
  expect(hits).toBe(1);
});
test('unknown search needs separate permission, shares page and work budgets across enrichment', async () => {
  let calls = 0,
    pages = 0;
  const page = await fixture((_req, res) => {
    pages++;
    res.end('<main>needle fresh result</main>');
  }, true);
  const provider = await fixture((_req, res) => {
    calls++;
    res.end(
      JSON.stringify({ items: [1, 2, 3].map(i => ({ link: page + '/' + i, title: 'title' })) })
    );
  });
  const args = { query: 'needle' };
  await expect(handleWebSearch({ ...args, classification: 'public' }, logger)).rejects.toThrow();
  expect(body(await handleWebSearch(args, logger)).error.code).toBe('disclosure_denied');
  expect(calls).toBe(0);
  configure({
    ALLOW_SEARCH_DISCLOSURE: 'true',
    SEARCH_PROVIDER_URL: provider + '/search',
    MAX_PAGES: '1',
  });
  await authorizeEndpoints();
  const result = body(await handleWebSearch(args, logger));
  expect(
    result.queries[0].result.items[0].inPageMatchingReferences.relevantChunks[0].text
  ).toContain('needle');
  expect(result.queries[0].result.items[1].error.code).toBe('limit_exceeded');
  expect(pages).toBe(1);
  expect(calls).toBe(1);
  expect(getPageText(page + '/1')).toBeUndefined();
});
test('legacy directory and unknown classification never reuse or write records, including find and forced refresh', async () => {
  const data = await mkdtemp(join(process.cwd(), '.legacy-'));
  let hits = 0,
    embeddings = 0;
  const page = await fixture((req, res) => {
    if (req.headers['if-none-match']) return res.writeHead(304).end();
    res.end('<article>fresh needle ' + ++hits + '</article>');
  }, true);
  const endpoint = await fixture((_req, res) => {
    embeddings++;
    res.end('{}');
  });
  const url = page + '/doc';
  try {
    configure({ DATA_DIR: data, VECTOR_DB_MODE: 'inline', ...trusted, ALLOW_RETENTION: 'true' });
    await replaceChunksForUrl(
      url,
      [{ id: 'legacy', text: 'old secret', embedding: [1, 1], tokens: 2 }],
      {
        document: { title: 'old secret', etag: 'legacy', content_hash: 'old' },
        embeddingConfig: { modelName: 'legacy', dimension: 2 },
      }
    );
    expect((await documents.getDocument(url))?.title).toBe('old secret');
    await closeGlobalPool();
    configure({
      DATA_DIR: data,
      VECTOR_DB_MODE: 'inline',
      ALLOW_EMBEDDING_DISCLOSURE: 'true',
      ALLOW_RETENTION: 'true',
      EMBEDDING_SERVER_URL: endpoint,
    });
    const read = jest.spyOn(documents, 'getDocument');
    await authorizeEndpoints();
    for (const args of [
      { query: 'needle' },
      { find: { pattern: 'needle' } },
      { find: { pattern: 'needle' }, forceRefresh: true },
      {},
    ]) {
      await expect(
        handleReadFromPage({ url, ...args, classification: 'public' }, logger)
      ).rejects.toThrow();
      const result = await handleReadFromPage({ url, ...args }, logger);
      expect(result.content[0].text).toContain('needle');
      expect(result.content[0].text).not.toContain('old secret');
      expect(getPageText(url)).toBeUndefined();
    }
    expect((await fetchAndPersistDocument(url)).bodyText).toContain('fresh');
    expect(read).not.toHaveBeenCalled();
    expect(hits).toBe(5);
    expect(embeddings).toBe(0);
    read.mockRestore();
    await expect(documents.getDocument(url)).rejects.toThrow('disclosure_denied');
    configure({ DATA_DIR: data, VECTOR_DB_MODE: 'inline', ...trusted, ALLOW_RETENTION: 'true' });
    expect(await documents.getDocument(url)).toBeNull();
    const rows = await (
      await getPool()
    ).withConnection(conn =>
      promisifyAll(
        conn,
        'SELECT title, etag, content_hash, id, text FROM documents JOIN chunks USING(url) WHERE url = ?',
        [url]
      )
    );
    expect(rows).toEqual([
      {
        title: 'old secret',
        etag: 'legacy',
        content_hash: 'old',
        id: 'legacy',
        text: 'old secret',
      },
    ]);
  } finally {
    await closeGlobalPool();
    await rm(data, { recursive: true, force: true });
  }
});
test('embedding outage keeps lexical retrieval and capability, with closed log fields', async () => {
  const page = await fixture((_req, res) => res.end('<main>privateNeedle visible</main>'), true);
  const endpoint = await fixture((_req, res) => res.writeHead(400).end('privateNeedle'));
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint });
  await authorizeEndpoints();
  const result = body(await handleReadFromPage({ url: page, query: 'privateNeedle' }, logger));
  expect(result.queries[0].results[0].text).toContain('visible');
  expect(result.warnings).toContain('embedding_unavailable');
  expect(capabilityState().capabilities.semanticSearch).toBe(true);
  logger
    .child({ query: 'privateNeedle', url: page, correlationId: generateCorrelationId() })
    .error({ error: new Error(page) }, 'privateNeedle');
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.join('')).not.toMatch(/privateNeedle|http|127\.0/);
  for (const line of lines)
    expect(
      Object.keys(JSON.parse(line)).every(key => ['level', 'reason', 'correlationId'].includes(key))
    ).toBe(true);
});
test('startup checks the sandbox report, omits unavailable tools, rejects cached calls and needs no embedding credentials', async () => {
  delete process.env.EMBEDDING_SERVER_URL;
  delete process.env.EMBEDDING_SERVER_API_KEY;
  delete process.env.EMBEDDING_MODEL_NAME;
  const report = jest.fn().mockResolvedValue('Seccomp-BPF sandbox No\nPID namespaces Yes');
  jest.mocked(chromium.launch).mockResolvedValueOnce(fakeBrowser(report));
  await new InitializationService().initialize();
  expect(report).toHaveBeenCalled();
  const client = new Client({ name: 'security-test', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(remote);
  await client.connect(local);
  try {
    const expected = {
      httpExtraction: true,
      browserExtraction: false,
      screenshots: false,
      semanticSearch: false,
    };
    expect(client.getServerCapabilities()?.experimental?.['mcp-search']).toMatchObject({
      capabilities: expected,
    });
    const list = await client.listTools();
    expect(list.tools.map(t => t.name)).toEqual(['web.readFromPage']);
    expect(list._meta).toMatchObject({
      capabilities: expected,
      reasons: { screenshots: 'sandbox_unverified' },
    });
    const call = await client.callTool({
      name: 'web.screenshot',
      arguments: { url: 'https://example.test/' },
    });
    expect(call).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'capability_unavailable' } },
      _meta: { capabilities: expected },
    });
    expect(chromium.launch).toHaveBeenCalledTimes(1);
  } finally {
    await client.close();
    await mcpServer.close();
  }
});
function fakeBrowser(innerText: jest.Mock) {
  return {
    newPage: async () => ({
      goto: async () => {},
      url: () => 'chrome://sandbox/',
      locator: () => ({ innerText }),
      close: async () => {},
    }),
    close: async () => {},
  } as unknown as import('playwright').Browser;
}
test('sandbox rechecked on use, transient launch failure leaves discovery intact', async () => {
  jest
    .mocked(chromium.launch)
    .mockResolvedValueOnce(
      fakeBrowser(
        jest
          .fn()
          .mockResolvedValue(
            'Seccomp-BPF sandbox Yes\nPID namespaces Yes\nYou are adequately sandboxed.'
          )
      )
    )
    .mockRejectedValueOnce(new Error('outage'))
    .mockResolvedValueOnce(fakeBrowser(jest.fn().mockResolvedValue('No sandbox')));
  await probeBrowser();
  const work = jest.fn();
  await expect(withPage(() => withBrowser(work))).rejects.toThrow('Browser runtime failed');
  expect(capabilityState().capabilities.screenshots).toBe(true);
  await expect(withPage(() => withBrowser(work))).rejects.toThrow('capability_unavailable');
  expect(work).not.toHaveBeenCalled();
});
test('browser subrequests share counters, enforce destinations and stop at 40', async () => {
  const url = await fixture((_req, res) => res.end('ok'), true);
  let route!: (route: Route) => Promise<void>;
  const context = {
    on: jest.fn(),
    routeWebSocket: async () => {},
    route: async (_: string, handle: typeof route) => {
      route = handle;
    },
  } as unknown as BrowserContext;
  const fulfill = jest.fn().mockResolvedValue(undefined);
  const request = (target: string) =>
    route({
      request: () => ({
        method: () => 'GET',
        isNavigationRequest: () => false,
        url: () => target,
        headers: () => ({}),
      }),
      abort: async () => {},
      fulfill,
    } as unknown as Route);
  await withPage(async () => {
    const check = await guardBrowserContext(context);
    await request(url);
    expect(scope().budget.used).toMatchObject({
      pages: 1,
      browserRequests: 1,
      wireBytes: 2,
      decodedBytes: 2,
    });
    for (let i = 1; i < 40; i++) browserRequest();
    await request(url);
    expect(check).toThrow('limit_exceeded');
  });
  await withPage(async () => {
    const check = await guardBrowserContext(context);
    await request('http://127.0.0.1/');
    expect(check).toThrow(addresses.BlockedAddressError);
  });
  expect(fulfill).toHaveBeenCalledTimes(1);
});

test('large DOM processing is terminated on expiry and the next invocation fetches fresh content', async () => {
  let hits = 0;
  const url = await fixture((_req, res) => {
    hits++;
    res.end('<article>' + 'needle sentence. '.repeat(2400) + '</article>');
  }, true);
  const termination = jest.spyOn(Worker.prototype, 'terminate');
  configure({ REQUEST_TIMEOUT_MS: '150' });
  holdDeadlines();
  const prepare = pageProcessor.preparePage;
  jest.spyOn(pageProcessor, 'preparePage').mockImplementationOnce((...args) => {
    const processing = prepare(...args);
    // Expire only once the real extraction worker has registered for cancellation.
    expireDeadline();
    return processing;
  });
  expect(
    body(await handleReadFromPage({ url, find: { pattern: 'needle' } }, logger)).error.code
  ).toBe('timeout');
  expect(termination.mock.contexts.map(worker => worker.threadId)).toEqual([-1]);
  configure();
  const next = body(await handleReadFromPage({ url, find: { pattern: 'needle' } }, logger));
  expect(termination.mock.contexts.map(worker => worker.threadId)).toEqual([-1, -1]);
  expect(next.totalMatches).toBe(2400);
  expect(hits).toBe(2);
  expect(getPageText(url + '/')).toBeUndefined();
});

test('embedding timeout reserves time for lexical recovery and closes the socket', async () => {
  const requests = jest.spyOn(HttpClient.prototype, 'request');
  const expireEmbedding = holdEmbeddingDeadlines();
  let disconnected!: () => void;
  const closed = new Promise<void>(resolve => (disconnected = resolve));
  const page = await fixture((_req, res) => res.end('<main>needle visible</main>'), true);
  const endpoint = await fixture((_req, res) => {
    res.once('close', disconnected);
    res.writeHead(200).write('[');
    expireEmbedding('needle');
  });
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint, REQUEST_TIMEOUT_MS: '1600' });
  await authorizeEndpoints();
  const result = body(await handleReadFromPage({ url: page, query: 'needle' }, logger));
  expect(result.queries[0].results[0].text).toContain('visible');
  expect(result.warnings).toContain('embedding_unavailable');
  expect(capabilityState().capabilities.semanticSearch).toBe(true);
  const embedding = requests.mock.calls.find(([options]) => options.path === '/v1/embeddings');
  expect(embedding?.[0].signal).toBeInstanceOf(AbortSignal);
  expect(embedding?.[0].signal).toMatchObject({ aborted: true });
  await closed;
});

test('embedding retries and successive batches cannot exceed the input ceiling', async () => {
  let hits = 0;
  const endpoint = await fixture((_req, res) => {
    hits++;
    res.writeHead(500).end('{}');
  });
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint, MAX_EMBEDDING_INPUTS: '2' });
  await authorizeEndpoints();
  await withCall(async () => {
    await expect(embedder(endpoint).embed(['a', 'b'])).rejects.toThrow('limit_exceeded');
    await expect(embedder(endpoint).embed(['c'])).rejects.toThrow('limit_exceeded');
    expect(scope().budget.used.embeddingInputs).toBe(2);
  });
  expect(hits).toBe(1);
});

test('a pending HTTP response cannot delay cleanup after client destruction', async () => {
  let finish!: () => void;
  const requests = jest.spyOn(HttpClient.prototype, 'request').mockImplementation(
    () =>
      new Promise((_, reject) => {
        finish = () => reject(new Error('finished'));
      }) as never
  );
  const request = fetchUrl('https://example.test', { timeoutMs: 30 }).catch(error => error);
  try {
    expect(await Promise.race([request, wait(300).then(() => null)])).toBeInstanceOf(TimeoutError);
    expect(requests.mock.contexts[0].destroyed).toBe(true);
  } finally {
    finish?.();
    await request;
  }
});

test.each([
  [
    'eligibility',
    'Previous chunks require a fresh eligible replacement',
    'All chunks coexist and are searchable together',
  ],
  ['metadata', 'deletes the document metadata and validators', 'documents table preserved'],
  [
    'logging',
    'Logs contain bounded reason codes',
    'Embedding dimension changed - recreating chunks table',
  ],
])('migration guidance covers %s', async (_name, expected, obsolete) => {
  const readme = await (await import('node:fs/promises')).readFile('README.md', 'utf8');
  const migration = readme
    .split('### Configuration Changes & Migration')[1]
    .split('### Data Isolation')[0];
  expect(migration).toContain(expected);
  expect(migration).not.toContain(obsolete);
});

test('MCP discovery announces search reauthorization and loss exactly once', async () => {
  const lookup = jest
    .spyOn(dns as { lookup: LookupFunction }, 'lookup')
    .mockImplementation((_h, _o, done) => done(new Error('offline'), []));
  configure({ ALLOW_SEARCH_DISCLOSURE: 'true', SEARCH_PROVIDER_URL: 'https://search.test' });
  await new InitializationService().initialize();
  const client = new Client({ name: 'discovery', version: '1' });
  const changed = jest.fn();
  client.setNotificationHandler(ToolListChangedNotificationSchema, changed);
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(remote);
  await client.connect(local);
  const list = async () => (await client.listTools()).tools.map(t => t.name);
  try {
    expect(await list()).not.toContain('web.search');
    lookup.mockImplementation((_h, _o, done) => done(null, [{ family: 4, address: '127.0.0.1' }]));
    await authorizeEndpoints();
    expect(await list()).toContain('web.search');
    expect(changed).toHaveBeenCalledTimes(1);
    await authorizeEndpoints();
    expect(changed).toHaveBeenCalledTimes(1);
    configure();
    expect(await list()).not.toContain('web.search');
    expect(changed).toHaveBeenCalledTimes(2);
  } finally {
    await client.close();
    await mcpServer.close();
  }
});

test('direct embedding storage cannot cross an otherwise identical deployment reset', async () =>
  withStore(async settings => {
    const provider = embedder('https://example.test');
    let finish!: (vectors: number[][]) => void;
    jest.spyOn(provider, 'embed').mockImplementation(
      () =>
        new Promise(resolve => {
          finish = resolve;
        })
    );
    const service = new EmbeddingIntegrationService(provider);
    const url = 'https://example.test/record';
    const pending = service.storeWithEmbeddings(url, [
      { id: 'one', text: 'former', tokens: 1, sectionPath: [], overlapTokens: 0 },
    ]);
    expect(finish).toBeDefined();
    configure(settings);
    finish([[1, 0]]);
    await expect(pending).rejects.toThrow('disclosure_denied');
    expect(await getAllChunksByUrl(url)).toEqual([]);
  }));
test.each(['change', 'delete'])('document %s revokes old index and HTTP identities', async action =>
  withStore(async () => {
    const url = 'https://example.test/record';
    await replaceChunksForUrl(url, [], { document: { content_hash: 'old' } });
    admitRecord('http:' + url, 'old');
    await documents.upsertDocument({ url, content_hash: 'old', title: 'refresh' });
    expect(hasDecision('index:' + url)).toBe(true);
    expect(hasDecision('http:' + url)).toBe(true);
    if (action === 'change') await documents.upsertDocument({ url, content_hash: 'new' });
    else await documents.deleteDocument(url);
    expect(hasDecision('index:' + url)).toBe(false);
    expect(hasDecision('http:' + url)).toBe(false);
  })
);
test.each(['missing', 'http-only'])(
  'direct similarity checks the stored index hash before embedding a %s row',
  async state =>
    withStore(async () => {
      const url = 'https://example.test/record';
      const provider = embedder('https://example.test');
      const embed = jest.spyOn(provider, 'embed').mockResolvedValue([[1, 0]]);
      if (state === 'http-only') {
        await documents.upsertDocument({ url, content_hash: 'other' });
        admitRecord('http:' + url, 'other');
      }
      // Deliberately stale ledger independent of any writer's invalidation logic.
      admitRecord('index:' + url, 'old');
      expect(hasDecision('index:' + url)).toBe(true);
      expect(
        await new EmbeddingIntegrationService(provider).searchSimilar(url, 'private', 1)
      ).toEqual([]);
      expect(embed).not.toHaveBeenCalled();
    })
);

async function withStore(testBody: (settings: NodeJS.ProcessEnv) => Promise<void>) {
  const data = await mkdtemp(join(process.cwd(), '.round-store-'));
  const settings = {
    ...trusted,
    ALLOW_RETENTION: 'true',
    VECTOR_DB_MODE: 'inline',
    DATA_DIR: data,
  };
  try {
    configure(settings);
    await testBody(settings);
  } finally {
    await closeGlobalPool();
    await rm(data, { recursive: true, force: true });
  }
}
test.each(['inline', 'thread', 'process'])(
  'global %s pool changes database on deployment reset',
  async mode =>
    withStore(async settings => {
      const options = {
        ...settings,
        VECTOR_DB_MODE: mode,
        VECTOR_DB_WORKER_PATH: join(process.cwd(), 'src/core/vector/store/worker/db-worker.js'),
      };
      const url = 'https://example.test/record';
      const write = (hash: string) =>
        replaceChunksForUrl(url, [], { document: { content_hash: hash } });
      const read = async () =>
        (await getPool()).withConnection(conn =>
          promisifyAll(conn, 'SELECT content_hash FROM documents')
        );
      configure(options);
      await write('a');
      expect(await read()).toEqual([{ content_hash: 'a' }]);
      configure({ ...options, DATA_DIR: join(settings.DATA_DIR!, 'second') });
      await write('b');
      expect((await documents.getDocument(url))?.content_hash).toBe('b');
      configure(options);
      expect(await read()).toEqual([{ content_hash: 'a' }]);
    })
);
test('inline constraint diagnostics omit record values', async () =>
  withStore(async () => {
    const pool = await getPool();
    const insert = () =>
      pool.withConnection(conn =>
        promisifyRunParams(conn, 'INSERT INTO documents(url) VALUES (?)', ['secretRecordValue'])
      );
    await insert();
    await expect(insert()).rejects.toThrow(/^MCP error -32603: Database error: database_failed$/);
  }));
test('inline read diagnostics omit SQL values', async () =>
  withStore(async () => {
    const pool = await getPool();
    await expect(
      pool.withConnection(conn => promisifyAll(conn, 'SELECT secretColumn FROM documents'))
    ).rejects.toThrow(/^MCP error -32603: Database error: database_failed$/);
  }));
test('inline initialization omits filesystem paths', async () => {
  configure({ ...trusted, DATA_DIR: join(process.cwd(), 'README.md', 'secretPath') });
  await expect(initDuckDb()).rejects.toThrow(/^MCP error -32603: Database error: database_failed$/);
});
test('data directory initialization omits filesystem paths', async () => {
  configure({ ...trusted, DATA_DIR: join(process.cwd(), 'README.md', 'secretPath') });
  const { initializeDataDirectory } = await import('../../src/utils/dataDirectory');
  await expect(initializeDataDirectory()).rejects.toThrow(/^database_failed$/);
});

test.each(['inline', 'worker'])(
  'expired queued %s reader never enters its callback',
  async mode => {
    const connect = jest
      .spyOn(workerClient, 'connectToWorker')
      .mockResolvedValue({ dbAll: async () => [], dbRun: async () => {}, retire: async () => {} });
    const pool =
      mode === 'inline'
        ? new DuckDbPool(
            { connect: cb => cb(null, { run: jest.fn(), all: jest.fn(), close: jest.fn() }) },
            { max: 1 }
          )
        : new WorkerDuckDbPool(1000, { closeDb: async () => {} });
    const held = await pool.acquire();
    const read = jest.fn(async () => []);
    let pending!: Promise<unknown>;
    try {
      await expect(
        withCall(() => (pending = pool.withConnection(read)), undefined, { callMs: 30 })
      ).rejects.toThrow(TimeoutError);
      pool.release(held as never);
      await pending.catch(() => {});
      expect(read).not.toHaveBeenCalled();
      if (mode === 'worker') expect(connect).toHaveBeenCalledTimes(1);
      await expect(pool.withConnection(async () => 42)).resolves.toBe(42);
    } finally {
      await pool.close();
    }
  }
);
test.each(['read', 'transaction'])(
  'cancelled worker %s releases the lease while its callback remains pending',
  async kind => {
    const retire = jest.fn(async () => {});
    const pool = new WorkerDuckDbPool(1000, { dbRun: async () => {}, closeDb: retire });
    let resume!: () => void;
    const block = (): Promise<void> =>
      new Promise<void>(resolve => {
        resume = resolve;
      });
    jest.useFakeTimers();
    try {
      const pending = withCall(
        () => (kind === 'read' ? pool.withConnection(block) : pool.runInTransaction(block)),
        undefined,
        { callMs: 30 }
      );
      const expired = expect(pending).rejects.toThrow(TimeoutError);
      // Let acquisition and BEGIN finish before the call can expire.
      await jest.advanceTimersByTimeAsync(0);
      expect(resume).toBeDefined();
      expect(retire).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(30);
      await expired;
      expect(retire).toHaveBeenCalledTimes(1);
      const next = Promise.race([
        pool.runInTransaction(async () => 42),
        new Promise<number>(resolve => setTimeout(() => resolve(0), 300)),
      ]);
      await jest.advanceTimersByTimeAsync(300);
      expect(await next).toBe(42);
    } finally {
      jest.useRealTimers();
      resume?.();
      await pool.close();
    }
  }
);
test('a late statement cannot use an expired worker connection', async () => {
  const send = jest.fn(async () => []);
  const pool = new WorkerDuckDbPool(1000, { dbAll: send, closeDb: async () => {} });
  let resume!: () => void;
  let late!: Promise<unknown>;
  try {
    await expect(
      withCall(
        () =>
          pool.withConnection(async conn => {
            late = new Promise<void>(resolve => {
              resume = resolve;
            })
              .then(() => new Promise<void>(resolve => conn.all('SELECT 1', resolve)))
              .catch(() => {});
            await late;
          }),
        undefined,
        { callMs: 30 }
      )
    ).rejects.toThrow(TimeoutError);
    resume();
    await late;
    expect(send).not.toHaveBeenCalled();
  } finally {
    await pool.close();
  }
});

test('nine delimiters alone force isolation for a tiny page with ample time', async () => {
  const stop = jest.spyOn(Worker.prototype, 'terminate');
  const run = (n: number) =>
    withCall(() => preparePage('<br>'.repeat(n) + 'needle', 'https://example.test/', true, 512));
  expect((await run(8)).extraction.textContent).toContain('needle');
  expect(stop).not.toHaveBeenCalled();
  expect((await run(9)).extraction.textContent).toContain('needle');
  expect(stop.mock.contexts.map(w => w.threadId)).toEqual([-1]);
});
test('direct extraction isolates 257 plain bytes even with ample time', async () => {
  const stop = jest.spyOn(Worker.prototype, 'terminate');
  const result = await extractContent('a'.repeat(257), 'https://example.test/');
  expect(result.textContent).toContain('aaa');
  expect(stop.mock.contexts.map(w => w.threadId)).toEqual([-1]);
});
test('direct extraction with little time isolates even a tiny fragment', async () => {
  const stop = jest.spyOn(Worker.prototype, 'terminate');
  holdDeadlines();
  const callMs = 30;
  const extraction = withCall(
    () => extractContent('needle '.repeat(22), 'https://example.test/'),
    undefined,
    { callMs }
  );
  jest.advanceTimersByTime(callMs);
  await expect(extraction).rejects.toThrow(TimeoutError);
  expect(stop.mock.contexts.map(w => w.threadId)).toEqual([-1]);
});

test('a rejected sibling waits for DOM termination', async () => {
  const stop = jest.spyOn(Worker.prototype, 'terminate');
  await expect(
    withCall(() =>
      Promise.all([
        preparePage('x'.repeat(257), 'https://example.test/', true, 512),
        Promise.reject(new Error('sibling')),
      ])
    )
  ).rejects.toThrow('sibling');
  expect(stop.mock.contexts.map(w => w.threadId)).toEqual([-1]);
});
test('browser close is acknowledged beyond the former cleanup cutoff', async () => {
  const b = fakeBrowser(
    jest
      .fn()
      .mockResolvedValue(
        'Seccomp-BPF sandbox Yes\nPID namespaces Yes\nYou are adequately sandboxed.'
      )
  );
  jest
    .mocked(chromium.launch)
    .mockResolvedValueOnce(b)
    .mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 650));
      return b;
    });
  await probeBrowser();
  const close = jest.spyOn(b, 'close');
  jest.useFakeTimers();
  try {
    const pending = withCall(() => withPage(() => withBrowser(jest.fn())), undefined, {
      pageMs: 30,
    });
    const settled = jest.fn();
    void pending.then(settled, settled);
    const expired = expect(pending).rejects.toThrow(TimeoutError);
    await jest.advanceTimersByTimeAsync(0);
    expect(chromium.launch).toHaveBeenCalledTimes(2);
    // The page has expired, but cleanup must wait for the late launch.
    await jest.advanceTimersByTimeAsync(649);
    expect(settled).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await expired;
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
test('unresolved embedding DNS cannot consume lexical recovery time', async () => {
  const page = await fixture((_req, res) => res.end('<main>needle visible</main>'), true);
  let hits = 0;
  const endpoint = (
    await fixture((_req, res) => {
      hits++;
      res.end('{}');
    })
  ).replace('127.0.0.1', 'service.test');
  const lookup = jest.spyOn(dns as { lookup: LookupFunction }, 'lookup');
  lookup.mockImplementation((_h, _o, done) => done(null, [{ family: 4, address: '127.0.0.1' }]));
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint, REQUEST_TIMEOUT_MS: '1200' });
  await authorizeEndpoints();
  holdDeadlines();
  let resolve!: () => void;
  let completed = false;
  lookup.mockImplementation((_h, _o, done) => {
    resolve = () => {
      completed = true;
      done(null, [{ family: 4, address: '127.0.0.1' }]);
    };
    // Finish socket setup before firing the request deadline with DNS pending.
    setImmediate(() => expireDeadline());
  });
  const result = body(await handleReadFromPage({ url: page, query: 'needle' }, logger));
  expect(resolve).toBeDefined();
  expect(completed).toBe(false);
  resolve();
  await new Promise<void>(done => setImmediate(done));
  expect(hits).toBe(0);
  expect(result.queries?.[0].results[0].text).toContain('visible');
  expect(result.warnings).toContain('embedding_unavailable');
});

test('cached find charges the separate title alongside returned metadata', async () => {
  const title = 'x'.repeat(500);
  const url =
    (await fixture(
      (_req, res) => res.end('<title>' + title + '</title><article>needle</article>'),
      true
    )) + '/';
  configure({ ...trusted, ALLOW_RETENTION: 'true' });
  const read = () =>
    handleReadFromPage({ url, find: { pattern: 'absent' }, includeMetadata: true }, logger);
  const response = body(await read());
  expect(response).toMatchObject({ title, matches: [] });
  expect(getPageText(url)?.metadata.title).toBe(title);
  expect(response.payload).not.toHaveProperty('metadata');
  const total = getPageText(url)!.bytes + textBytes(response.payload);
  expect(body(await withCall(read, undefined, { textBytes: total }))).toEqual(response);
  expect(body(await withCall(read, undefined, { textBytes: total - 1 })).error?.code).toBe(
    'limit_exceeded'
  );
});
test('retained vectors accumulate across individually valid batches', async () => {
  let hits = 0;
  const endpoint = await fixture((_req, res) => {
    hits++;
    res.end(JSON.stringify({ data: [{ index: 0, embedding: Array(1536).fill(1) }] }));
  });
  configure({
    ...trusted,
    EMBEDDING_SERVER_URL: endpoint,
    MAX_QUERIES: '1',
    CONCURRENCY: '1',
    MAX_WIRE_BYTES: '4096',
    MAX_DECOMPRESSED_BYTES: '4096',
    MAX_TEXT_BYTES: '4096',
    MAX_BUFFER_BYTES: '16384',
  });
  await authorizeEndpoints();
  const provider = new HttpEmbeddingProvider({
    type: 'http',
    serverUrl: endpoint,
    apiKey: original.EMBEDDING_SERVER_API_KEY,
    modelName: original.EMBEDDING_MODEL_NAME,
    batchSize: 1,
  });
  await expect(provider.embed(Array(8).fill('a'))).rejects.toThrow('limit_exceeded');
  expect(hits).toBe(2);
});

test.each(['google', 'brave', 'duckduckgo', 'tavily'] as const)(
  '%s adapter enforces its service shape and meters compressed errors',
  async provider => {
    const requests: string[] = [];
    const data = gzipSync('x'.repeat(66000));
    const endpoint = await fixture((req, res) => {
      requests.push(req.method + ' ' + req.url?.split('?')[0]);
      res.writeHead(503, { 'Content-Encoding': 'gzip' }).end(data);
    });
    configure({
      SEARCH_PROVIDER: provider,
      SEARCH_PROVIDER_URL: endpoint + '/search',
      ALLOW_SEARCH_DISCLOSURE: 'true',
      MAX_DECOMPRESSED_BYTES: '65000',
      MAX_WIRE_BYTES: '65000',
    });
    await authorizeEndpoints();
    const result = body(
      await handleWebSearch({ query: 'fixture', topic: 'news', timeRange: 'week' }, logger)
    );
    expect(result.queries[0].error.code).toBe('limit_exceeded');
    expect(requests).toEqual([provider === 'tavily' ? 'POST /search' : 'GET /search']);
  }
);

test('page text and chunk limits apply before cache admission or embedding', async () => {
  const page = await fixture(
    (_req, res) =>
      res.end('<main>' + '<p>technical notes about data and research. </p>'.repeat(40) + '</main>'),
    true
  );
  let hits = 0;
  const endpoint = await fixture((_req, res) => {
    hits++;
    res.end('{}');
  });
  for (const settings of [
    { MAX_TEXT_BYTES: '48' },
    { MAX_CHUNKS: '1', EMBEDDING_TOKENS_SIZE: '32' },
  ]) {
    configure({ ...trusted, ALLOW_RETENTION: 'true', EMBEDDING_SERVER_URL: endpoint, ...settings });
    await authorizeEndpoints();
    const result = body(await handleReadFromPage({ url: page, query: 'data' }, logger));
    expect(result.error.code).toBe('limit_exceeded');
    expect(getPageText(page + '/')).toBeUndefined();
  }
  expect(hits).toBe(0);
});

test('concurrent transient calls share neither partial content nor a failure', async () => {
  let hits = 0;
  const url = await fixture((_req, res) => {
    const seq = ++hits;
    setTimeout(
      () => res.writeHead(seq === 1 ? 503 : 200).end('<main>content version ' + seq + '</main>'),
      30
    );
  }, true);
  const read = async () =>
    body(await handleReadFromPage({ url, find: { pattern: 'content' } }, logger));
  const results = await Promise.all([read(), read()]);
  expect(results.find(r => r.error)?.error.status).toBe(503);
  expect(results.find(r => r.matches)?.matches[0].context).toContain('version 2');
  expect((await read()).matches[0].context).toContain('version 3');
  expect(getPageText(url + '/')).toBeUndefined();
});

test.each([
  ['Chromium sandboxing failed!', 'sandbox_unverified'],
  ["Executable doesn't exist", 'browser_missing'],
])(
  'permanent startup failure %s has a bounded reason and is not retried',
  async (message, reason) => {
    jest.mocked(chromium.launch).mockRejectedValueOnce(new Error(message));
    await probeBrowser();
    expect(capabilityState()).toMatchObject({
      capabilities: { httpExtraction: true, browserExtraction: false, screenshots: false },
      reasons: { browserExtraction: reason, screenshots: reason },
    });
    await expect(withPage(() => withBrowser(jest.fn()))).rejects.toThrow('capability_unavailable');
    expect(chromium.launch).toHaveBeenCalledTimes(1);
  }
);

test('round nested acquisitions spend a page each and reductions constrain the parent balance', async () => {
  const page = await fixture((_req, res) => res.end('ok'), true);
  await withCall(
    async () => {
      await expect(withPage(() => fetchUrl(page))).rejects.toThrow('limit_exceeded');
    },
    undefined,
    { pages: 1 }
  );
  await withCall(
    async () => {
      const parent = scope().budget;
      parent.charge('chunks', 2);
      await withCall(
        async () => {
          scope().budget.charge('chunks');
          expect(() => scope().budget.charge('chunks')).toThrow('limit_exceeded');
        },
        undefined,
        { chunks: 1 }
      );
      expect(parent.used.chunks).toBe(3);
      await expect(withCall(async () => 42, AbortSignal.abort())).rejects.toThrow(TimeoutError);
      await withCall(
        async () => {
          scope().budget.charge('chunks');
          expect(() => scope().budget.charge('chunks')).toThrow();
        },
        undefined,
        { chunks: 3 }
      );
    },
    undefined,
    { chunks: 4 }
  );
});

test('round direct similarity validates the whole batch and shares embedding inputs', async () => {
  let hits = 0;
  const endpoint = await fixture((_req, res) => {
    hits++;
    res.writeHead(400).end('{}');
  });
  configure({
    ...trusted,
    ALLOW_RETENTION: 'true',
    EMBEDDING_SERVER_URL: endpoint,
    MAX_QUERIES: '1',
    MAX_EMBEDDING_INPUTS: '1',
  });
  await authorizeEndpoints();
  const manager = (await SimilaritySearchManager.create(logger))!;
  const url = 'https://example.test/record';
  for (const order of [
    ['a', 'b'],
    ['b', 'a'],
  ]) {
    const batch = await manager.searchMultiple(order, url, 1);
    expect(batch.attempts).toStrictEqual(order[0] === 'a' ? [[], undefined] : [undefined, []]);
    expect(batch.budgets).toHaveLength(2);
    expect(batch.budgets[order.indexOf('a')]).toBeInstanceOf(Budget);
    expect(batch.budgets[order.indexOf('b')]).toBeUndefined();
    expect(batch.get('a')).toEqual([]);
    expect(batch.get('b')).toEqual([]);
  }
  await expect(manager.searchMultiple(['π'.repeat(513)], url, 1)).rejects.toThrow('limit_exceeded');
  expect(hits).toBe(0);
  configure({
    ...trusted,
    ALLOW_RETENTION: 'true',
    EMBEDDING_SERVER_URL: endpoint,
    MAX_EMBEDDING_INPUTS: '1',
  });
  await authorizeEndpoints();
  admitRecord('index:' + url, 'fixture');
  jest.spyOn(documents, 'getDocument').mockResolvedValue({ url, content_hash: 'fixture' });
  await manager.searchMultiple(['a', 'b'], url, 1);
  expect(hits).toBe(1);
  await manager.close();
});

test('round aggregate reservation includes retained responses and caller reductions', () => {
  expect(() => new Budget({ memoryBytes: 1 })).toThrow('invalid_limit_combination');
  configure({
    MAX_WIRE_BYTES: '1024',
    MAX_DECOMPRESSED_BYTES: '32768',
    MAX_TEXT_BYTES: '512',
    MAX_BUFFER_BYTES: '67072',
    CONCURRENCY: '1',
  });
  expect(getEnvironment).toThrow();
});
test('round late 503 preserves lexical fallback', async () => {
  holdDeadlines();
  const endpoint = await fixture((_req, res) => {
    jest.advanceTimersByTime(250);
    res.writeHead(503).end('{}');
  });
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint });
  await authorizeEndpoints();
  await expect(
    withCall(
      () =>
        withPage(async () => {
          try {
            await embedder(endpoint).embed(['a']);
          } catch {
            return 'lexical';
          }
        }),
      undefined,
      { pageMs: 600 }
    )
  ).resolves.toBe('lexical');
});

test.each([300, 40000])('round DOM worker exits before timeout is returned (%i)', async n => {
  const termination = jest.spyOn(Worker.prototype, 'terminate');
  // The page deadline must fire after preparePage has started the real worker.
  // Keep the cleanup bound on the real clock, independent of the page timer.
  jest.useFakeTimers();
  try {
    const started = jest.getRealSystemTime();
    const result = withCall(
      () =>
        withPage(() =>
          preparePage('<p>' + 'x'.repeat(n) + '</p>', 'https://example.test/', true, 512)
        ),
      undefined,
      { pageMs: 10 }
    );
    jest.advanceTimersByTime(10);
    await expect(result).rejects.toThrow(TimeoutError);
    expect(termination.mock.contexts.length).toBeGreaterThan(0);
    expect(termination.mock.contexts[0].threadId).toBe(-1);
    expect(jest.getRealSystemTime() - started).toBeLessThan(500);
  } finally {
    jest.useRealTimers();
  }
});
test('round browser launch cancelled before resolution closes before return', async () => {
  const b = fakeBrowser(
    jest
      .fn()
      .mockResolvedValue(
        'Seccomp-BPF sandbox Yes\nPID namespaces Yes\nYou are adequately sandboxed.'
      )
  );
  const close = jest.spyOn(b, 'close');
  jest
    .mocked(chromium.launch)
    .mockResolvedValueOnce(b)
    .mockImplementationOnce(async () => {
      await wait(60);
      return b;
    });
  await probeBrowser();
  close.mockClear();
  await expect(
    withCall(() => withPage(() => withBrowser(jest.fn())), undefined, { pageMs: 20 })
  ).rejects.toThrow(TimeoutError);
  expect(close).toHaveBeenCalledTimes(1);
});
test.each(['inline', 'worker'])('round cancelled %s transaction never commits', async mode => {
  const sqls: string[] = [];
  const run = async (sql: string) => {
    sqls.push(sql);
  };
  const pool =
    mode === 'worker'
      ? new WorkerDuckDbPool(1000, {
          dbRun: run,
          closeDb: async () => {
            sqls.push('retire');
          },
        })
      : new DuckDbPool({
          connect: cb =>
            cb(null, {
              run: (sql, done) => {
                void run(sql);
                done(null);
              },
              all: jest.fn(),
              close: jest.fn(),
            }),
        });
  await expect(
    withCall(() => withPage(() => pool.runInTransaction(() => wait(80))), undefined, { pageMs: 20 })
  ).rejects.toThrow(TimeoutError);
  await wait(100);
  expect(sqls).not.toContain('COMMIT');
  expect(sqls).toEqual(['BEGIN', expect.stringMatching(/ROLLBACK|retire/)]);
  await pool.close();
});

test('round pins are retried and failed operations are absent from discovery', async () => {
  jest.spyOn(mcpServer, 'getClientVersion').mockReturnValue(undefined);
  const lookup = jest
    .spyOn(dns as { lookup: LookupFunction }, 'lookup')
    .mockImplementation((_h, _o, done) => done(new Error('failed'), []));
  configure({
    ...trusted,
    EMBEDDING_SERVER_URL: 'https://embed.test',
    ALLOW_SEARCH_DISCLOSURE: 'true',
    SEARCH_PROVIDER_URL: 'https://search.test',
  });
  await new InitializationService().initialize();
  expect(capabilityState()).toMatchObject({
    capabilities: { semanticSearch: false },
    reasons: { semanticSearch: 'endpoint_denied', search: 'endpoint_denied' },
  });
  await expect(authorizeEndpoints()).rejects.toThrow('endpoint_denied');
  expect(lookup).toHaveBeenCalledTimes(4);
  lookup.mockImplementation((_h, _o, done) => done(null, [{ family: 4, address: '127.0.0.1' }]));
  await authorizeEndpoints();
  expect(capabilityState().capabilities.semanticSearch).toBe(true);
});
test('round full Chromium is selected for sandbox reports', async () => {
  await probeBrowser();
  expect(chromium.launch).toHaveBeenCalledWith(
    expect.objectContaining({ channel: 'chromium', chromiumSandbox: true, headless: true })
  );
});
test.each(['TimeoutError', 'Error'])(
  'round transient %s never implies verification and permits another probe',
  async name => {
    jest
      .mocked(chromium.launch)
      .mockRejectedValueOnce(Object.assign(new Error('outage'), { name }))
      .mockResolvedValueOnce(
        fakeBrowser(
          jest
            .fn()
            .mockResolvedValue(
              'Seccomp-BPF sandbox Yes\nPID namespaces Yes\nYou are adequately sandboxed.'
            )
        )
      );
    await probeBrowser();
    expect(capabilityState().capabilities.screenshots).toBe(false);
    await probeBrowser();
    expect(capabilityState().capabilities.screenshots).toBe(true);
  }
);
test('round permanent runtime sandbox loss changes discovery', async () => {
  const notify = jest.spyOn(mcpServer, 'sendToolListChanged').mockResolvedValue(undefined);
  jest.spyOn(mcpServer, 'getClientVersion').mockReturnValue({ name: 'fixture', version: '1' });
  jest
    .mocked(chromium.launch)
    .mockResolvedValueOnce(
      fakeBrowser(
        jest
          .fn()
          .mockResolvedValue(
            'Seccomp-BPF sandbox Yes\nPID namespaces Yes\nYou are adequately sandboxed.'
          )
      )
    )
    .mockRejectedValueOnce(new Error('Chromium sandboxing failed!'));
  await new InitializationService().initialize();
  notify.mockClear();
  await expect(withPage(() => withBrowser(jest.fn()))).rejects.toThrow('capability_unavailable');
  expect(capabilityState()).toMatchObject({
    capabilities: { screenshots: false },
    reasons: { screenshots: 'sandbox_unverified' },
  });
  expect(notify).toHaveBeenCalledTimes(1);
});

test('round a title cannot enter or leave a snapshot outside the text budget', async () => {
  const url =
    (await fixture(
      (_req, res) =>
        res.end(
          '<title>' +
            't'.repeat(500) +
            '</title><article><h2>Section</h2><p>' +
            'needle '.repeat(16) +
            '</p></article>'
        ),
      true
    )) + '/';
  configure({ ...trusted, ALLOW_RETENTION: 'true' });
  const read = (contextChars?: number) =>
    handleReadFromPage({ url, find: { pattern: 'needle', contextChars } }, logger);
  const limited = () => withCall(() => read(), undefined, { textBytes: 350 });
  expect(body(await limited()).error?.code).toBe('limit_exceeded');
  expect(getPageText(url)).toBeUndefined();
  // All 16 default contexts compete with the optional title for delivery.
  // Check acquisition and replay independently of that output ceiling.
  const wide = body(await read());
  expect(wide.totalMatches).toBe(16);
  expect(wide.matches.length).toBeGreaterThan(0);
  expect(wide.delivery.outcome).toBe('truncated');
  expect(getPageText(url)?.metadata.title).toHaveLength(500);
  expect(body(await limited()).error?.code).toBe('limit_exceeded');
  const narrow = body(await read(0));
  expect(narrow.title).toHaveLength(500);
  expect(narrow.matches).toHaveLength(16);
  expect(body(await withCall(() => read(0), undefined, { textBytes: 350 })).error?.code).toBe(
    'limit_exceeded'
  );
});
test('round in-flight acquisition cannot be retained across a configuration reset', async () => {
  const url =
    (await fixture((_req, res) => {
      configure({ ...trusted, ALLOW_RETENTION: 'true' });
      res.end('<p>needle</p>');
    }, true)) + '/';
  await handleReadFromPage({ url, find: { pattern: 'needle' } }, logger);
  expect(getPageText(url)).toBeUndefined();
});
test('round verified 304 retains semantic matches and accounts for reused representations', async () => {
  const data = await mkdtemp(join(process.cwd(), '.semantic-'));
  const endpoint = await fixture(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    res.end(
      JSON.stringify({
        data: JSON.parse(raw).input.map((_: string, index: number) => ({
          index,
          embedding: [1, 0],
        })),
      })
    );
  });
  const url =
    (await fixture((req, res) => {
      if (req.headers['if-none-match']) return res.writeHead(304).end();
      res
        .writeHead(200, { etag: '"v1"' })
        .end(
          '<title>' +
            'T'.repeat(500) +
            '</title><article><h2>Cars</h2><p>' +
            'engine '.repeat(24) +
            '</p></article>'
        );
    }, true)) + '/';
  configure({
    ...trusted,
    ALLOW_RETENTION: 'true',
    EMBEDDING_SERVER_URL: endpoint,
    DATA_DIR: data,
    VECTOR_DB_MODE: 'inline',
    SKIP_VSS_INSTALL: '1',
  });
  await authorizeEndpoints();
  const read = () => handleReadFromPage({ url, query: 'vehicles' }, logger);
  try {
    const first = body(await read());
    expect(first.queries[0].results).toHaveLength(1);
    const second = body(await read());
    expect(second.queries).toEqual(first.queries);
    expect(second.warnings).toBeUndefined();
    expect(body(await withCall(read, undefined, { textBytes: 350 })).error?.code).toBe(
      'limit_exceeded'
    );
  } finally {
    await closeGlobalPool();
    await rm(data, { recursive: true, force: true });
  }
});
test('round public deployment cannot serve legacy rows or embed their queries', async () => {
  const data = await mkdtemp(join(process.cwd(), '.legacy-'));
  const url = 'https://example.test/record';
  const settings = {
    ...trusted,
    ALLOW_RETENTION: 'true',
    DATA_DIR: data,
    VECTOR_DB_MODE: 'inline',
    SKIP_VSS_INSTALL: '1',
  };
  configure(settings);
  try {
    await replaceChunksForUrl(url, [{ id: 'one', text: 'secret', embedding: [1, 0], tokens: 1 }], {
      document: { content_hash: 'old', title: 'old' },
      embeddingConfig: { modelName: 'old', dimension: 2 },
    });
    configure(settings);
    expect(await documents.getDocument(url)).toBeNull();
    expect(await getAllChunksByUrl(url)).toEqual([]);
    expect(await similaritySearch(url, [1, 0], 1, 2)).toEqual([]);
    const provider = embedder('https://test.embedding.server');
    const embed = jest.spyOn(provider, 'embed').mockResolvedValue([[1, 0]]);
    expect(await new EmbeddingIntegrationService(provider).searchSimilar(url, 'secret', 1)).toEqual(
      []
    );
    expect(embed).not.toHaveBeenCalled();
  } finally {
    await closeGlobalPool();
    await rm(data, { recursive: true, force: true });
  }
});

test.each(['thread', 'process'])('round %s worker errors never expose SQL', async mode => {
  const data = await mkdtemp(join(process.cwd(), '.worker-'));
  configure({
    ...trusted,
    DATA_DIR: data,
    VECTOR_DB_MODE: mode,
    VECTOR_DB_WORKER_PATH: join(process.cwd(), 'src/core/vector/store/worker/db-worker.js'),
  });
  try {
    await expect(dbRun('SELECT secretRoundMarker FROM missing_table')).rejects.toThrow(
      /^database_failed$/
    );
  } finally {
    await closeDb();
    await rm(data, { recursive: true, force: true });
  }
});
test('round binding mutation cannot influence later log records', () => {
  const child = logger.child({ correlationId: generateCorrelationId() });
  child.setBindings?.({ query: 'secretRoundMarker' });
  child.info('event');
  expect(lines.join('')).not.toContain('secretRoundMarker');
  expect(child.setBindings).toBeUndefined();
});
test('round similarity errors carry no raw URL or original exception', async () => {
  configure({ ...trusted, ALLOW_RETENTION: 'true' });
  const log = { ...logger, child: jest.fn(), warn: jest.fn() };
  log.child.mockReturnValue(log);
  const manager = (await SimilaritySearchManager.create(log))!;
  jest
    .spyOn(EmbeddingIntegrationService.prototype, 'searchSimilar')
    .mockRejectedValueOnce(new Error('secretRoundMarker'));
  await manager.searchSimilar('https://secret.test/', 'q', 1);
  const fields = log.warn.mock.calls[0][0];
  expect(fields.errorType).toBe('embedding');
  expect(fields.error?.originalError).toBeUndefined();
  expect(fields.error?.message ?? '').not.toMatch(/secret/);
  await manager.close();
});
describe.each(['google', 'brave', 'tavily', 'duckduckgo'])('%s', provider => {
  test.each([true, false])(
    'round provider error in 200 is a bounded failure (minimal %s)',
    async minimal => {
      const endpoint = await fixture((_req, res) =>
        res.end(JSON.stringify({ error: { message: 'secretRoundMarker' } }))
      );
      configure({
        SEARCH_PROVIDER: provider,
        ALLOW_SEARCH_DISCLOSURE: 'true',
        SEARCH_PROVIDER_URL: endpoint,
      });
      await authorizeEndpoints();
      const result = await handleWebSearch({ query: 'q', minimal }, logger);
      expect(result.content[0].text).not.toContain('secretRoundMarker');
      expect(body(result)).toMatchObject({
        error: { code: 'all_queries_failed' },
        queries: [{ error: { code: 'http_error' } }],
      });
    }
  );
});
test.each([200, 503])(
  'wire-only overflow on HTTP %i with decoded capacity remaining',
  async status => {
    const url = await fixture((_req, res) => res.writeHead(status).end(Buffer.alloc(1025)), true);
    configure({ MAX_WIRE_BYTES: '1024', MAX_DECOMPRESSED_BYTES: '2048' });
    await expect(fetchUrl(url)).rejects.toMatchObject({ reason: 'limit_exceeded' });
  }
);
test.each([
  [1150001, 1],
  [1, 1500001],
])('image size rejects %i pixels and %i bytes with four slots free', (pixels, bytes) => {
  const budget = new Budget();
  expect(() => budget.image(pixels, bytes)).toThrow('limit_exceeded');
  expect(budget.used.images).toBe(0);
  budget.image(1150000, 1500000);
  expect(budget.used.images).toBe(1);
});
test.each(['google', 'brave', 'duckduckgo', 'tavily'] as const)(
  'strict search shape rejects extra %s payload before transport',
  async op => {
    let hits = 0;
    const endpoint = await fixture((_req, res) => {
      hits++;
      res.end('{}');
    });
    configure({
      SEARCH_PROVIDER: op,
      SEARCH_PROVIDER_URL: endpoint,
      ALLOW_SEARCH_DISCLOSURE: 'true',
    });
    await authorizeEndpoints();
    const params = {
      google: {
        q: 'x',
        num: '1',
        key: original.SEARCH_ENGINE_API_KEY!,
        cx: original.GOOGLE_SEARCH_ENGINE_ID!,
      },
      brave: { q: 'x', count: '1' },
      duckduckgo: { q: 'x', format: 'json', no_html: '1', skip_disambig: '1' },
      tavily: { query: 'x', topic: 'general', search_depth: 'basic', max_results: 1 },
    };
    const submit = (extra: Record<string, string>) => {
      if (op === 'tavily')
        return serviceRequest(
          providers.tavily,
          { method: 'POST', body: JSON.stringify({ ...params.tavily, ...extra }) },
          op
        );
      return serviceRequest(
        providers[op] + '?' + new URLSearchParams({ ...params[op], ...extra }),
        { method: 'GET' },
        op
      );
    };
    await withCall(async () => {
      await expect(submit({ url: 'hidden' })).rejects.toThrow('endpoint_denied');
      expect(hits).toBe(0);
      expect((await submit({})).statusCode).toBe(200);
    });
    expect(hits).toBe(1);
  }
);

test('round release documentation covers sandbox, retention and control errors', async () => {
  const readme = await (await import('node:fs/promises')).readFile('README.md', 'utf8');
  expect(readme).not.toMatch(
    /sandbox disabled|Old stored rows return|Subsequent searches reuse the cached snapshot/
  );
  for (const code of [
    'endpoint_denied',
    'disclosure_denied',
    'capability_unavailable',
    'limit_exceeded',
  ])
    expect(readme).toContain('| `' + code + '` |');
});
test('round a delayed 503 still returns a lexical page within 600ms', async () => {
  holdDeadlines();
  const page = await fixture((_req, res) => res.end('<main>needle visible</main>'), true);
  let submissions = 0;
  const endpoint = await fixture((_req, res) => {
    submissions++;
    jest.advanceTimersByTime(250);
    res.writeHead(503).end('{}');
  });
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint, REQUEST_TIMEOUT_MS: '600' });
  await authorizeEndpoints();
  const result = body(await handleReadFromPage({ url: page, query: 'needle' }, logger));
  expect(submissions).toBe(1);
  expect(result.queries[0].results[0].text).toContain('visible');
  expect(result.warnings).toContain('embedding_unavailable');
});

test('page waits for outstanding socket DNS and refuses late connection', async () => {
  let complete = false;
  let hits = 0;
  const endpoint = (
    await fixture((_req, res) => {
      hits++;
      res.end('{}');
    })
  ).replace('127.0.0.1', 'service.test');
  const lookup = jest.spyOn(dns as { lookup: LookupFunction }, 'lookup');
  lookup.mockImplementation((_host, _options, done) =>
    done(null, [{ family: 4, address: '127.0.0.1' }])
  );
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint });
  await authorizeEndpoints();
  lookup.mockImplementation((_host, _options, done) => {
    setTimeout(() => {
      complete = true;
      done(null, [{ family: 4, address: '127.0.0.1' }]);
    }, 80);
  });
  await expect(
    withCall(() => embedder(endpoint).embed(['approved']), undefined, { callMs: 30 })
  ).rejects.toThrow(TimeoutError);
  expect(complete).toBe(true);
  expect(hits).toBe(0);
});
test('browser route cancellation drains before the page returns', async () => {
  let route!: (route: Route) => Promise<void>;
  let cancelled = false;
  const context = {
    on: jest.fn(),
    routeWebSocket: async () => {},
    route: async (_: string, handle: typeof route) => {
      route = handle;
    },
  } as unknown as BrowserContext;
  await withPage(async () => {
    await guardBrowserContext(context);
    void route({
      request: () => ({ method: () => 'POST' }),
      abort: async () => {
        await wait(60);
        cancelled = true;
      },
    } as unknown as Route);
  });
  expect(cancelled).toBe(true);
});
test('cached headings spend text allowance even for a literal miss', async () => {
  const url =
    (await fixture(
      (_req, res) =>
        res.end('<article><h2>Topic</h2><p>' + 'needle '.repeat(21) + '</p></article>'),
      true
    )) + '/';
  configure({ ...trusted, ALLOW_RETENTION: 'true' });
  const read = () => handleReadFromPage({ url, find: { pattern: 'absent' } }, logger);
  const response = body(await read());
  const page = getPageText(url)!;
  expect(page.headings.map(h => h.text)).toEqual(['Topic']);
  const withoutHeading = textBytes([page.text, page.metadata, page.note, response.payload]);
  expect(body(await withCall(read, undefined, { textBytes: withoutHeading + 5 }))).toEqual(
    response
  );
  expect(body(await withCall(read, undefined, { textBytes: withoutHeading })).error?.code).toBe(
    'limit_exceeded'
  );
});
test.each([
  { one: 500, two: 500, bytes: 0 },
  { one: 300, two: 300, bytes: 1404 },
  { one: 300, two: 500, bytes: 702 },
])('completed provider payloads remain charged for later batches ($one, $two)', async sizes => {
  const endpoint = await fixture((req, res) => {
    const query = new URL(req.url!, 'http://localhost').searchParams.get('q');
    res.end(
      JSON.stringify({ items: [], message: 'x'.repeat(query === 'one' ? sizes.one : sizes.two) })
    );
  });
  configure({
    ALLOW_SEARCH_DISCLOSURE: 'true',
    SEARCH_PROVIDER_URL: endpoint,
    MAX_TEXT_BYTES: '1600',
    CONCURRENCY: '1',
  });
  await authorizeEndpoints();
  const provider = jest.spyOn(BatchedSearchProvider.prototype, 'search');
  for (const query of [
    ['one', 'two'],
    ['two', 'one'],
  ] as const) {
    await withCall(async () => {
      provider.mockClear();
      const result = body(await handleWebSearch({ query, enableSimilaritySearch: false }, logger));
      const batches = await Promise.all(provider.mock.results.map(call => call.value));
      const internal = batches.flatMap(batch => batch.queries);
      expect(result.error?.code).toBe(sizes.bytes ? undefined : 'all_queries_failed');
      expect(result.queries).toHaveLength(2);
      query.forEach((name, i) => {
        const entry = result.queries[i];
        expect(entry.query).toBe(name);
        if (sizes[name] === 500) expect(entry.error.code).toBe('limit_exceeded');
        else {
          const charged = internal.find(row => row.query === name)!;
          expect(charged.result?.raw).toMatchObject({ message: 'x'.repeat(300) });
          expect(Buffer.byteLength(JSON.stringify(charged))).toBe(702);
          expect(entry.result).toEqual({ provider: charged.result!.provider, items: [] });
          expect(entry.result).not.toHaveProperty('raw');
        }
      });
      expect(scope().budget.used.textBytes).toBe(sizes.bytes);
    });
  }
});

test('SPA conversion and visibility parsing stay off the parent thread', async () => {
  const convert = jest.spyOn(headings, 'convertWithTextHeadings');
  const visible = jest.spyOn(spa, 'getVisibleHtmlTextLength');
  const b = fakeBrowser(
    jest
      .fn()
      .mockResolvedValue(
        'Seccomp-BPF sandbox Yes\nPID namespaces Yes\nYou are adequately sandboxed.'
      )
  );
  const text = 'rendered '.repeat(100);
  const html = '<article><p>' + text + '</p></article>';
  b.newContext = jest.fn().mockResolvedValue({
    on: jest.fn(),
    routeWebSocket: jest.fn(),
    route: jest.fn(),
    addInitScript: jest.fn(),
    newPage: async () => ({
      goto: jest.fn(),
      waitForTimeout: jest.fn(),
      evaluate: jest.fn().mockResolvedValueOnce(html).mockResolvedValueOnce({
        markedText: text,
        cleanedHtml: html,
        contentLength: text.length,
        sectionPaths: [],
      }),
    }),
  });
  jest.mocked(chromium.launch).mockResolvedValue(b);
  await probeBrowser();
  const result = await spa.extractWithSpa('<div id="root"></div>', {
    url: 'https://example.test/',
  });
  expect(result.markdownContent).toContain('rendered');
  expect(convert).not.toHaveBeenCalled();
  expect(visible).not.toHaveBeenCalled();
});

test('nested network accounting reaches the enclosing budget', async () => {
  const url = await fixture((_req, res) => res.end('page'), true);
  await withCall(async () => {
    await withCall(() => fetchUrl(url), undefined, { pages: 1 });
    expect(scope().budget.used).toMatchObject({ wireBytes: 4, decodedBytes: 4, pages: 1 });
  });
});
test('raw worker IPC has only a bounded code for failing SQL', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.ipc-'));
  const worker = new Worker(join(process.cwd(), 'src/core/vector/store/worker/db-worker.js'), {
    workerData: { dbPath: join(dir, 'db.duckdb') },
  });
  try {
    const [ready] = await once(worker, 'message');
    expect(ready.type).toBe('init-success');
    worker.postMessage({ id: 42, type: 'run', sql: 'SELECT secretRoundMarker FROM missing_table' });
    expect((await once(worker, 'message'))[0]).toEqual({
      id: 42,
      type: 'error',
      error: 'database_failed',
    });
  } finally {
    worker.postMessage({ id: 43, type: 'close' });
    await once(worker, 'exit');
    await rm(dir, { recursive: true, force: true });
  }
});

test('a boolean cannot join two HTTP acquisitions to one page', async () => {
  const hits: string[] = [];
  const base = await fixture((req, res) => {
    hits.push(req.url!);
    res.end('ok');
  }, true);
  const acquire = (path: string) => fetchUrl(base + path, {}, true as never);
  await withCall(
    () =>
      withPage(async () => {
        await Promise.allSettled([acquire('/first'), acquire('/second')]);
        expect(hits).toEqual([]);
      }),
    undefined,
    { pages: 1 }
  );
});

test('a valid page token cannot be replayed for another acquisition', async () => {
  const hits: string[] = [];
  const base = await fixture((req, res) => {
    hits.push(req.url!);
    res.end('ok');
  }, true);
  await withPage(async token => {
    await fetchUrl(base + '/one', {}, token);
    await expect(fetchUrl(base + '/one', {}, token)).rejects.toThrow('limit_exceeded');
  });
  expect(hits).toEqual(['/one']);
});

test('successive similarity batches spend the same query balance', async () => {
  let hits = 0;
  const endpoint = await fixture((_req, res) => {
    hits++;
    res.writeHead(400).end('{}');
  });
  configure({
    ...trusted,
    ALLOW_RETENTION: 'true',
    EMBEDDING_SERVER_URL: endpoint,
    MAX_QUERIES: '1',
  });
  await authorizeEndpoints();
  const url = 'https://example.test/record';
  admitRecord('index:' + url, 'fixture');
  jest.spyOn(documents, 'getDocument').mockResolvedValue({ url, content_hash: 'fixture' });
  const manager = (await SimilaritySearchManager.create(logger))!;
  await withCall(async () => {
    await manager.searchMultiple(['a'], url, 1);
    expect(hits).toBe(1);
    await expect(manager.searchMultiple(['a'], url, 1)).rejects.toThrow('limit_exceeded');
  });
  expect(hits).toBe(1);
  await manager.close();
});
test('direct provider requests accumulate per call', async () => {
  let hits = 0;
  const endpoint = await fixture((_req, res) => {
    hits++;
    res.end('{}');
  });
  const send = () => serviceRequest(providers.brave + '?q=a&count=1', { method: 'GET' }, 'brave');
  configure({
    SEARCH_PROVIDER: 'brave',
    ALLOW_SEARCH_DISCLOSURE: 'true',
    SEARCH_PROVIDER_URL: endpoint,
    MAX_QUERIES: '1',
  });
  await authorizeEndpoints();
  await withCall(async () => {
    await send();
    await expect(send()).rejects.toThrow('limit_exceeded');
  });
  expect(hits).toBe(1);
});

test('render stage binds the original HTTP URL even with unused pages', async () => {
  const url = 'https://example.test/one';
  const render = jest.fn(async () => {});
  await withPage(async token => {
    await withAcquisition('http', url, token, async () => {});
    expect(() => withAcquisition('render', url + '2', token, render)).toThrow('limit_exceeded');
    expect(render).not.toHaveBeenCalled();
    await withAcquisition('render', url, token, render);
    expect(render).toHaveBeenCalledTimes(1);
  });
});

test('one valid Tavily POST spends one query', async () => {
  let hits = 0;
  const endpoint = await fixture((_req, res) => {
    hits++;
    res.end('{}');
  });
  configure({
    SEARCH_PROVIDER: 'tavily',
    SEARCH_PROVIDER_URL: endpoint,
    ALLOW_SEARCH_DISCLOSURE: 'true',
  });
  await authorizeEndpoints();
  await withCall(async () => {
    const payload = { query: 'x', topic: 'general', search_depth: 'basic', max_results: 1 };
    const response = await serviceRequest(
      providers.tavily,
      { method: 'POST', body: JSON.stringify(payload) },
      'tavily'
    );
    expect(response.statusCode).toBe(200);
    expect(hits).toBe(1);
    expect(scope().budget.used.queries).toBe(1);
  });
});

test('revoked socket lookup ignores a late DNS answer without a second callback', async () => {
  let answer!: () => void;
  jest
    .spyOn(dns as { lookup: LookupFunction }, 'lookup')
    .mockImplementation((_host, _opts, done) => {
      answer = () => done(null, [{ address: '8.8.8.8', family: 4 }]);
    });
  const socket = jest.fn();
  await withPage(async () => {
    publicDestination(new URL('https://example.org/'))('example.org', { all: true }, socket);
    expect(socket).not.toHaveBeenCalled();
  });
  expect(socket).toHaveBeenCalledWith(expect.objectContaining({ reason: 'endpoint_denied' }), []);
  expect(socket).toHaveBeenCalledTimes(1);
  answer();
  expect(socket).toHaveBeenCalledTimes(1);
});

test('pool rejects an identical deployment reset during asynchronous creation', async () =>
  withStore(async settings => {
    // No call scope or deadline, no previous pool. The first check has already run.
    const opening = getPool();
    configure(settings);
    await expect(opening).rejects.toThrow('deployment_changed');
  }));

async function navigationContext() {
  let route!: (route: Route) => Promise<void>;
  const guard = await guardBrowserContext({
    on: jest.fn(),
    routeWebSocket: async () => {},
    route: async (_: string, handler: typeof route) => {
      route = handler;
    },
  } as unknown as BrowserContext);
  const request = async (target: string, childFrame = false) => {
    let aborted = false;
    await route({
      request: () => ({
        method: () => 'GET',
        isNavigationRequest: () => true,
        url: () => target,
        headers: () => ({}),
        frame: () => ({ parentFrame: () => (childFrame ? {} : null) }),
      }),
      abort: async () => {
        aborted = true;
      },
      fulfill: async () => {},
    } as unknown as Route);
    guard();
    if (aborted) throw new Error('aborted');
  };
  const goto = jest.fn((target: string) => request(target));
  return {
    request,
    goto,
    navigate: (url: string) =>
      guard.navigate({ goto } as unknown as import('playwright').Page, url, 1000),
  };
}

test('independent browser navigations cannot reuse the HTTP page for another URL', async () => {
  const hits: string[] = [];
  const base = await fixture((req, res) => {
    hits.push(req.url!);
    res.end('ok');
  }, true);
  await withCall(
    () =>
      withPage(async token => {
        await fetchUrl(base + '/initial', {}, token);
        for (const path of ['/pageA', '/pageB']) {
          const browser = await navigationContext();
          await expect(browser.navigate(base + path)).rejects.toThrow('limit_exceeded');
          expect(browser.goto).not.toHaveBeenCalled();
        }
        await (await navigationContext()).navigate(base + '/initial');
        expect(scope().budget.used.pages).toBe(1);
      }),
    undefined,
    { pages: 1 }
  );
  expect(hits).toEqual(['/initial', '/initial']);
});

test('browser-initiated navigation cannot replay the fulfilled main request', async () => {
  let hits = 0;
  const url =
    (await fixture((_req, res) => {
      hits++;
      res.end('ok');
    }, true)) + '/';
  await withCall(
    () =>
      withPage(async () => {
        const browser = await navigationContext();
        await browser.navigate(url);
        await expect(browser.request(url)).rejects.toThrow('limit_exceeded');
      }),
    undefined,
    { pages: 1 }
  );
  expect(hits).toBe(1);
});

test('browser redirect continues the single claimed navigation only at the resolved URL', async () => {
  const hits: string[] = [];
  const base = await fixture((req, res) => {
    hits.push(req.url!);
    if (req.url === '/start') return res.writeHead(302, { location: '/end' }).end();
    res.end('ok');
  }, true);
  await withCall(
    () =>
      withPage(async () => {
        const browser = await navigationContext();
        await browser.navigate(base + '/start');
        expect(scope().budget.used).toMatchObject({ pages: 1, browserRequests: 3 });
        await expect(browser.navigate(base + '/start')).rejects.toThrow('limit_exceeded');
      }),
    undefined,
    { pages: 1 }
  );
  expect(hits).toEqual(['/start', '/end', '/end']);
});

test('browser-initiated navigation spends a spare page before transport', async () => {
  const hits: string[] = [];
  const base = await fixture((req, res) => {
    hits.push(req.url!);
    res.end('ok');
  }, true);
  await withPage(async () => {
    const browser = await navigationContext();
    await browser.navigate(base + '/first');
    await browser.request(base + '/second');
    expect(scope().budget.used.pages).toBe(2);
  });
  expect(hits).toEqual(['/first', '/second']);
});

test.each([1, 2])('semantic retry counts submissions with %i query slots', async slots =>
  withStore(async settings => {
    const received: string[][] = [];
    const endpoint = await fixture(async (req, res) => {
      let payload = '';
      for await (const chunk of req) payload += chunk;
      received.push(JSON.parse(payload).input);
      if (received.length === 1) return res.writeHead(503).end('{}');
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
    });
    configure({ ...settings, EMBEDDING_SERVER_URL: endpoint, MAX_QUERIES: String(slots) });
    await authorizeEndpoints();
    const url = 'https://example.test/record';
    await replaceChunksForUrl(url, [{ id: 'one', text: 'indexed', tokens: 1, embedding: [1, 0] }], {
      embeddingConfig: { modelName: original.EMBEDDING_MODEL_NAME!, dimension: 2 },
    });
    const service = new EmbeddingIntegrationService(embedder(endpoint));
    await withCall(async () => {
      const result = service.searchSimilar(url, 'needle', 1);
      if (slots === 1) await expect(result).rejects.toThrow('limit_exceeded');
      else await expect(result).resolves.toMatchObject([{ id: 'one' }]);
      expect(received).toEqual(Array(slots).fill(['needle']));
      expect(scope().budget.used).toMatchObject({ queries: slots, embeddingInputs: slots });
    });
  })
);

test('transient retry charges only the query prefix of a mixed batch', async () => {
  let hits = 0;
  const endpoint = await fixture(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    hits++;
    if (hits === 1) return res.writeHead(503).end('{}');
    res.end(
      JSON.stringify({
        data: JSON.parse(payload).input.map((_: string, index: number) => ({
          index,
          embedding: [1, 0],
        })),
      })
    );
  });
  const url = await fixture(
    (_req, res) => res.end('<article>' + 'needle '.repeat(22) + '</article>'),
    true
  );
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint, MAX_QUERIES: '2' });
  await authorizeEndpoints();
  await withCall(async () => {
    const response = body(await handleReadFromPage({ url, query: 'needle' }, logger));
    expect(response.queries[0].results[0].score).toBe(1);
    expect(hits).toBe(2);
    expect(scope().budget.used).toMatchObject({ queries: 2, embeddingInputs: 4 });
  });
});

test.each([false, true])(
  'fresh find uses the exact title allowance with metadata %s',
  async includeMetadata => {
    const html = '<title>Seven77</title><article>' + 'needle '.repeat(22) + '</article>';
    const url = (await fixture((_req, res) => res.end(html), true)) + '/';
    const read = () =>
      handleReadFromPage({ url, find: { pattern: 'absent' }, includeMetadata }, logger);
    const { extraction, metadata } = await withCall(() => preparePage(html, url, true, 512));
    const result = body(await read());
    expect(result).toMatchObject({ title: 'Seven77', matches: [] });
    expect(metadata.title).toBe('Seven77');
    expect(result.payload).not.toHaveProperty('metadata');
    const total = textBytes(extraction) + textBytes(metadata) + textBytes(result.payload);
    expect(body(await withCall(read, undefined, { textBytes: total }))).toEqual(result);
    expect(body(await withCall(read, undefined, { textBytes: total - 1 })).error.code).toBe(
      'limit_exceeded'
    );
  }
);

test('direct inline raw fallback spends no second page when browser is unavailable', async () => {
  const stop = jest.spyOn(Worker.prototype, 'terminate');
  await withCall(
    () =>
      withPage(async () => {
        const result = await extractContent('<main>needle</main>', 'https://example.test/');
        expect(result).toMatchObject({ textContent: 'needle', extractionMethod: 'raw' });
        expect(scope().budget.used.pages).toBe(1);
        expect(stop).not.toHaveBeenCalled();
      }),
    undefined,
    { pages: 1 }
  );
});

test.each(['id', 'url', 'clear', 'dimension', 'replacement'])(
  'removing chunks by %s revokes the index decision',
  async method =>
    withStore(async () => {
      const url = 'https://example.test/one';
      const write = (target: string, id: string) =>
        replaceChunksForUrl(target, [{ id, text: 'indexed', tokens: 1, embedding: [1, 0] }], {
          embeddingConfig: { modelName: 'model', dimension: 2 },
          document: { content_hash: 'unchanged' },
        });
      await write(url, 'one');
      await write(url + '2', 'two');
      admitRecord('http:' + url, 'unchanged');
      const provider = embedder('https://example.test');
      const send = jest.spyOn(provider, 'embed').mockResolvedValue([[1, 0]]);
      const search = () => new EmbeddingIntegrationService(provider).searchSimilar(url, 'query', 1);
      expect(await search()).toMatchObject([{ id: 'one' }]);
      expect(send).toHaveBeenCalledTimes(1);
      send.mockClear();
      if (method === 'id') await deleteChunkById('one');
      if (method === 'url') await deleteChunksByUrl(url);
      if (method === 'clear') await clearEmbeddingConfig();
      if (method === 'dimension') await ensureEmbeddingConfig('model', 3);
      if (method === 'replacement') {
        await replaceChunksForUrl(
          url + '3',
          [{ id: 'three', text: 'new', tokens: 1, embedding: [1, 0, 0] }],
          {
            embeddingConfig: { modelName: 'model', dimension: 3 },
          }
        );
        expect(hasDecision('index:' + url + '3')).toBe(true);
      }
      expect(hasDecision('index:' + url)).toBe(false);
      expect(hasDecision('index:' + url + '2')).toBe(method === 'id' || method === 'url');
      if (method !== 'dimension' && method !== 'replacement')
        expect((await documents.getDocument(url))?.content_hash).toBe('unchanged');
      expect(await search()).toEqual([]);
      expect(send).not.toHaveBeenCalled();
    })
);

test('model mismatch discloses neither stored nor configured names', async () =>
  withStore(async () => {
    await ensureEmbeddingConfig('storedMarker', 2);
    await expect(ensureEmbeddingConfig('configuredMarker', 2)).rejects.toThrow(
      /^MCP error -32603: Database error: model mismatch$/
    );
  }));

test.each(['brave', 'embedding'] as const)(
  'malformed %s JSON has a fixed HTTP diagnostic',
  async op => {
    const endpoint = await fixture((_req, res) => res.end('secretMarker invalid JSON'));
    configure(
      op === 'brave'
        ? {
            SEARCH_PROVIDER: 'brave',
            ALLOW_SEARCH_DISCLOSURE: 'true',
            SEARCH_PROVIDER_URL: endpoint,
          }
        : { ...trusted, EMBEDDING_SERVER_URL: endpoint }
    );
    await authorizeEndpoints();
    const read = async () => {
      const response =
        op === 'brave'
          ? await serviceRequest(providers.brave + '?q=x&count=1', { method: 'GET' }, op)
          : await serviceRequest(
              endpoint + '/v1/embeddings',
              {
                method: 'POST',
                body: JSON.stringify({ input: ['x'], model: original.EMBEDDING_MODEL_NAME }),
              },
              op
            );
      return response.body.json();
    };
    await expect(withCall(read)).rejects.toThrow(/^HTTP 200$/);
  }
);

test('cleanup barrier reports a stalled release within a fixed grace period', async () => {
  let finish!: () => void;
  const release = new Promise<void>(resolve => {
    finish = resolve;
  });
  const call = withCall(async () => {
    onCancel(() => release);
  });
  try {
    await expect(Promise.race([call, wait(800)])).rejects.toThrow('cleanup_failed');
  } finally {
    finish();
    await call.catch(() => {});
  }
});

test.each(['pending', 'rejected'])(
  'a %s browser close reports failed termination on cancellation',
  async kind => {
    const b = fakeBrowser(
      jest
        .fn()
        .mockResolvedValue(
          'Seccomp-BPF sandbox Yes\nPID namespaces Yes\nYou are adequately sandboxed.'
        )
    );
    jest.mocked(chromium.launch).mockResolvedValue(b);
    await probeBrowser();
    const close = jest.spyOn(b, 'close').mockImplementation(async () => {
      if (kind === 'rejected') throw new Error('secretMarker');
      await new Promise(() => {});
    });
    const call = withCall(
      () => withPage(() => withBrowser(() => new Promise(() => {}))),
      undefined,
      { pageMs: 30 }
    );
    await expect(Promise.race([call, wait(800)])).rejects.toThrow('cleanup_failed');
    expect(close).toHaveBeenCalledTimes(1);
    expect(capabilityState().capabilities.browserExtraction).toBe(false);
  }
);

test('a rejected browser close cannot return a successful result', async () => {
  const b = fakeBrowser(
    jest
      .fn()
      .mockResolvedValue(
        'Seccomp-BPF sandbox Yes\nPID namespaces Yes\nYou are adequately sandboxed.'
      )
  );
  jest.mocked(chromium.launch).mockResolvedValue(b);
  await probeBrowser();
  jest.spyOn(b, 'close').mockRejectedValue(new Error('secretMarker'));
  await expect(withPage(() => withBrowser(async () => 42))).rejects.toThrow('cleanup_failed');
});

test('probe cannot publish browser capability when close rejects', async () => {
  const b = fakeBrowser(
    jest
      .fn()
      .mockResolvedValue(
        'Seccomp-BPF sandbox Yes\nPID namespaces Yes\nYou are adequately sandboxed.'
      )
  );
  jest.mocked(chromium.launch).mockResolvedValue(b);
  jest.spyOn(b, 'close').mockRejectedValue(new Error('secretMarker'));
  await probeBrowser();
  expect(capabilityState().capabilities.browserExtraction).toBe(false);
});

test('rejected sibling waits for a newly starting database worker to exit', async () =>
  withStore(async settings => {
    configure({
      ...settings,
      VECTOR_DB_MODE: 'thread',
      VECTOR_DB_WORKER_PATH: join(process.cwd(), 'src/core/vector/store/worker/db-worker.js'),
    });
    const pool = new WorkerDuckDbPool(1000);
    const listeners = jest.spyOn(Worker.prototype, 'on');
    const read = jest.fn(async () => 1);
    try {
      await expect(
        withCall(() =>
          Promise.all([pool.withConnection(read), Promise.reject(new Error('sibling'))])
        )
      ).rejects.toThrow('sibling');
      const threads = new Set(
        listeners.mock.contexts.filter((_, i) => listeners.mock.calls[i][0] === 'message')
      );
      expect([...threads].map(w => w.threadId)).toEqual([-1]);
      expect(existsSync(getDatabasePath())).toBe(false);
      expect(read).not.toHaveBeenCalled();
    } finally {
      await pool.close();
    }
  }));

test('inline cancellation rolls back before return without waiting for the callback', async () => {
  const events: string[] = [];
  const pool = new DuckDbPool(
    {
      connect: cb =>
        cb(null, {
          run: (sql, done) => {
            events.push(sql);
            done(null);
          },
          all: jest.fn(),
          close: jest.fn(),
        }),
    },
    { max: 2 }
  );
  let resume!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => {
    entered = resolve;
  });
  const block = new Promise<void>(resolve => {
    resume = resolve;
  });
  try {
    await expect(
      withCall(() =>
        Promise.all([
          pool.runInTransaction(async () => {
            entered();
            await block;
          }),
          started.then(() => {
            throw new Error('sibling');
          }),
        ])
      )
    ).rejects.toThrow('sibling');
    expect(events).toEqual(['BEGIN', 'ROLLBACK']);
    expect(
      await Promise.race([pool.runInTransaction(async () => 42), wait(300).then(() => 0)])
    ).toBe(42);
  } finally {
    resume();
    await pool.close();
  }
});

test('timed out worker read holds the lease through retirement', async () => {
  let finish!: () => void;
  const closing = new Promise<void>(resolve => {
    finish = resolve;
  });
  const events: string[] = [];
  const pool = new WorkerDuckDbPool(30, {
    dbAll: async () => new Promise(() => {}),
    closeDb: async () => {
      events.push('retiring');
      await closing;
      events.push('retired');
    },
  });
  const first = expect(pool.withConnection(conn => promisifyAll(conn, 'SELECT 1'))).rejects.toThrow(
    'Worker operation timeout'
  );
  const next = pool.withConnection(async () => {
    events.push('leased');
  });
  try {
    await wait(80);
    expect(events).toEqual(['retiring']);
    finish();
    await Promise.all([first, next]);
    expect(events).toEqual(['retiring', 'retired', 'leased']);
  } finally {
    finish();
    await pool.close();
  }
});

test('storage guidance identifies colliding model filenames', async () => {
  configure({ EMBEDDING_MODEL_NAME: 'Acme/V1' });
  const first = getDatabasePath();
  configure({ EMBEDDING_MODEL_NAME: 'acme-v1' });
  expect(getDatabasePath()).toBe(first);
  const readme = await (await import('node:fs/promises')).readFile('README.md', 'utf8');
  expect(readme).toContain('both select `mcp-acme-v1.duckdb`');
  expect(readme).not.toMatch(
    /isolated per embedding model|automatically gets its own database|without data loss or conflicts|No cross-contamination/
  );
});

test('restart guidance lists the default for both worker modes', async () => {
  const readme = await (await import('node:fs/promises')).readFile('README.md', 'utf8');
  expect(readme).toMatch(/\|\s*`VECTOR_DB_RESTART_ON_CRASH`\s*\|[^|]*\|\s*`true`/);
});

test("retry preserves the sibling's first submission", async () =>
  withStore(async settings => {
    const received: string[][] = [];
    const endpoint = await fixture(async (req, res) => {
      let payload = '';
      for await (const chunk of req) payload += chunk;
      const input = JSON.parse(payload).input;
      received.push(input);
      if (received.length === 2) return res.writeHead(503).end('{}');
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
    });
    const url = await fixture(
      (_req, res) => res.end('<article>' + 'visible needle '.repeat(20) + '</article>'),
      true
    );
    configure({ ...settings, EMBEDDING_SERVER_URL: endpoint, MAX_QUERIES: '2', CONCURRENCY: '1' });
    await authorizeEndpoints();
    const result = body(await handleReadFromPage({ url, query: ['first', 'needle'] }, logger));
    expect(received).toEqual([[expect.stringContaining('visible needle')], ['first'], ['needle']]);
    expect(result.warnings).toContain('embedding_unavailable');
    expect(result.queries[0]).toMatchObject({
      query: 'first',
      outcome: 'no_match',
      method: 'lexical',
      results: [],
      note: 'no_match',
      warnings: ['embedding_unavailable'],
    });
    expect(result.queries[1]).toMatchObject({
      query: 'needle',
      outcome: 'hybrid_match',
      method: 'hybrid',
      results: [{ text: expect.stringContaining('visible needle'), score: 1 }],
    });
    expect(result.queries[1].warnings).toBeUndefined();
  }));

test('direct embedding spends a query slot before its first POST', async () => {
  let hits = 0;
  const endpoint = await fixture((_req, res) => {
    hits++;
    res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
  });
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint, MAX_QUERIES: '1' });
  await authorizeEndpoints();
  const provider = embedder(endpoint);
  await withCall(async () => {
    await provider.embed(['a'], 1);
    await expect(provider.embed(['b'], 1)).rejects.toThrow('limit_exceeded');
    expect(scope().budget.used).toMatchObject({ queries: 1, embeddingInputs: 1 });
  });
  expect(hits).toBe(1);
});

test('direct embedding checks query UTF-8 bytes before transport', async () => {
  let hits = 0;
  const endpoint = await fixture((_req, res) => {
    hits++;
    res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
  });
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint, MAX_QUERY_BYTES: '2' });
  await authorizeEndpoints();
  const provider = embedder(endpoint);
  await provider.embed(['π'], 1);
  await expect(provider.embed(['πa'], 1)).rejects.toThrow('limit_exceeded');
  expect(hits).toBe(1);
});

test('completed batch consumes the entire query prefix before the chunk batch', async () => {
  const inputs: string[][] = [];
  const endpoint = await fixture(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    inputs.push(JSON.parse(payload).input);
    res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
  });
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint });
  await authorizeEndpoints();
  const provider = new HttpEmbeddingProvider({
    type: 'http',
    serverUrl: endpoint,
    apiKey: original.EMBEDDING_SERVER_API_KEY,
    modelName: original.EMBEDDING_MODEL_NAME,
    batchSize: 1,
  });
  await withCall(async () => {
    await provider.embed(['query', 'chunk'], 1);
    expect(inputs).toEqual([['query'], ['chunk']]);
    expect(scope().budget.used).toMatchObject({ queries: 1, embeddingInputs: 2 });
  });
});

test('direct embedding rejects a query prefix longer than the input', async () => {
  await expect(embedder('http://127.0.0.1').embed([], 1)).rejects.toThrow('limit_exceeded');
});

test('independent navigation owns its first request and both redirect debits', async () => {
  const hits: string[] = [];
  const base = await fixture((req, res) => {
    hits.push(req.url!);
    if (req.url === '/child') return res.writeHead(302, { location: '/hop' }).end();
    if (req.url === '/hop') return res.writeHead(302, { location: '/hop2' }).end();
    res.end('ok');
  }, true);
  await withCall(
    () =>
      withPage(async () => {
        const browser = await navigationContext();
        await browser.navigate(base + '/main');
        await expect(browser.request(base + '/child')).rejects.toThrow('limit_exceeded');
        expect(scope().page?.requests).toBe(1);
        expect(scope().budget.used).toMatchObject({ pages: 2, browserRequests: 3 });
      }),
    undefined,
    { browserRequests: 2 }
  );
  expect(hits).toEqual(['/main', '/child', '/hop']);
});

test.each(['replay', 'subframe', 'different URL'])(
  'in-flight goto charges a separate page for %s',
  async kind => {
    const hits: string[] = [];
    const base = await fixture((req, res) => {
      hits.push(req.url!);
      res.end('ok');
    }, true);
    await withPage(async () => {
      const browser = await navigationContext();
      browser.goto.mockImplementationOnce(async target => {
        if (kind === 'replay') {
          // Dispatch both callbacks before either lane can run.
          await Promise.all([browser.request(target), browser.request(target)]);
        } else {
          await browser.request(
            kind === 'different URL' ? base + '/other' : target,
            kind === 'subframe'
          );
        }
        expect(scope().budget.used.pages).toBe(2);
      });
      await browser.navigate(base + '/main');
    });
    expect(hits).toEqual(
      kind === 'replay' ? ['/main', '/main'] : [kind === 'subframe' ? '/main' : '/other']
    );
  }
);

test('worker initialization timeout awaits exit before rejecting the lease', async () =>
  withStore(async settings => {
    configure({
      ...settings,
      VECTOR_DB_MODE: 'thread',
      WORKER_INIT_TIMEOUT_MS: '1',
      VECTOR_DB_WORKER_PATH: join(process.cwd(), 'src/core/vector/store/worker/db-worker.js'),
    });
    const pool = new WorkerDuckDbPool(1000);
    const listeners = jest.spyOn(Worker.prototype, 'on');
    const read = jest.fn(async () => 1);
    try {
      await expect(pool.withConnection(read)).rejects.toThrow('initialization timed out after 1ms');
      const threads = new Set(
        listeners.mock.contexts.filter((_, i) => listeners.mock.calls[i][0] === 'message')
      );
      expect([...threads].map(w => w.threadId)).toEqual([-1]);
      expect(existsSync(getDatabasePath())).toBe(false);
      expect(read).not.toHaveBeenCalled();
    } finally {
      await pool.close();
    }
  }));

test('inline sibling rejection cancels before native file creation', async () =>
  withStore(async () => {
    const create = jest.spyOn(DuckDBInstance, 'create');
    await expect(
      withCall(() => Promise.all([getPool(), Promise.reject(new Error('sibling'))]))
    ).rejects.toThrow('sibling');
    expect(create).not.toHaveBeenCalled();
    await expect(
      (await import('node:fs/promises')).readdir(getEnvironment().DATA_DIR!)
    ).resolves.toEqual([]);
  }));

test('inline cancellation drains and closes an already submitted native open', async () =>
  withStore(async () => {
    const closeSync = jest.fn();
    let fail!: (error: Error) => void;
    const sibling = new Promise<never>((_, reject) => {
      fail = reject;
    });
    jest.spyOn(DuckDBInstance, 'create').mockImplementationOnce(async () => {
      fail(new Error('sibling'));
      await wait(30);
      return { closeSync } as unknown as DuckDBInstance;
    });
    let opening!: ReturnType<typeof getPool>;
    await expect(
      withCall(() => {
        opening = getPool();
        return Promise.all([opening, sibling]);
      })
    ).rejects.toThrow('sibling');
    const closedAtReturn = closeSync.mock.calls.length;
    await opening.catch(() => {});
    expect(closedAtReturn).toBe(1);
  }));

test.each(['ensure', 'clear'])(
  'unknown retention denies config %s before opening a database',
  async action =>
    withStore(async settings => {
      configure({ ...settings, DOCUMENT_CLASSIFICATION: 'unknown' });
      const create = jest.spyOn(DuckDBInstance, 'create');
      const write =
        action === 'ensure' ? ensureEmbeddingConfig('model', 2) : clearEmbeddingConfig();
      await expect(write).rejects.toThrow('disclosure_denied');
      expect(create).not.toHaveBeenCalled();
    })
);

test.each(['initial', 'dimension'])(
  'connection config rejects an unknown decision on %s write',
  async action =>
    withStore(async settings => {
      const pool = await getPool();
      if (action === 'dimension') {
        await replaceChunksForUrl(
          'https://example.test/record',
          ['a', 'b'].map(id => ({ id, text: id, tokens: 1, embedding: [1, 0] })),
          {
            embeddingConfig: { modelName: 'model', dimension: 2 },
          }
        );
      }
      const contents = () =>
        pool.withConnection(async conn => ({
          meta: await promisifyAll(conn, 'SELECT * FROM meta ORDER BY key'),
          documents: await promisifyAll(conn, 'SELECT url FROM documents'),
          chunks: await promisifyAll(conn, 'SELECT id FROM chunks ORDER BY id'),
        }));
      const before = await contents();
      expect(before.chunks).toHaveLength(action === 'dimension' ? 2 : 0);
      configure({ ...settings, INPUT_CLASSIFICATION: 'unknown' });
      const error = await pool
        .runInTransaction(conn => ensureEmbeddingConfigOnConnection(conn, 'model', 3))
        .catch(e => e);
      expect(await contents()).toEqual(before);
      expect(error).toMatchObject({ reason: 'disclosure_denied' });
    })
);

test.each(['inline', 'thread', 'process'])(
  'standalone %s format installation survives identical configuration (#63)',
  async mode =>
    withStore(async settings => {
      configure({
        ...settings,
        VECTOR_DB_MODE: mode,
        VECTOR_DB_WORKER_PATH: join(process.cwd(), 'src/core/vector/store/worker/db-worker.js'),
      });
      const url = 'https://example.test/record';
      await ensureEmbeddingConfig('model', 2);
      const pool = await getPool();
      expect(
        await pool.runInTransaction(conn => ensureEmbeddingConfigOnConnection(conn, 'model', 2))
      ).toBe(false);
      await replaceChunksForUrl(url, [
        { id: 'keep', text: 'needle', tokens: 1, embedding: [5, 7] },
      ]);
      const document = await documents.getDocument(url);
      expect(document).toBeTruthy();
      const ranked = await similaritySearch(url, [5, 7], 1);
      // Astra #63 ruling: the table marker certifies storage format only.
      // An unconfigured replacement has no verified model for ranking.
      expect(ranked).toEqual([]);
      await ensureEmbeddingConfig('model', 2);
      expect(await documents.getDocument(url)).toEqual(document);
      expect(await similaritySearch(url, [5, 7], 1)).toEqual(ranked);
    })
);

test('config clear rechecks retention after acquiring its transaction', async () =>
  withStore(async settings => {
    await ensureEmbeddingConfig('model', 2);
    const pool = await getPool();
    const pending = clearEmbeddingConfig();
    configure({ ...settings, INPUT_CLASSIFICATION: 'unknown' });
    await expect(pending).rejects.toThrow('disclosure_denied');
    expect(
      await pool.withConnection(conn => promisifyAll(conn, 'SELECT * FROM meta'))
    ).toHaveLength(2);
  }));

test('chunk upsert revokes every prior ID owner and supplied URL across batches', async () =>
  withStore(async () => {
    const urls = ['one', 'two', 'target', 'untouched'].map(path => 'https://example.test/' + path);
    const row = (id: string) => ({ id, text: id, tokens: 1, embedding: [1, 0] });
    for (const url of urls) {
      await replaceChunksForUrl(url, [row(url)], {
        embeddingConfig: { modelName: 'model', dimension: 2 },
      });
      expect(await similaritySearch(url, [1, 0], 1, 2)).toMatchObject([{ text: url }]);
    }
    const ids = [urls[0], ...Array.from({ length: 99 }, (_, i) => String(i)), urls[1]];
    await upsertChunks(ids.map(id => ({ ...row(id), url: urls[2], text: 'replacement' })));
    const pool = await getPool();
    const rows = await pool.withConnection(conn =>
      promisifyAll(conn, "SELECT id FROM chunks WHERE text = 'replacement'")
    );
    expect(rows).toHaveLength(101);
    expect(await similaritySearch(urls[0], [1, 0], 1, 2)).toEqual([]);
    expect(urls.map(url => hasDecision('index:' + url))).toEqual([false, false, false, true]);
    expect(await similaritySearch(urls[3], [1, 0], 1, 2)).toMatchObject([{ text: urls[3] }]);
  }));

const storedChunk = {
  id: 'one',
  text: 'π'.repeat(12),
  sectionPath: ['a', 'β'],
  tokens: 3,
  overlapTokens: 0,
};

test.each(['chunks', 'text', 'path'])(
  'direct storage rejects excessive %s before embedding',
  async limit =>
    withStore(async () => {
      const provider = embedder('http://127.0.0.1');
      const embed = jest.spyOn(provider, 'embed').mockResolvedValue([
        [1, 0],
        [1, 0],
      ]);
      const service = new EmbeddingIntegrationService(provider);
      const input =
        limit === 'chunks'
          ? [storedChunk, { ...storedChunk, id: 'two' }]
          : [{ ...storedChunk, sectionPath: limit === 'text' ? [] : storedChunk.sectionPath }];
      await expect(
        withCall(
          () => service.storeWithEmbeddings('https://example.test/', input),
          undefined,
          limit === 'chunks' ? { chunks: 1 } : { textBytes: limit === 'text' ? 23 : 29 }
        )
      ).rejects.toThrow('limit_exceeded');
      expect(embed).not.toHaveBeenCalled();
      expect(hasDecision('index:https://example.test/')).toBeFalsy();
    })
);

test('direct storage snapshots the charged text and path and counts HTTP vectors once', async () =>
  withStore(async settings => {
    const chunk = { ...storedChunk, sectionPath: [...storedChunk.sectionPath] };
    const endpoint = await fixture((_req, res) => {
      chunk.text = 'changed'.repeat(100);
      chunk.sectionPath.push('changed');
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
    });
    configure({ ...settings, EMBEDDING_SERVER_URL: endpoint });
    await authorizeEndpoints();
    const service = new EmbeddingIntegrationService(embedder(endpoint));
    const url = 'https://example.test/';
    await withCall(
      async () => {
        await service.storeWithEmbeddings(url, [chunk]);
        expect(scope().budget.used).toMatchObject({ chunks: 1, textBytes: 37, embeddingInputs: 1 });
        expect(await getAllChunksByUrl(url)).toMatchObject([
          { text: storedChunk.text, section_path: 'a > β' },
        ]);
      },
      undefined,
      { chunks: 1, textBytes: 37 }
    );
  }));

test('prepared chunks reach storage once at the exact chunk limit', async () =>
  withStore(async () => {
    const url = 'https://example.test/';
    const provider = embedder('http://127.0.0.1');
    const embed = jest.spyOn(provider, 'embed').mockResolvedValue([[1, 0]]);
    const service = new EmbeddingIntegrationService(provider);
    await withCall(
      async () => {
        const prepared = await preparePage(
          '<article>' + 'evidence '.repeat(24) + '</article>',
          url,
          false,
          512
        );
        expect(scope().budget.used.chunks).toBe(1);
        await service.storeWithEmbeddings(url, prepared.chunks);
        expect(scope().budget.used.textBytes).toBe(prepared.bytes + 7);
        await expect(service.storeWithEmbeddings(url, prepared.chunks)).rejects.toThrow(
          'limit_exceeded'
        );
        expect(embed).toHaveBeenCalledTimes(1);
      },
      undefined,
      { chunks: 1 }
    );
  }));

test.each(['replace', 'upsert'])(
  'raw %s enforces the chunk allowance without an embedding caller',
  async method =>
    withStore(async () => {
      const url = 'https://example.test/';
      await ensureEmbeddingConfig('model', 2);
      const rows = ['one', 'two'].map(id => ({ id, url, text: id, tokens: 1, embedding: [1, 0] }));
      await expect(
        withCall(
          () => (method === 'replace' ? replaceChunksForUrl(url, rows) : upsertChunks(rows)),
          undefined,
          { chunks: 1 }
        )
      ).rejects.toThrow('limit_exceeded');
      expect(
        await (await getPool()).withConnection(conn => promisifyAll(conn, 'SELECT id FROM chunks'))
      ).toEqual([]);
    })
);

test('growth after preparation is debited before embedding', async () =>
  withStore(async () => {
    const url = 'https://example.test/';
    const provider = embedder('http://127.0.0.1');
    const embed = jest.spyOn(provider, 'embed').mockResolvedValue([[1, 0]]);
    await withCall(async () => {
      const prepared = await preparePage(
        '<article>' + 'evidence '.repeat(24) + '</article>',
        url,
        false,
        512
      );
      const budget = scope().budget;
      budget.charge('textBytes', budget.remaining('textBytes') - 7);
      prepared.chunks[0].text += 'π'.repeat(4);
      await expect(
        new EmbeddingIntegrationService(provider).storeWithEmbeddings(url, prepared.chunks)
      ).rejects.toThrow('limit_exceeded');
      expect(embed).not.toHaveBeenCalled();
    });
  }));

test('only the admitted concurrent embedding spends queries and inputs', async () => {
  let hits = 0;
  const endpoint = await fixture((_req, res) => {
    hits++;
    res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
  });
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint, CONCURRENCY: '1' });
  await authorizeEndpoints();
  const provider = embedder(endpoint);
  await withCall(async () => {
    const results = await Promise.allSettled([provider.embed(['a'], 1), provider.embed(['b'], 1)]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(hits).toBe(1);
    expect(scope().budget.used).toMatchObject({ queries: 1, embeddingInputs: 1 });
  });
});

test.each(['inline', 'thread', 'process'])(
  'unscoped %s transaction rolls back metadata across a public reset',
  async mode =>
    withStore(async settings => {
      configure({
        ...settings,
        VECTOR_DB_MODE: mode,
        VECTOR_DB_WORKER_PATH: join(process.cwd(), 'src/core/vector/store/worker/db-worker.js'),
      });
      const pool = await getPool();
      const write = pool.runInTransaction(async conn => {
        await ensureEmbeddingConfigOnConnection(conn, 'model', 2);
        expect(await promisifyAll(conn, 'SELECT * FROM meta')).toHaveLength(2);
        clearEnvironmentCache();
        expect(flows().retain).toBe(true);
      });
      await expect(write).rejects.toMatchObject({ reason: 'disclosure_denied' });
      expect(await pool.withConnection(conn => promisifyAll(conn, 'SELECT * FROM meta'))).toEqual(
        []
      );
    })
);

test('startup retirement timeout waits for physical worker exit', async () =>
  withStore(async settings => {
    configure({
      ...settings,
      VECTOR_DB_MODE: 'thread',
      WORKER_INIT_TIMEOUT_MS: '1',
      VECTOR_DB_WORKER_PATH: join(process.cwd(), 'test/fixtures/delayedOpeningWorker.mjs'),
    });
    const pool = new WorkerDuckDbPool(1000);
    const listeners = jest.spyOn(Worker.prototype, 'on');
    const terminate = jest.spyOn(Worker.prototype, 'terminate');
    try {
      const error = await pool.withConnection(async () => 1).catch(e => e);
      const atReturn = listeners.mock.contexts
        .filter((_, i) => listeners.mock.calls[i][0] === 'message')
        .map(w => w.threadId);
      expect(atReturn.length).toBeGreaterThan(0);
      expect(new Set(atReturn)).toEqual(new Set([-1]));
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(error.message).toMatch(/retirement timed out/);
    } finally {
      await pool.close().catch(() => {});
    }
  }));

test('late native startup closes the real handle before nested cleanup failure returns', async () =>
  withStore(async () => {
    const create = DuckDBInstance.create.bind(DuckDBInstance);
    let fail!: (error: Error) => void;
    const sibling = new Promise<never>((_, reject) => {
      fail = reject;
    });
    const closed = jest.fn();
    jest.spyOn(DuckDBInstance, 'create').mockImplementationOnce(async (...args) => {
      const instance = await create(...args);
      const close = instance.closeSync.bind(instance);
      jest.spyOn(instance, 'closeSync').mockImplementation(() => {
        close();
        closed();
      });
      fail(new Error('sibling'));
      await wait(850);
      return instance;
    });
    let opening!: ReturnType<typeof getPool>;
    const error = await withCall(() =>
      Promise.all([withPage(() => (opening = getPool())), sibling])
    ).catch(e => e);
    const count = closed.mock.calls.length;
    await opening.catch(() => {});
    expect(count).toBe(1);
    expect(error.message).toBe('cleanup_failed');
  }));

describe('§8.7.1 retrieval', () => {
  test.each(['fresh', '304', 'transient'])(
    '%s isolates a zero, wrong dimension and rejected sibling from a successful query',
    async route =>
      withStore(async settings => {
        let cached = false;
        const url = await fixture((req, res) => {
          if (route === '304' && req.headers['if-none-match']) {
            cached = true;
            return res.writeHead(304).end();
          }
          res
            .writeHead(200, { etag: '"v1"' })
            .end('<article>' + 'needle '.repeat(30) + '</article>');
        }, true);
        let bad = [0, 0];
        const endpoint = await fixture(async (req, res) => {
          let data = '';
          for await (const chunk of req) data += chunk;
          const { input } = JSON.parse(data);
          if (!bad.length && input.includes('needle')) return res.writeHead(400).end('{}');
          res.end(
            JSON.stringify({
              data: input.map((text: string, index: number) => ({
                index,
                embedding: text === 'needle' ? bad : text === 'missing' ? [0, 1] : [1, 0],
              })),
            })
          );
        });
        configure({
          ...settings,
          ALLOW_RETENTION: String(route !== 'transient'),
          EMBEDDING_SERVER_URL: endpoint,
          CONCURRENCY: '1',
          SIMILARITY_THRESHOLD: '0.7',
        });
        await authorizeEndpoints();
        const read = async (query: string[]) =>
          body(await handleReadFromPage({ url, query, forceRefresh: route === 'fresh' }, logger));
        const control = await read(['synonym']);
        expect(control.queries[0]).toMatchObject({
          outcome: 'semantic_match',
          method: 'semantic',
          results: [{ score: 1 }],
        });
        for (bad of [[0, 0], [1, 0, 0], []]) {
          const result = await read(['needle', 'synonym']);
          expect(result.queries[1]).toEqual(control.queries[0]);
          expect(result.queries[0]).toMatchObject({
            query: 'needle',
            outcome: 'lexical_match',
            method: 'lexical',
            warnings: ['embedding_unavailable'],
            results: [{ text: expect.stringContaining('needle'), score: 0.5 }],
          });
          expect(result.warnings).toContain('embedding_unavailable');
        }
        expect(cached).toBe(route === '304');
        bad = [0, 0];
        const single = await read(['needle']);
        expect(single.queries[0]).toMatchObject({ method: 'lexical', results: [{ score: 0.5 }] });
        expect(single.warnings).toContain('embedding_unavailable');
        bad = [1, 0];
        expect((await read(['needle'])).queries[0]).toMatchObject({
          outcome: 'hybrid_match',
          method: 'hybrid',
          results: [{ score: 1 }],
        });
        expect((await read(['missing'])).note).toContain('no_relevant_content');
        const partial = await withCall(() => read(['missing', 'needle']), undefined, {
          queries: 1,
        });
        expect(partial.queries[0]).toMatchObject({
          outcome: 'no_match',
          note: 'no_match',
          method: 'hybrid',
        });
        expect(partial.queries[1]).toEqual({
          query: 'needle',
          results: [],
          outcome: 'not_attempted',
          note: 'limit_exceeded',
        });
        expect(partial.note).toBeUndefined();
      })
  );

  test.each([true, false])(
    'warnings survive minimal=%s enrichment and appear in the union',
    async minimal => {
      const page = await fixture(
        (_req, res) => res.end('<article>' + 'needle '.repeat(30) + '</article>'),
        true
      );
      const provider = await fixture((_req, res) =>
        res.end(JSON.stringify({ items: [{ link: page, title: 'title' }] }))
      );
      configure({ ALLOW_SEARCH_DISCLOSURE: 'true', SEARCH_PROVIDER_URL: provider + '/search' });
      await authorizeEndpoints();
      const result = body(await handleWebSearch({ query: 'needle', minimal }, logger));
      expect(result.warnings).toContain('embedding_unavailable');
      const item = result.queries[0].result.items[0];
      expect(item.warnings).toContain('embedding_unavailable');
      expect(item.retrieval).toMatchObject({ outcome: 'lexical_match', method: 'lexical' });
      expect(item.inPageMatchingReferences.relevantChunks[0].text).toContain('needle');
    }
  );
});

test('duplicate query strings retain independent settlements and notes', async () =>
  withStore(async settings => {
    let count = 0;
    const endpoint = await fixture((_req, res) => {
      const embedding = ++count === 3 ? [0, 0] : [1, 0];
      res.end(JSON.stringify({ data: [{ index: 0, embedding }] }));
    });
    const url = await fixture(
      (_req, res) => res.end('<article>' + 'needle '.repeat(30) + '</article>'),
      true
    );
    configure({ ...settings, EMBEDDING_SERVER_URL: endpoint, CONCURRENCY: '1' });
    await authorizeEndpoints();
    const result = body(await handleReadFromPage({ url, query: ['synonym', 'synonym'] }, logger));
    expect(result.queries[0]).toMatchObject({ outcome: 'semantic_match', results: [{ score: 1 }] });
    expect(result.queries[1]).toEqual({
      query: 'synonym',
      outcome: 'no_match',
      method: 'lexical',
      results: [],
      note: 'no_match',
      warnings: ['embedding_unavailable'],
    });
    expect(result.warnings).toContain('embedding_unavailable');
    expect(result.note).not.toContain('no_relevant_content');
  }));

test('synchronous literal hits allocate no timers or cancellation listeners and charge exact costs', async () => {
  const url =
    (await fixture(
      (_req, res) => res.end('<title>π</title><article><h2>Topic</h2>needle visible</article>'),
      true
    )) + '/';
  configure({ ...trusted, ALLOW_RETENTION: 'true' });
  const read = (signal?: AbortSignal, includeMetadata = true) =>
    handleReadFromPage(
      { url, find: { pattern: 'needle' }, includeMetadata },
      logger,
      undefined,
      signal
    );
  const response = body(await read());
  expect(response.matches).toHaveLength(1);
  const page = getPageText(url)!;
  expect(page.responseBytes).toEqual({
    title: textBytes(response.title),
    metadata: textBytes(page.metadata),
  });
  const controller = new AbortController();
  const timers = jest.spyOn(global, 'setTimeout');
  const listeners = jest.spyOn(controller.signal, 'addEventListener');
  const result = await read(controller.signal);
  expect(timers).not.toHaveBeenCalled();
  expect(listeners).not.toHaveBeenCalled();
  timers.mockRestore();
  expect(body(result)).toEqual(response);
  const pending = read(controller.signal);
  controller.abort();
  expect(body(await pending).error.code).toBe('timeout');
  expect(body(await read(controller.signal)).error.code).toBe('timeout');
  for (const include of [true, false])
    await withCall(
      async () => {
        const hit = body(await read(undefined, include));
        expect(hit.matches).toEqual(response.matches);
        expect(scope().budget.used).toMatchObject({
          pages: 1,
          textBytes: page.bytes + textBytes(hit.payload),
        });
        expect(body(await read()).error.code).toBe('limit_exceeded');
      },
      undefined,
      { pages: 1 }
    );
  configure({ ...trusted, ALLOW_RETENTION: 'false' });
  expect(getPageText(url)).toBeUndefined();
});

test.each(['page', 'call'])(
  'synchronous lookup enforces the earlier %s deadline',
  async deadline => {
    holdDeadlines();
    const run = () =>
      withPage(async () => 'miss', {
        started: performance.now() - (deadline === 'call' ? 44990 : 0),
        cached: () => {
          jest.advanceTimersByTime(deadline === 'page' ? 20001 : 30);
          return 'hit';
        },
      });
    await expect(run()).rejects.toThrow(TimeoutError);
  }
);

test('immutable capability records are reused only while pins, browser and deployment agree', async () => {
  const endpoint = await fixture((_req, res) => res.end('{}'));
  configure({ ...trusted, EMBEDDING_SERVER_URL: endpoint });
  const initial = capabilityState();
  expect(capabilityState()).toBe(initial);
  expect(Object.isFrozen(initial.capabilities)).toBe(true);
  expect(Object.isFrozen(initial.reasons)).toBe(true);
  await authorizeEndpoints();
  const pinned = capabilityState();
  expect(pinned).not.toBe(initial);
  expect(pinned.capabilities.semanticSearch).toBe(true);
  await probeBrowser();
  expect(capabilityState()).not.toBe(pinned);
  clearEnvironmentCache();
  expect(capabilityState()).not.toBe(initial);
  expect(capabilityState().capabilities.semanticSearch).toBe(false);
});

test.each(['indexed', 'transient'])(
  'a stalled first %s query leaves time to rank a later sibling with one slot',
  async route =>
    withStore(async settings => {
      const expireEmbedding = holdEmbeddingDeadlines();
      const received: string[] = [];
      const endpoint = await fixture(async (req, res) => {
        let payload = '';
        for await (const chunk of req) payload += chunk;
        const [input] = JSON.parse(payload).input;
        received.push(input);
        if (input === 'needle') {
          res.writeHead(200).write('[');
          expireEmbedding(input);
          return;
        }
        res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
      });
      const url = await fixture(
        (_req, res) => res.end('<article>' + 'needle '.repeat(30) + '</article>'),
        true
      );
      configure({
        ...settings,
        ALLOW_RETENTION: String(route === 'indexed'),
        CONCURRENCY: '1',
        REQUEST_TIMEOUT_MS: '2400',
        EMBEDDING_SERVER_URL: endpoint,
      });
      await authorizeEndpoints();
      const result = body(await handleReadFromPage({ url, query: ['needle', 'synonym'] }, logger));
      expect(received).toEqual([expect.stringContaining('needle '), 'needle', 'synonym']);
      expect(result.queries[0]).toMatchObject({
        method: 'lexical',
        warnings: ['embedding_unavailable'],
        results: [{ score: 0.5 }],
      });
      expect(result.queries[1]).toMatchObject({ method: 'semantic', results: [{ score: 1 }] });
      expect(result.queries[1].warnings).toBeUndefined();
    })
);
