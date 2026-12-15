import { clearEnvironmentCache } from '../../../src/config/environment';
import { ReadFromPageInput } from '../../../src/mcp/schemas';
import { getPageText } from '../../../src/core/content/pageTextCache';
import { withCall } from '../../../src/core/security/budget';
import { semanticChunker } from '../../../src/core/content/chunker';
import { createEmbeddingProvider } from '../../../src/core/vector/embeddingProvider';
import { admitRecord } from '../../../src/core/security/policy';
import '../../fixtures/publicDeployment';
import { describe, test, expect, afterEach, beforeAll, beforeEach } from '@jest/globals';
import { handleReadFromPage } from '../../../src/handlers/readFromPage';
import { createChildLogger } from '../../../src/utils/logger';
import { fetchUrl } from '../../../src/core/content/httpContentFetcher';
import { SimilaritySearchManager } from '../../../src/core/similarity/similaritySearchManager';
import { EmbeddingServiceError } from '../../../src/core/similarity/types';
import { EmbeddingError, TimeoutError } from '../../../src/mcp/errors';
import { extractWithReadability } from '../../../src/core/content/extractors/readabilityExtractor';
import { getAllChunksByUrl } from '../../../src/core/vector/store/chunks';
import { upsertDocument, type DocumentRow } from '../../../src/core/vector/store/documents';
import type { StoreWithEmbeddingsOptions } from '../../../src/core/vector/embeddingIntegrationService';

const mockDocuments = new Map<string, DocumentRow>();

// Mock all external dependencies for unit testing
jest.mock('../../../src/core/content/httpContentFetcher', () => ({
  fetchUrl: jest.fn().mockResolvedValue({
    statusCode: 200,
    bodyText: '<html><body><h1>Test</h1><p>Content</p></body></html>',
    etag: '"test-etag"',
    lastModified: '2024-01-01',
    notModified: false,
  }),
}));

jest.mock('../../../src/core/content/extractors/readabilityExtractor', () => ({
  extractWithReadability: jest.fn().mockResolvedValue({
    title: 'Test Page',
    textContent: 'Test content for embedding',
    markdownContent: '# Test\n\nContent',
    wordCount: 4,
    excerpt: 'Test content...',
    extractionMethod: 'mocked',
    semanticInfo: { headings: [], codeBlocks: [], lists: [], tables: [], blockquotes: [] },
    sectionPaths: [],
  }),
}));

jest.mock('../../../src/core/content/chunker', () => ({
  semanticChunker: {
    chunk: jest.fn().mockReturnValue([
      {
        id: 'test-chunk-1',
        text: 'Test content for embedding',
        tokens: 4,
        sectionPath: ['Test'],
        overlapTokens: 0,
      },
    ]),
  },
}));

jest.mock('../../../src/core/vector/embeddingProvider', () => ({
  createEmbeddingProvider: jest.fn().mockResolvedValue({
    embed: jest.fn().mockResolvedValue([Array(1024).fill(0.1)]),
    getDimension: jest.fn().mockReturnValue(1024),
    close: jest.fn().mockResolvedValue(undefined),
  }),
}));

jest.mock('../../../src/core/vector/store/documents', () => ({
  getDocument: jest.fn(async (url: string) => mockDocuments.get(url) ?? null),
  upsertDocument: jest.fn(async (doc: DocumentRow) => {
    mockDocuments.set(doc.url, doc);
  }),
}));

jest.mock('../../../src/core/vector/store/chunks', () => ({
  getAllChunksByUrl: jest.fn().mockResolvedValue([
    {
      id: 'chunk-1',
      text: 'First chunk of content',
      section_path: 'Introduction',
      created_at: '2024-01-01T00:00:00Z',
    },
    {
      id: 'chunk-2',
      text: 'Second chunk of content',
      section_path: 'Body',
      created_at: '2024-01-01T00:01:00Z',
    },
  ]),
}));

jest.mock('../../../src/core/vector/embeddingIntegrationService', () => ({
  EmbeddingIntegrationService: jest.fn().mockImplementation(() => ({
    storeWithEmbeddings: jest.fn(
      async (url: string, _chunks: unknown, options?: StoreWithEmbeddingsOptions) => {
        if (options?.document) await upsertDocument({ ...options.document, url });
      }
    ),
    searchSimilar: jest.fn().mockResolvedValue([
      {
        id: 'test-chunk-1',
        text: 'Test content for embedding',
        score: 0.95,
        section_path: 'Test',
      },
    ]),
    close: jest.fn().mockResolvedValue(undefined),
  })),
}));

describe('Read From Page Handler', () => {
  const mockLogger = createChildLogger('test');

  beforeEach(() => mockDocuments.clear());

  beforeAll(() => {
    // Set required environment variables
    process.env.EMBEDDING_SERVER_URL = 'http://localhost:8080';
    process.env.EMBEDDING_SERVER_API_KEY = 'test-key';
    process.env.EMBEDDING_MODEL_NAME = 'test-model';
    process.env.SIMILARITY_THRESHOLD = '0.7';
  });

  test('lexical evidence survives outside the 30 of 186 embedded chunks', async () => {
    const rows = Array.from({ length: 186 }, (_, i) => ({
      id: String(i),
      text: i < 30 ? 'needle' : i === 185 ? 'needle outside' : 'other',
      sectionPath: [],
      tokens: 3,
      overlapTokens: 0,
    }));
    const store = jest.spyOn(SimilaritySearchManager.prototype, 'storeWithEmbeddings');
    const original = process.env;
    try {
      for (const retain of [false, true]) {
        process.env = { ...original, ALLOW_RETENTION: String(retain) };
        clearEnvironmentCache();
        jest.mocked(semanticChunker.chunk).mockReturnValueOnce(rows);
        if (retain) {
          jest
            .mocked(getAllChunksByUrl)
            .mockResolvedValueOnce(rows.map(({ id, text }, i) => ({ id, text, embedded: i < 30 })));
        }
        const embed = jest.fn(async (texts: string[]) =>
          texts.map((_, i) => (i ? [0, 1] : [1, 0]))
        );
        jest.mocked(createEmbeddingProvider).mockResolvedValueOnce({
          embed,
          getDimension: () => 2,
          getModelName: () => 'fixture',
          close: async () => {},
        });
        const output = await withCall(
          () =>
            handleReadFromPage(
              { url: 'https://example.com/hybrid', query: 'needle', maxResults: 50 },
              mockLogger
            ),
          undefined,
          { embeddingInputs: 31 }
        );
        const body = JSON.parse(output.content[0].text);
        expect(body).toEqual(output.structuredContent);
        if (retain) {
          expect(store).toHaveBeenCalledTimes(1);
          expect(store.mock.calls[0][1]).toHaveLength(186);
          expect(store.mock.calls[0][2]).toMatchObject({ maxEmbeddedChunks: 30 });
        } else {
          expect(store).not.toHaveBeenCalled();
          expect(embed.mock.calls[0][0]).toHaveLength(31);
        }
        expect(body.retrieval).toEqual({
          method: 'hybrid',
          semanticCoverage: 'partial',
          lexicalCoverage: 'complete',
          totalChunks: 186,
          embeddedChunks: 30,
        });
        expect(body.delivery.conditions).toEqual(['semantic_coverage_partial']);
        expect(body.payload.queries[0].results).toContainEqual(
          expect.objectContaining({ text: 'needle outside' })
        );
      }
    } finally {
      store.mockRestore();
      process.env = original;
      clearEnvironmentCache();
    }
  });

  test('8 browser rendered document supplies runtime JSON-LD, title and lang', async () => {
    const mocked = extractWithReadability as jest.MockedFunction<typeof extractWithReadability>;
    mocked.mockResolvedValueOnce({
      title: 'Extractor title',
      textContent: 'long rendered content',
      markdownContent: 'long rendered content',
      sectionPaths: [],
      extractionMethod: 'browser',
      browserSettled: true,
      renderedHtml:
        '<html lang="fr"><head><title>Rendered</title><script type="application/ld+json">{"@type":"NewsArticle","mainEntityOfPage":"https://example.com/","headline":"Runtime headline","datePublished":"2026-03-04"}</script></head><body>Rendered</body></html>',
    });
    const response = JSON.parse(
      (await handleReadFromPage({ url: 'https://example.com' }, mockLogger)).content[0].text
    ).payload;
    expect(response.title).toBe('Runtime headline');
    expect(getPageText('https://example.com/')?.metadata).toMatchObject({
      title: 'Runtime headline',
      lang: 'fr',
      publishedAt: '2026-03-04T00:00:00Z',
      truncated: false,
    });
    expect(response).not.toHaveProperty('metadata');
  });

  test('neither metadata setting delivers a page object', async () => {
    const included = JSON.parse(
      (await handleReadFromPage({ url: 'https://example.com' }, mockLogger)).content[0].text
    ).payload;
    expect(ReadFromPageInput.parse({ url: 'https://example.com' }).includeMetadata).toBe(true);
    const metadata = getPageText('https://example.com/')?.metadata;
    expect(metadata).toBeDefined();
    expect(included.title).toBe(metadata?.title);
    expect(included).not.toHaveProperty('metadata');
    const omitted = JSON.parse(
      (await handleReadFromPage({ url: 'https://example.com', includeMetadata: false }, mockLogger))
        .content[0].text
    ).payload;
    expect(omitted).not.toHaveProperty('metadata');
  });

  test('should parse valid readFromPage input and return structured response', async () => {
    const validInput = {
      url: 'https://example.com',
      query: 'search content',
    };

    const result = await handleReadFromPage(validInput, mockLogger);

    // Should return proper MCP response structure
    expect(result).toHaveProperty('content');
    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toHaveProperty('type', 'text');
    expect(result.content[0]).toHaveProperty('text');

    // Parse the JSON content to verify structure
    const parsedResponse = JSON.parse(result.content[0].text).payload;
    expect(parsedResponse).toMatchObject({
      url: validInput.url,
      lastCrawled: expect.any(String),
      queries: expect.arrayContaining([
        expect.objectContaining({
          query: validInput.query,
          results: expect.any(Array),
        }),
      ]),
    });
  });

  test('should reject invalid URL', async () => {
    const invalidInput = {
      url: 'not-a-url',
      query: 'search content',
    };

    const result = await handleReadFromPage(invalidInput, mockLogger);
    expect(JSON.parse(result.content[0].text).error.code).toBe('invalid_url');
  });

  test('should handle missing required fields', async () => {
    const missingUrl = {
      query: 'search content',
    };

    await expect(handleReadFromPage(missingUrl, mockLogger)).rejects.toThrow(); // Should fail validation

    // Query is now optional - missing query should succeed and return all chunks
    const missingQuery = {
      url: 'https://example.com',
    };

    const result = await handleReadFromPage(missingQuery, mockLogger);
    expect(result).toHaveProperty('content');

    // Parse response to verify it returns all chunks mode
    const parsedResponse = JSON.parse(result.content[0].text).payload;
    expect(parsedResponse.queries).toHaveLength(1);
    expect(parsedResponse.queries[0].query).toBe(''); // Empty query string indicates full content retrieval
    expect(parsedResponse.queries[0].results).toHaveLength(2); // Should return all chunks from mock
    // Verify chunks don't have score field (since no similarity search)
    parsedResponse.queries[0].results.forEach((chunk: { score?: number }) => {
      expect(chunk.score).toBeUndefined();
    });
  });

  test('should handle undefined input', async () => {
    await expect(handleReadFromPage(undefined, mockLogger)).rejects.toThrow(); // Should fail validation
  });

  test('should handle empty string query', async () => {
    const emptyStringQuery = {
      url: 'https://example.com',
      query: '',
    };

    const result = await handleReadFromPage(emptyStringQuery, mockLogger);
    const parsedResponse = JSON.parse(result.content[0].text).payload;

    // Empty string should trigger "return all chunks" mode
    expect(parsedResponse.queries).toHaveLength(1);
    expect(parsedResponse.queries[0].query).toBe('');
    expect(parsedResponse.queries[0].results).toHaveLength(2); // All chunks from mock
    // Verify no score field
    parsedResponse.queries[0].results.forEach((chunk: { score?: number }) => {
      expect(chunk.score).toBeUndefined();
    });
  });

  test('should handle whitespace-only query', async () => {
    const whitespaceQuery = {
      url: 'https://example.com',
      query: '   ',
    };

    const result = await handleReadFromPage(whitespaceQuery, mockLogger);
    const parsedResponse = JSON.parse(result.content[0].text).payload;

    // Whitespace-only should trigger "return all chunks" mode
    expect(parsedResponse.queries).toHaveLength(1);
    expect(parsedResponse.queries[0].query).toBe('');
    expect(parsedResponse.queries[0].results).toHaveLength(2); // All chunks from mock
  });

  test('should handle empty array query', async () => {
    const emptyArrayQuery = {
      url: 'https://example.com',
      query: [],
    };

    const result = await handleReadFromPage(emptyArrayQuery, mockLogger);
    const parsedResponse = JSON.parse(result.content[0].text).payload;

    // Empty array should trigger "return all chunks" mode
    expect(parsedResponse.queries).toHaveLength(1);
    expect(parsedResponse.queries[0].query).toBe('');
    expect(parsedResponse.queries[0].results).toHaveLength(2); // All chunks from mock
  });

  test('should handle array with empty strings', async () => {
    const emptyStringsArray = {
      url: 'https://example.com',
      query: ['', '  ', ''],
    };

    const result = await handleReadFromPage(emptyStringsArray, mockLogger);
    const parsedResponse = JSON.parse(result.content[0].text).payload;

    // Array with only empty/whitespace strings should trigger "return all chunks" mode
    expect(parsedResponse.queries).toHaveLength(1);
    expect(parsedResponse.queries[0].query).toBe('');
    expect(parsedResponse.queries[0].results).toHaveLength(2); // All chunks from mock
  });

  test('should handle array with mixed empty and valid queries', async () => {
    const mixedArray = {
      url: 'https://example.com',
      query: ['valid query', '', '  '],
    };

    const result = await handleReadFromPage(mixedArray, mockLogger);
    const parsedResponse = JSON.parse(result.content[0].text).payload;

    // Should only process valid queries, filtering out empty ones
    expect(parsedResponse.queries.length).toBeGreaterThan(0);
    // All returned queries should be non-empty
    parsedResponse.queries.forEach((q: { query: string }) => {
      expect(q.query.trim()).not.toBe('');
    });
  });

  test('should handle multiple valid queries', async () => {
    const multipleQueries = {
      url: 'https://example.com',
      query: ['query one', 'query two', 'query three'],
    };

    const result = await handleReadFromPage(multipleQueries, mockLogger);
    const parsedResponse = JSON.parse(result.content[0].text).payload;

    // Should return results for all queries
    expect(parsedResponse.queries).toHaveLength(3);
    expect(parsedResponse.queries[0].query).toBe('query one');
    expect(parsedResponse.queries[1].query).toBe('query two');
    expect(parsedResponse.queries[2].query).toBe('query three');
  });

  describe('query term fallback', () => {
    const url = 'https://example.com/';
    const degraded = { method: 'lexical', warnings: ['embedding_unavailable'] };
    const matchingChunk = {
      sourceId: 's1',
      id: 'alpha',
      text: 'An Alpha match',
      score: 0.5,
      sectionPath: ['Body', 'Details'],
    };

    beforeEach(() => {
      jest
        .mocked(getAllChunksByUrl)
        .mockClear()
        .mockResolvedValueOnce([
          { id: 'beta', text: 'Beta content' },
          { id: 'gamma', text: 'Gamma content' },
          { id: 'alpha', text: 'An Alpha match', section_path: 'Body|Details' },
        ]);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('ignores a trailing space when matching cached chunks', async () => {
      admitRecord('index:' + url, 'fixture');
      await upsertDocument({
        url,
        content_hash: 'fixture',
        etag: 'e1',
        last_crawled: '2024-01-01T00:00:00Z',
      });
      jest
        .mocked(fetchUrl)
        .mockResolvedValueOnce({ statusCode: 304, bodyText: '', notModified: true });

      jest.spyOn(SimilaritySearchManager, 'create').mockResolvedValueOnce(null);
      const query = 'alpha ';
      const result = await handleReadFromPage({ url, query, maxResults: 3 }, mockLogger);

      expect(JSON.parse(result.content[0].text).payload.queries).toEqual([
        { query, results: [matchingChunk], ...degraded, outcome: 'lexical_match' },
      ]);
    });

    test('keeps the warning and note for a classified embedding failure', async () => {
      jest
        .spyOn(SimilaritySearchManager.prototype, 'searchMultiple')
        .mockRejectedValueOnce(new EmbeddingServiceError('Query embedding unavailable', 503));

      const result = await handleReadFromPage({ url, query: ['alpha', 'beta'] }, mockLogger);

      expect(result).not.toHaveProperty('isError');
      expect(JSON.parse(result.content[0].text).payload).toMatchObject({
        warnings: ['embedding_unavailable'],
        note: 'Embedding service unavailable; returning content without semantic search',
      });
    });

    test.each([
      {
        name: 'returns only the matching chunk from the last fallback',
        query: 'missing alpha',
        results: [matchingChunk],
      },
      {
        name: 'returns no chunks from the last fallback when no term matches',
        query: 'missing ',
        results: [],
      },
    ])('$name', async ({ query, results }) => {
      jest
        .spyOn(SimilaritySearchManager.prototype, 'searchMultiple')
        .mockRejectedValueOnce(new EmbeddingError('Query embedding unavailable'));

      const result = await handleReadFromPage(
        { url, query: [query, 'beta'], maxResults: 3 },
        mockLogger
      );
      const payload = JSON.parse(result.content[0].text).payload;

      expect(result).not.toHaveProperty('isError');
      expect(payload.warnings).toEqual(['embedding_unavailable']);
      expect(result.structuredContent.delivery.conditions ?? []).not.toContain(
        'no_relevant_content'
      );
      expect(payload.queries).toEqual([
        {
          query,
          results,
          ...degraded,
          ...(results.length
            ? { outcome: 'lexical_match' }
            : { outcome: 'not_attempted', note: 'embedding_unavailable' }),
        },
        {
          ...degraded,
          outcome: 'lexical_match',
          query: 'beta',
          results: [{ sourceId: 's1', id: 'beta', text: 'Beta content', score: 0.5 }],
        },
      ]);
      expect(getAllChunksByUrl).toHaveBeenCalledTimes(1);
    });
  });

  test('should handle forceRefresh parameter', async () => {
    const forceRefreshInput = {
      url: 'https://example.com',
      query: 'test',
      forceRefresh: true,
    };

    const result = await handleReadFromPage(forceRefreshInput, mockLogger);
    expect(result).toHaveProperty('content');

    const parsedResponse = JSON.parse(result.content[0].text).payload;
    expect(parsedResponse).toHaveProperty('url', forceRefreshInput.url);
  });

  test('should handle maxResults parameter', async () => {
    const maxResultsInput = {
      url: 'https://example.com',
      query: 'test',
      maxResults: 3,
    };

    const result = await handleReadFromPage(maxResultsInput, mockLogger);
    expect(result).toHaveProperty('content');

    const parsedResponse = JSON.parse(result.content[0].text).payload;
    expect(parsedResponse.queries).toHaveLength(1);
    // Results should respect maxResults (though actual enforcement is in backend)
  });

  test('should handle includeMetadata parameter', async () => {
    const includeMetadataInput = {
      url: 'https://example.com',
      query: 'test',
      includeMetadata: true,
    };

    const result = await handleReadFromPage(includeMetadataInput, mockLogger);
    expect(result).toHaveProperty('content');

    const parsedResponse = JSON.parse(result.content[0].text).payload;
    expect(parsedResponse).toHaveProperty('url');
    expect(parsedResponse).toHaveProperty('lastCrawled');
    expect(parsedResponse).not.toHaveProperty('metadata');
  });
  test('7. Unsupported schemes and invalid URLs never reach the network', async () => {
    const mockedFetch = fetchUrl as jest.MockedFunction<typeof fetchUrl>;
    mockedFetch.mockClear();
    const ftp = await handleReadFromPage({ url: 'ftp://example.com' }, mockLogger);
    const malformed = await handleReadFromPage({ url: 'not a url' }, mockLogger);
    expect(JSON.parse(ftp.content[0].text).error.code).toBe('unsupported_scheme');
    expect(JSON.parse(malformed.content[0].text).error.code).toBe('invalid_url');
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  test('8. Navigation deadline and ECONNREFUSED map to timeout and network_error', async () => {
    const mockedFetch = fetchUrl as jest.MockedFunction<typeof fetchUrl>;
    mockedFetch.mockRejectedValueOnce(new TimeoutError('Navigation deadline', 100));
    const timeout = await handleReadFromPage({ url: 'https://example.com' }, mockLogger);
    expect(JSON.parse(timeout.content[0].text).error.code).toBe('timeout');
    mockedFetch.mockRejectedValueOnce(
      Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
    );
    const network = await handleReadFromPage({ url: 'https://example.com' }, mockLogger);
    expect(JSON.parse(network.content[0].text).error.code).toBe('network_error');
  });

  test('16. Embedding failure keeps content with embedding_unavailable warning and note', async () => {
    const spy = jest.spyOn(SimilaritySearchManager, 'create').mockResolvedValueOnce(null);
    try {
      const result = await handleReadFromPage({ url: 'https://example.com' }, mockLogger);
      const payload = JSON.parse(result.content[0].text).payload;
      expect(result).not.toHaveProperty('isError');
      expect(payload.warnings).toContain('embedding_unavailable');
      expect(payload.note).toContain('Embedding service unavailable');
      expect(payload.queries[0].results[0].text).toBe('Test content for embedding');
    } finally {
      spy.mockRestore();
    }
  });

  test('Raw fallback keeps its note and metadata.truncated null', async () => {
    jest.mocked(extractWithReadability).mockResolvedValueOnce({
      title: 'Raw title',
      textContent: 'Raw text content',
      markdownContent: 'Raw text content',
      sectionPaths: [],
      extractionMethod: 'raw',
      note: 'Content extraction severely degraded - raw text only, no HTML structure preserved',
    });
    jest
      .mocked(semanticChunker.chunk)
      .mockReturnValueOnce([
        { id: 'raw', text: 'Raw text content', sectionPath: [], tokens: 4, overlapTokens: 0 },
      ]);
    jest.mocked(getAllChunksByUrl).mockResolvedValueOnce([{ id: 'raw', text: 'Raw text content' }]);
    const result = await handleReadFromPage({ url: 'https://example.com' }, mockLogger);
    const payload = JSON.parse(result.content[0].text).payload;
    expect(result).not.toHaveProperty('isError');
    expect(payload.warnings).toContain('raw_fallback');
    expect(payload.note).toBe(
      'Content extraction severely degraded - raw text only, no HTML structure preserved'
    );
    expect(getPageText('https://example.com/')?.metadata.truncated).toBeNull();
    expect(payload.queries[0].results).toMatchObject([
      { sourceId: 's1', text: 'Raw text content' },
    ]);
    expect(payload).not.toHaveProperty('metadata');
  });

  test('Configuration failure returns internal_error as a tool result', async () => {
    const spy = jest
      .spyOn(require('../../../src/config/environment'), 'getEnvironment')
      .mockImplementationOnce(() => {
        throw new Error('Invalid configuration');
      });
    try {
      const result = await handleReadFromPage({ url: 'https://example.com' }, mockLogger);
      expect(JSON.parse(result.content[0].text).error.code).toBe('internal_error');
      expect(result).toHaveProperty('isError', true);
    } finally {
      spy.mockRestore();
    }
  });
});
