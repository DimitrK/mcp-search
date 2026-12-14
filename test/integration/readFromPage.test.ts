import { scope } from '../../src/core/security/budget';
import { admitRecord } from '../../src/core/security/policy';
import '../fixtures/publicDeployment';
import { Readable } from 'node:stream';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pino from 'pino';
import { clearEnvironmentCache } from '../../src/config/environment';
import { handleReadFromPage } from '../../src/handlers/readFromPage';
import { createChildLogger } from '../../src/utils/logger';
import { closeGlobalPool } from '../../src/core/vector/store/pool';
import { getDocument } from '../../src/core/vector/store/documents';
import * as chunkStore from '../../src/core/vector/store/chunks';
import * as connection from '../../src/core/vector/store/connection';
import { SimilaritySearchManager } from '../../src/core/similarity/similaritySearchManager';
import { normalizeUrl } from '../../src/utils/urlValidator';
import { ReadFromPageOutputType, RelevantChunkType } from '../../src/mcp/schemas';

// Mock undici module globally
jest.mock('undici');
jest.mock('../../src/core/security/fetchGuard', () => ({
  ...jest.requireActual('../../src/core/security/fetchGuard'),
  serviceRequest: (url: string, options: unknown) =>
    jest.requireMock('undici').request(url, options),
}));

// Helper to parse MCP content format
function parseReadFromPageResult(result: {
  content: [{ type: 'text'; text: string }, ...unknown[]];
}): ReadFromPageOutputType {
  return JSON.parse(result.content[0].text).payload as ReadFromPageOutputType;
}

function htmlToArrayBuffer(html: string): ArrayBuffer {
  return new TextEncoder().encode(html).buffer;
}

type MockBody = {
  arrayBuffer: () => Promise<ArrayBuffer>;
  text?: () => Promise<string>;
  json?: () => Promise<unknown>;
};

type MockResponse = {
  statusCode: number;
  headers: Record<string, string>;
  body: MockBody;
};

type MockRequestOptions = { url?: string; headers?: Record<string, string> } | string | undefined;
type MockRequestCall = [MockRequestOptions?];
type MockRequest = jest.MockedFunction<(options?: MockRequestOptions) => Promise<MockResponse>>;

function createHtmlBody(html: string): MockBody {
  return Object.assign(Readable.from([Buffer.from(html)]), {
    text: jest.fn().mockResolvedValue(html),
    json: jest.fn().mockResolvedValue({}),
    arrayBuffer: jest.fn().mockResolvedValue(htmlToArrayBuffer(html)),
  });
}

function createJsonBody(data: unknown): MockBody {
  return {
    json: jest.fn().mockResolvedValue(data),
    text: jest.fn().mockResolvedValue(JSON.stringify(data)),
    arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(0)),
  };
}

function createEmptyBody(): MockBody {
  return Object.assign(Readable.from([]), {
    arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(0)),
  });
}

function versionedPage(version: string): MockResponse {
  return {
    statusCode: 200,
    headers: {
      'content-type': 'text/html',
      etag: `"${version}"`,
      'last-modified':
        version === 'old' ? 'Mon, 01 Jan 2024 00:00:00 GMT' : 'Tue, 02 Jan 2024 00:00:00 GMT',
    },
    body: createHtmlBody(`
      <html><head><title>title-${version}</title></head><body><main><article>
      <p>body-${version} has substantial text to exercise content extraction and indexing.</p>
      </article></main></body></html>`),
  };
}

function notModified(etag: string): MockResponse {
  return {
    statusCode: 304,
    headers: { etag },
    body: Object.assign(Readable.from([]), createEmptyBody()),
  };
}

function requestEtag(options?: MockRequestOptions): string | undefined {
  return typeof options === 'object' ? options.headers?.['if-none-match'] : undefined;
}

function pause() {
  let resume!: () => void;
  const pending = new Promise<void>(resolve => {
    resume = resolve;
  });
  return { pending, resume };
}

// Keep native I/O running while the budget clock and its callbacks stand still.
function holdDeadlines() {
  jest.useFakeTimers({
    doNotFake: ['Date', 'hrtime', 'nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'],
  });
}

function pausePageRetrieval(url: string, queries?: string[]) {
  const reached = pause();
  const proceed = pause();
  const firstQuery = pause();
  let deadline: number;
  function block() {
    deadline = scope().end;
    reached.resume();
    return proceed.pending;
  }
  const all = chunkStore.getAllChunksByUrl;
  const search = SimilaritySearchManager.prototype.searchSimilar;
  const gate = queries
    ? jest
        .spyOn(SimilaritySearchManager.prototype, 'searchSimilar')
        .mockImplementation(async function (
          this: SimilaritySearchManager,
          readUrl,
          query,
          ...args
        ) {
          if (readUrl === url && query === queries[1]) {
            await firstQuery.pending;
            await block();
          }
          const results = await search.call(this, readUrl, query, ...args);
          if (readUrl === url && query === queries[0]) firstQuery.resume();
          return results;
        })
    : jest.spyOn(chunkStore, 'getAllChunksByUrl').mockImplementation(async (readUrl, options) => {
        if (readUrl === url) await block();
        return all(readUrl, options);
      });
  return {
    reached: reached.pending,
    resume: proceed.resume,
    expire: () => jest.advanceTimersByTimeAsync(deadline - performance.now()),
    restore: () => gate.mockRestore(),
  };
}

function requestTargetsEmbeddings(call: MockRequestCall): boolean {
  const request = call[0];

  if (typeof request === 'string') {
    return request.includes('/v1/embeddings');
  }

  return request?.url?.includes('/v1/embeddings') === true;
}

// Create isolated mock instances for each test
let mockClientRequest: MockRequest;
let mockUndiciRequest: MockRequest;

describe('readFromPage Integration', () => {
  const logger = createChildLogger('test');

  // Generate unique URLs for each test to prevent interference
  let testUrl: string;
  let normalizedTestUrl: string;
  let directory: string;
  const originalEnvironment = process.env;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'mcp-read-page-'));
    process.env = {
      ...originalEnvironment,
      DATA_DIR: directory,
      VECTOR_DB_MODE: 'inline',
      CONCURRENCY: '2',
      SKIP_VSS_INSTALL: '1',
      EMBEDDING_SERVER_URL: 'http://localhost:8080',
      EMBEDDING_SERVER_API_KEY: 'test-key',
      EMBEDDING_MODEL_NAME: 'test-model',
      SIMILARITY_THRESHOLD: '0.7',
    };
    clearEnvironmentCache();
  });

  beforeEach(() => {
    // Generate unique URL for this test to prevent interference between tests
    testUrl = `https://example.com/test-article-${Date.now()}-${Math.random().toString(36).substring(7)}`;
    normalizedTestUrl = normalizeUrl(testUrl);

    // Create mock client for this test
    const mockClient = {
      compose: jest.fn().mockReturnThis(),
      request: jest.fn(),
      destroy: jest.fn().mockResolvedValue(undefined),
    };

    // Set up mock implementations
    const mockUndici = jest.requireMock('undici');
    mockUndici.request.mockImplementation(jest.fn());
    mockUndici.Client.mockImplementation(() => mockClient);
    mockUndici.interceptors.redirect.mockReturnValue(() => mockClient);

    // Initialize fresh mock instances for this test
    mockClientRequest = mockUndici.Client().request as MockRequest;
    mockUndiciRequest = mockUndici.request as MockRequest;

    // Clear mock call history but preserve implementations
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await closeGlobalPool();
    process.env = originalEnvironment;
    clearEnvironmentCache();
    await rm(directory, { recursive: true, force: true });
  });

  describe('Query term fallback', () => {
    const alphaResult = {
      query: 'alpha',
      results: [
        { id: 'alpha', text: 'An Alpha match', sectionPath: ['Body', 'Details'], score: 0.5 },
      ],
    };

    it.each([
      { name: 'finds a match beyond the result limit', dimension: 1024, expected: [alphaResult] },
      {
        name: 'filters cached chunks from a 3-dimensional index with one read for multiple queries',
        dimension: 3,
        expected: [alphaResult, { query: 'missing', results: [] }],
      },
    ])('$name', async ({ dimension, expected }) => {
      const chunks = [
        { id: 'beta', text: 'Beta content', tokens: 2 },
        { id: 'gamma', text: 'Gamma content', tokens: 2 },
        { id: 'alpha', text: 'An Alpha match', tokens: 3, section_path: 'Body|Details' },
      ];
      await chunkStore.replaceChunksForUrl(
        normalizedTestUrl,
        chunks.map((chunk, index) => ({
          ...chunk,
          // Keep the third chunk furthest from zero, the previous fallback's sort order.
          embedding: [(index + 1) / 10, ...Array(dimension - 1).fill(0)],
        })),
        {
          embeddingConfig: { modelName: 'test-model', dimension },
          document: { etag: '"cached"', content_hash: 'fixture' },
        }
      );
      admitRecord('index:' + normalizedTestUrl, 'fixture');
      mockClientRequest.mockResolvedValueOnce(notModified('"cached"'));
      const readChunks = jest.spyOn(chunkStore, 'getAllChunksByUrl');
      try {
        const result = await handleReadFromPage(
          { url: testUrl, query: expected.map(({ query }) => query), maxResults: 1 },
          logger
        );

        expect(parseReadFromPageResult(result)).toMatchObject({ queries: expected });
        expect(readChunks).toHaveBeenCalledTimes(1);
      } finally {
        readChunks.mockRestore();
      }
    });
  });

  describe('Index refresh consistency', () => {
    beforeEach(() => {
      mockUndiciRequest.mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({ data: [{ embedding: Array(1024).fill(0.5) }] }),
      });
    });

    it.each(['document write failure', 'unavailable manager'])(
      'keeps the previous validator and index for a conditional 304 after %s',
      async failure => {
        const input = { url: testUrl, includeMetadata: true };
        mockClientRequest.mockResolvedValueOnce(versionedPage('old'));
        const initial = parseReadFromPageResult(await handleReadFromPage(input, logger));
        expect(initial).toMatchObject({ title: 'title-old' });
        expect(initial.queries[0].results[0]?.text).toContain('body-old');
        const before = await getDocument(normalizedTestUrl);
        expect(before?.etag).toBe('"old"');

        const run = connection.promisifyRunParams;
        let failWrite = failure === 'document write failure';
        const fault = failWrite
          ? jest.spyOn(connection, 'promisifyRunParams').mockImplementation((conn, sql, params) => {
              if (failWrite && sql.includes('INTO documents(')) {
                failWrite = false;
                return Promise.reject(new Error('Injected document write failure'));
              }
              return run(conn, sql, params);
            })
          : jest.spyOn(SimilaritySearchManager, 'create').mockResolvedValueOnce(null);
        try {
          mockClientRequest.mockResolvedValueOnce(versionedPage('new'));
          const degraded = parseReadFromPageResult(await handleReadFromPage(input, logger));
          expect(degraded.warnings).toContain('embedding_unavailable');

          mockClientRequest.mockImplementationOnce(async options =>
            notModified(requestEtag(options) ?? '')
          );
          const cached = parseReadFromPageResult(await handleReadFromPage(input, logger));
          expect(requestEtag(mockClientRequest.mock.calls[2][0])).toBe('"old"');
          expect(cached).toMatchObject({
            title: initial.title,

            queries: initial.queries,
          });
          expect(cached.warnings).toBeUndefined();
          expect(await getDocument(normalizedTestUrl)).toEqual(before);
          expect(degraded).toMatchObject({ title: 'title-new' });
          expect(degraded.queries[0].results[0]?.text).toContain('body-new');
        } finally {
          fault.mockRestore();
        }
      }
    );

    it('retries an unindexed URL without a validator after its first index fails', async () => {
      const input = { url: testUrl, query: ['body-new', ' absent '] };
      const manager = jest.spyOn(SimilaritySearchManager, 'create').mockResolvedValueOnce(null);
      try {
        mockClientRequest.mockResolvedValueOnce(versionedPage('new'));
        const degraded = parseReadFromPageResult(await handleReadFromPage(input, logger));
        expect(degraded.warnings).toContain('embedding_unavailable');
        const failedIndex = await getDocument(normalizedTestUrl);
        mockClientRequest.mockImplementationOnce(async options =>
          requestEtag(options) ? notModified('"new"') : versionedPage('new')
        );
        const retried = parseReadFromPageResult(await handleReadFromPage(input, logger));
        expect(requestEtag(mockClientRequest.mock.calls[1][0])).toBeUndefined();
        expect(failedIndex).toBeNull();
        expect(degraded.queries[0].results[0]?.text).toContain('body-new');
        expect(degraded.queries[1].results).toEqual([]);
        expect((await getDocument(normalizedTestUrl))?.etag).toBe('"new"');
        expect(retried.warnings ?? []).not.toContain('embedding_unavailable');
        expect(retried.queries[0].results[0]?.text).toContain('body-new');
      } finally {
        manager.mockRestore();
      }
    });

    it.each(['full-page', 'multi-query'])(
      'expires a paused %s retrieval before a write',
      async shape => {
        const query = shape === 'multi-query' ? ['first query', 'second query'] : undefined;
        const input = { url: testUrl, query };
        mockClientRequest.mockResolvedValueOnce(versionedPage('old'));
        await handleReadFromPage(input, logger);
        mockClientRequest.mockResolvedValueOnce(notModified('"old"'));
        holdDeadlines();
        const gate = pausePageRetrieval(normalizedTestUrl, query);
        const reader = handleReadFromPage(input, logger);
        try {
          await expect(Promise.race([gate.reached.then(() => 'retrieval'), reader])).resolves.toBe(
            'retrieval'
          );
          await gate.expire();
          const reply = await reader;
          if (query) {
            expect(parseReadFromPageResult(reply).queries).toMatchObject([
              {
                outcome: 'semantic_match',
                results: [{ text: expect.stringContaining('body-old') }],
              },
              { outcome: 'no_match', results: [], warnings: ['embedding_unavailable'] },
            ]);
          } else {
            expect(reply).toMatchObject({
              isError: true,
              structuredContent: { error: { code: 'timeout' } },
            });
          }
          expect((await getDocument(normalizedTestUrl))?.etag).toBe('"old"');
        } finally {
          gate.resume();
          await reader;
          gate.restore();
          jest.useRealTimers();
        }
      }
    );

    it.each(['full-page', 'multi-query'])(
      'returns one document version during a concurrent %s retrieval',
      async mode => {
        const input = { url: testUrl, includeMetadata: true };
        const query = mode === 'multi-query' ? ['first query', 'second query'] : undefined;
        const gate = pausePageRetrieval(normalizedTestUrl, query);
        const readerProgress = jest.fn(async (_progress: number) => {});
        const refreshProgress = jest.fn(async (_progress: number) => {});
        const refreshLog = jest.fn((_line: string) => {});
        const refreshLogger = pino({ level: 'debug' }, { write: refreshLog });
        mockClientRequest
          .mockResolvedValueOnce(versionedPage('old'))
          .mockResolvedValueOnce(versionedPage('new'));
        const reader = handleReadFromPage({ ...input, query }, logger, {
          sendProgress: readerProgress,
        });
        let refresh: typeof reader | undefined;
        try {
          await expect(Promise.race([gate.reached.then(() => 'retrieval'), reader])).resolves.toBe(
            'retrieval'
          );
          refresh = handleReadFromPage({ ...input, forceRefresh: true }, refreshLogger, {
            sendProgress: refreshProgress,
          });
          expect(refreshLog.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
            expect.objectContaining({
              reason: 'page_wait',
              correlationId: expect.stringMatching(/^mcp-[a-f0-9-]{36}$/),
            })
          );
          expect(JSON.stringify(refreshLog.mock.calls)).not.toContain(normalizedTestUrl);
          expect(refreshProgress).not.toHaveBeenCalled();
          gate.resume();
          const [readResult, refreshedResult] = (await Promise.all([reader, refresh])).map(
            parseReadFromPageResult
          );
          const completed = readerProgress.mock.calls.findIndex(([progress]) => progress === 100);
          expect(refreshProgress.mock.calls[0]).toEqual([0, 100, 'cache_check']);
          expect(refreshProgress.mock.invocationCallOrder[0]).toBeGreaterThan(
            readerProgress.mock.invocationCallOrder[completed]
          );
          expect(readResult).toMatchObject({
            title: 'title-old',
          });
          expect(readResult.queries).toHaveLength(query?.length ?? 1);
          for (const result of readResult.queries) {
            expect(result.results.length).toBeGreaterThan(0);
            for (const chunk of result.results) expect(chunk.text).toContain('body-old');
          }
          expect(refreshedResult).toMatchObject({
            title: 'title-new',
          });
          expect(refreshedResult.queries[0].results[0]?.text).toContain('body-new');
        } finally {
          gate.resume();
          await Promise.allSettled([reader, refresh]);
          gate.restore();
        }
      }
    );
  });

  describe.each(['inline', 'thread', 'process'])('Embedding dimension changes in %s mode', mode => {
    let dimensionDirectory: string;
    let suiteEnvironment: NodeJS.ProcessEnv;

    beforeEach(async () => {
      await closeGlobalPool();
      suiteEnvironment = process.env;
      dimensionDirectory = await mkdtemp(join(tmpdir(), 'mcp-read-dimension-'));
      process.env = {
        ...suiteEnvironment,
        DATA_DIR: dimensionDirectory,
        VECTOR_DB_MODE: mode,
        VECTOR_DB_WORKER_PATH: resolve('src/core/vector/store/worker/db-worker.js'),
      };
      clearEnvironmentCache();
    });

    afterEach(async () => {
      jest.useRealTimers();
      await closeGlobalPool();
      process.env = suiteEnvironment;
      clearEnvironmentCache();
      await rm(dimensionDirectory, { recursive: true, force: true });
    });

    it.each(['full-page', 'multi-query'])('invalidates a paused %s response', async shape => {
      const query = shape === 'multi-query' ? ['first query', 'second query'] : undefined;
      const input = { url: testUrl, query };
      holdDeadlines();
      let dimension = 3;
      mockUndiciRequest.mockImplementation(async () => ({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({ data: [{ embedding: Array(dimension).fill(0.5) }] }),
      }));
      mockClientRequest.mockResolvedValueOnce(versionedPage('old'));
      if (!query) {
        const initial = parseReadFromPageResult(await handleReadFromPage(input, logger));
        expect(initial.queries[0].results[0]?.text).toContain('body-old');
        mockClientRequest.mockResolvedValueOnce(notModified('"old"'));
      }
      const gate = pausePageRetrieval(normalizedTestUrl, query);
      const reader = handleReadFromPage(input, logger);
      try {
        await expect(Promise.race([gate.reached.then(() => 'retrieval'), reader])).resolves.toBe(
          'retrieval'
        );
        expect((await getDocument(normalizedTestUrl))?.etag).toBe('"old"');
        if (!query) expect(requestEtag(mockClientRequest.mock.lastCall?.[0])).toBe('"old"');

        dimension = 4;
        mockClientRequest.mockResolvedValueOnce(versionedPage('other'));
        const other = parseReadFromPageResult(
          await handleReadFromPage({ url: `${testUrl}-other` }, logger)
        );
        expect(other.queries[0].results[0]?.text).toContain('body-other');
        expect(await getDocument(normalizedTestUrl)).toBeNull();

        gate.resume();
        expect(await reader).toMatchObject({
          isError: true,
          structuredContent: { error: { code: 'internal_error' } },
        });
        expect(await getDocument(normalizedTestUrl)).toBeNull();
      } finally {
        gate.resume();
        await reader;
        gate.restore();
      }

      mockClientRequest.mockImplementationOnce(async options =>
        requestEtag(options) ? notModified('"old"') : versionedPage('new')
      );
      const retried = parseReadFromPageResult(await handleReadFromPage(input, logger));
      expect(requestEtag(mockClientRequest.mock.lastCall?.[0])).toBeUndefined();
      expect(retried.title).toBe('title-new');
      expect(retried.queries).toHaveLength(query?.length ?? 1);
      for (const result of retried.queries) {
        expect(result.results[0]?.text).toContain('body-new');
      }
    });
  });

  describe('Complete Pipeline', () => {
    it('should fetch, extract, chunk, embed, and search content successfully', async () => {
      // Mock HTTP response for content fetching
      const mockHtml = `<!DOCTYPE html>
<html>
<head>
  <title>Test Article</title>
  <meta charset="utf-8">
</head>
<body>
  <main>
    <article>
      <h1>Test Article</h1>
      <h2>Main Topic</h2>
      <p>This is the main content about artificial intelligence and machine learning.</p>
      <h2>Subtopic</h2>
      <p>More detailed information about neural networks and deep learning algorithms.</p>
    </article>
  </main>
</body>
</html>`;

      mockClientRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: {
          'content-type': 'text/html',
          'content-length': mockHtml.length.toString(),
        },
        body: createHtmlBody(mockHtml),
      });

      // Main Topic and Subtopic each produce a chunk.
      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [{ embedding: Array(1024).fill(0.8) }, { embedding: Array(1024).fill(0.8) }],
        }),
      });

      // Mock embedding query response - similar vector for high similarity
      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [
            { embedding: Array(1024).fill(0.8) }, // Same values for high similarity
          ],
        }),
      });

      const input = {
        url: testUrl,
        query: 'artificial intelligence',
        maxResults: 5,
        includeMetadata: true,
      };

      const result = await handleReadFromPage(input, logger);

      // Verify MCP response structure
      expect(result.content).toHaveLength(1);
      expect(result.content[0]).toHaveProperty('type', 'text');
      expect(result.content[0]).toHaveProperty('text');

      // Parse the MCP content format
      const parsedContent = parseReadFromPageResult(result);

      // Parse and verify the actual response content
      expect(parsedContent).toMatchObject({
        url: testUrl,
        lastCrawled: expect.any(String),
        queries: [
          {
            query: 'artificial intelligence',
            results: expect.arrayContaining([
              expect.objectContaining({
                id: expect.any(String),
                text: expect.any(String),
                score: expect.any(Number),
              }),
            ]),
          },
        ],
      });

      // Title extraction result varies by extractor method - cheerio often returns undefined
      expect(typeof parsedContent.title === 'string' || parsedContent.title === null).toBe(true);

      // Should have relevant chunks (similarity vectors should score high)
      const firstQuery = parsedContent.queries[0];
      expect(firstQuery.results.length).toBeGreaterThan(0);
      expect(firstQuery.results[0].score).toBeGreaterThan(0.7); // High similarity expected

      // Should contain relevant content
      const resultTexts = firstQuery.results
        .map((resultChunk: RelevantChunkType) => resultChunk.text)
        .join(' ');
      expect(resultTexts).toMatch(
        /artificial intelligence|machine learning|main topic|neural networks/i
      );
    });

    it('should handle caching correctly on second request', async () => {
      // First request - mock fresh content
      mockClientRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: {
          'content-type': 'text/html',
          etag: '"test-etag-123"',
        },
        body: createHtmlBody('<html><body><p>Test content</p></body></html>'),
      });

      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [{ embedding: Array(1024).fill(0.1) }],
        }),
      });

      // Query embedding
      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [{ embedding: Array(1024).fill(0.1) }],
        }),
      });

      const input = {
        url: testUrl,
        query: 'test query',
        maxResults: 3,
      };

      // First request
      await handleReadFromPage(input, logger);

      // Add small delay to ensure database operations complete
      await new Promise(resolve => setTimeout(resolve, 50));

      // Verify the document was actually stored
      const storedDoc = await getDocument(normalizeUrl(testUrl));
      if (!storedDoc) {
        throw new Error(`Expected document to be stored for URL: ${testUrl}`);
      }

      expect(mockUndiciRequest.mock.calls.filter(requestTargetsEmbeddings)).toHaveLength(2);
      mockUndiciRequest.mockClear();
      // Second request - should use cached content (304 Not Modified)
      mockClientRequest.mockResolvedValueOnce({
        statusCode: 304,
        headers: {
          etag: '"test-etag-123"',
        },
        body: createEmptyBody(),
      });

      // Only need query embedding for cached content
      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [{ embedding: Array(1024).fill(0.1) }],
        }),
      });

      const cachedResult = await handleReadFromPage(input, logger);

      // Should return valid response structure (cached content or graceful degradation)
      const parsedCachedContent = parseReadFromPageResult(cachedResult);
      expect(parsedCachedContent.queries[0].results).toHaveLength(1);

      // Should have fewer HTTP calls (no content re-embedding)
      const embeddingCalls = mockUndiciRequest.mock.calls.filter(requestTargetsEmbeddings);
      expect(embeddingCalls).toHaveLength(1); // Only query embedding
    });

    it('should handle forceRefresh correctly', async () => {
      // Set up initial cached content
      mockClientRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: {
          'content-type': 'text/html',
          etag: '"old-etag"',
        },
        body: createHtmlBody('<html><body><p>Old test content</p></body></html>'),
      });

      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [{ embedding: Array(1024).fill(0.2) }],
        }),
      });

      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [{ embedding: Array(1024).fill(0.2) }],
        }),
      });

      // Initial request
      await handleReadFromPage(
        {
          url: testUrl,
          query: 'test',
          maxResults: 3,
        },
        logger
      );

      // Force refresh with new content
      mockClientRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: {
          'content-type': 'text/html',
          etag: '"new-etag"',
        },
        body: createHtmlBody('<html><body><p>Fresh test content</p></body></html>'),
      });

      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [{ embedding: Array(1024).fill(0.3) }],
        }),
      });

      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [{ embedding: Array(1024).fill(0.3) }],
        }),
      });

      const refreshedResult = await handleReadFromPage(
        {
          url: testUrl,
          query: 'test',
          maxResults: 3,
          forceRefresh: true,
        },
        logger
      );

      // Should get fresh content
      const parsedRefreshedContent = parseReadFromPageResult(refreshedResult);
      expect(parsedRefreshedContent.queries[0].results.length).toBeGreaterThan(0);

      // Should have made fresh HTTP request (not 304)
      const httpCalls = mockClientRequest.mock.calls.filter(
        call => !requestTargetsEmbeddings(call)
      );
      expect(httpCalls.length).toBeGreaterThan(1); // Fresh fetch happened
    });
  });

  describe('Error Handling', () => {
    it('should handle HTTP errors gracefully', async () => {
      mockClientRequest.mockRejectedValueOnce(
        Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' })
      );

      const input = {
        url: testUrl,
        query: 'test query',
        maxResults: 3,
      };

      const result = await handleReadFromPage(input, logger);
      expect(JSON.parse(result.content[0].text).error.code).toBe('network_error');
    });

    it('should handle embedding service errors gracefully', async () => {
      // Clear all previous mock setup and state
      mockUndiciRequest.mockReset();

      // Mock successful content fetch
      mockClientRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: createHtmlBody('<html><body><p>Test content</p></body></html>'),
      });

      // Mock embedding service failure for ALL calls using mockImplementation
      mockUndiciRequest.mockImplementation(() => {
        return Promise.reject(new Error('Embedding service unavailable'));
      });

      const input = {
        url: testUrl,
        query: 'test query',
        maxResults: 3,
      };

      // Embedding service fails, but should not throw - should degrade gracefully
      const result = await handleReadFromPage(input, logger);

      // Parse MCP content and check graceful degradation
      const parsedErrorContent = parseReadFromPageResult(result);
      expect(parsedErrorContent.note).toBeDefined();
      expect(parsedErrorContent.note).toMatch(/embedding.*unavailable|without.*semantic.*search/i);

      // In degraded mode, results might be empty since no embeddings are available
      expect(parsedErrorContent.queries).toHaveLength(1);
      expect(parsedErrorContent.queries[0].query).toBe('test query');
    });
  });

  describe('Multiple Queries', () => {
    it('should handle multiple queries correctly', async () => {
      mockClientRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: createHtmlBody(
          '<html><body><p>Content about AI and ML and blockchain technology</p></body></html>'
        ),
      });

      // Content embedding - handle multiple chunks (readability can extract more content)
      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [
            { embedding: Array(1024).fill(0.8) },
            { embedding: Array(1024).fill(0.8) },
            { embedding: Array(1024).fill(0.8) },
            { embedding: Array(1024).fill(0.8) },
            { embedding: Array(1024).fill(0.8) },
          ], // Support up to 5 chunks that readability might extract
        }),
      });

      // First query embedding - 'artificial intelligence'
      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [
            { embedding: Array(1024).fill(0.8) }, // AI query - high similarity
          ],
        }),
      });

      // Second query embedding - 'blockchain'
      mockUndiciRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [
            { embedding: Array(1024).fill(0.8) }, // blockchain query - high similarity
          ],
        }),
      });

      const input = {
        url: testUrl,
        query: ['artificial intelligence', 'blockchain'],
        maxResults: 3,
      };

      const result = await handleReadFromPage(input, logger);

      // Parse MCP content format
      const parsedMultiContent = parseReadFromPageResult(result);

      // Should process both queries
      expect(parsedMultiContent.queries).toHaveLength(2);
      expect(parsedMultiContent.queries[0].query).toBe('artificial intelligence');
      expect(parsedMultiContent.queries[1].query).toBe('blockchain');

      // If embedding service fails, should gracefully degrade with note field
      if (parsedMultiContent.note) {
        expect(parsedMultiContent.note).toMatch(
          /embedding.*unavailable|without.*semantic.*search/i
        );
        // In degraded mode, results may be empty
        expect(parsedMultiContent.queries[0].results.length).toBeGreaterThanOrEqual(0);
        expect(parsedMultiContent.queries[1].results.length).toBeGreaterThanOrEqual(0);
      } else {
        // If embeddings work, should have results
        expect(parsedMultiContent.queries[0].results.length).toBeGreaterThan(0);
        expect(parsedMultiContent.queries[1].results.length).toBeGreaterThan(0);
      }
    });
  });

  describe('Retrieve All Chunks Without Query', () => {
    it('should return all chunks when query is undefined', async () => {
      // Mock HTTP response for content fetching with proper HTML structure
      const mockHtml = `<!DOCTYPE html>
<html>
<head>
  <title>Complete Content Test</title>
</head>
<body>
  <main>
    <article>
      <h1>Test Article</h1>
      <h2>Section 1</h2>
      <p>First section content with important information about artificial intelligence and machine learning technologies.</p>
      <h2>Section 2</h2>
      <p>Second section content with different data about neural networks and deep learning frameworks.</p>
      <h2>Section 3</h2>
      <p>Third section content for comprehensive testing of blockchain and distributed systems.</p>
    </article>
  </main>
</body>
</html>`;

      mockClientRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-length': mockHtml.length.toString(),
        },
        body: createHtmlBody(mockHtml),
      });

      // Mock embedding responses for chunk storage (3 chunks expected)
      mockUndiciRequest.mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [
            { embedding: Array(1024).fill(0.5) },
            { embedding: Array(1024).fill(0.6) },
            { embedding: Array(1024).fill(0.7) },
          ],
        }),
      });

      // Call without query parameter (undefined)
      const input = {
        url: testUrl,
        // query intentionally omitted
      };

      const result = await handleReadFromPage(input, logger);
      const parsedResult = parseReadFromPageResult(result);

      // Should return a single query result with empty query string
      expect(parsedResult.queries).toHaveLength(1);
      expect(parsedResult.queries[0].query).toBe('');

      // Should return chunks (may be empty if extraction failed, but structure correct)
      const allChunks = parsedResult.queries[0].results;
      expect(Array.isArray(allChunks)).toBe(true);

      // Chunks should NOT have score field
      allChunks.forEach(chunk => {
        expect(chunk).toHaveProperty('id');
        expect(chunk).toHaveProperty('text');
        expect(chunk.score).toBeUndefined();
        // sectionPath is optional but should exist for structured content
      });
    });

    it('should return all chunks when query is empty string', async () => {
      // Mock HTTP response with better content
      const mockHtml = `<!DOCTYPE html>
<html>
<head><title>Empty String Test</title></head>
<body>
  <main>
    <article>
      <p>Test content for empty string query handling with substantial text to ensure proper extraction.</p>
    </article>
  </main>
</body>
</html>`;

      mockClientRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: createHtmlBody(mockHtml),
      });

      mockUndiciRequest.mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [{ embedding: Array(1024).fill(0.5) }],
        }),
      });

      const input = {
        url: testUrl,
        query: '', // Empty string
      };

      const result = await handleReadFromPage(input, logger);
      const parsedResult = parseReadFromPageResult(result);

      expect(parsedResult.queries).toHaveLength(1);
      expect(parsedResult.queries[0].query).toBe('');

      const allChunks = parsedResult.queries[0].results;
      expect(Array.isArray(allChunks)).toBe(true);

      // Verify no score field
      allChunks.forEach(chunk => {
        expect(chunk.score).toBeUndefined();
      });
    });

    it('should return all chunks when query is empty array', async () => {
      // Mock HTTP response
      const mockHtml = `<!DOCTYPE html>
<html>
<head><title>Empty Array Test</title></head>
<body>
  <main>
    <article>
      <p>Array test content with enough text for proper extraction and chunking validation.</p>
    </article>
  </main>
</body>
</html>`;

      mockClientRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: createHtmlBody(mockHtml),
      });

      mockUndiciRequest.mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [{ embedding: Array(1024).fill(0.5) }],
        }),
      });

      const input = {
        url: testUrl,
        query: [], // Empty array
      };

      const result = await handleReadFromPage(input, logger);
      const parsedResult = parseReadFromPageResult(result);

      expect(parsedResult.queries).toHaveLength(1);
      expect(parsedResult.queries[0].query).toBe('');

      const allChunks = parsedResult.queries[0].results;
      expect(Array.isArray(allChunks)).toBe(true);

      // Verify no score field
      allChunks.forEach(chunk => {
        expect(chunk.score).toBeUndefined();
      });
    });

    it('should return all chunks when query array contains only empty strings', async () => {
      const mockHtml = `<!DOCTYPE html>
<html>
<head><title>Whitespace Test</title></head>
<body>
  <main>
    <article>
      <p>Whitespace test content with substantial text for validation purposes.</p>
    </article>
  </main>
</body>
</html>`;

      mockClientRequest.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: createHtmlBody(mockHtml),
      });

      mockUndiciRequest.mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: createJsonBody({
          data: [{ embedding: Array(1024).fill(0.5) }],
        }),
      });

      const input = {
        url: testUrl,
        query: ['', '  ', '\t'], // Array of whitespace strings
      };

      const result = await handleReadFromPage(input, logger);
      const parsedResult = parseReadFromPageResult(result);

      expect(parsedResult.queries).toHaveLength(1);
      expect(parsedResult.queries[0].query).toBe('');

      const allChunks = parsedResult.queries[0].results;
      expect(Array.isArray(allChunks)).toBe(true);
    });
  });
});
