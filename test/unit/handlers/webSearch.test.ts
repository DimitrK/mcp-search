import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { withCall } from '../../../src/core/security/budget';
import { evidence } from '../../../src/mcp/results/publish';
import { handleWebSearch } from '../../../src/handlers/webSearch';
import { loadPage } from '../../../src/handlers/readFromPage';
import { createChildLogger } from '../../../src/utils/logger';
import { createSearchProviderFromEnvironment } from '../../../src/core/search/searchProviderFactory';
import { ControlError, HttpStatusError, toToolError } from '../../../src/core/errors';

import type {
  SearchProvider,
  SearchProviderResponse,
  SearchProviderResult,
} from '../../../src/core/search/searchProvider';

jest.mock('../../../src/core/search/searchProviderFactory');
jest.mock('../../../src/handlers/readFromPage');
jest.mock('../../../src/config/environment', () => ({
  configurationGeneration: () => 0,
  getEnvironment: jest.fn(() => ({
    ...jest
      .requireActual<
        typeof import('../../../src/config/environment')
      >('../../../src/config/environment')
      .getEnvironment(),
    ALLOW_SEARCH_DISCLOSURE: true,
    SEARCH_PROVIDER: 'google',
    SEARCH_ENGINE_API_KEY: 'test-key',
    GOOGLE_SEARCH_ENGINE_ID: 'test-engine',
    EMBEDDING_SERVER_URL: 'http://test-server',
    EMBEDDING_SERVER_API_KEY: 'test-api-key',
    EMBEDDING_MODEL_NAME: 'test-model',
    EMBEDDING_BATCH_SIZE: 8,
    SIMILARITY_THRESHOLD: 0.6,
    CONCURRENCY: 2,
    DATA_DIR: '/tmp/test-data',
  })),
  getDatabasePath: jest.fn(() => '/tmp/test-data/db/mcp.duckdb'),
}));

const MockedCreateSearchProvider = createSearchProviderFromEnvironment as jest.MockedFunction<
  typeof createSearchProviderFromEnvironment
>;
const mockLoadPage = loadPage as jest.MockedFunction<typeof loadPage>;

function page(data: {
  queries: {
    query?: string;
    results: { id: string; text: string; score?: number; sectionPath?: string[] }[];
  }[];
  lastCrawled: string;
  url?: string;
  title?: string;
  metadata?: unknown;
  note?: string;
}) {
  const url = data.url ?? 'https://example.com';
  return {
    input: { url, maxResults: 30, forceRefresh: false, includeMetadata: false },
    hash: 'fixture',
    generation: 0,
    retrieval: {
      method: 'semantic',
      semanticCoverage: 'complete',
      lexicalCoverage: 'not_run',
    } as const,
    payload: {
      ...data,
      url,
      sourceId: 's1',
      title: data.title ?? null,
      queries: data.queries.map(q => ({
        query: q.query ?? '',
        results: q.results.map(c => ({ ...c, sourceId: 's1' })),
      })),
    },
  };
}
function mockProviderResponse(
  query: string,
  result: Record<string, unknown>
): SearchProviderResponse {
  return {
    queries: [
      {
        query,
        result: {
          provider: 'google',
          ...result,
        } as SearchProviderResult,
      },
    ],
  };
}

describe('Web Search Handler', () => {
  const mockLogger = createChildLogger('test');
  let mockSearchProvider: jest.Mocked<SearchProvider>;

  beforeEach(() => {
    jest.clearAllMocks();

    mockSearchProvider = {
      name: 'google',
      displayName: 'Google Custom Search',
      search: jest.fn(),
    };
    MockedCreateSearchProvider.mockReturnValue(mockSearchProvider);

    // Default: loadPage returns empty results (no chunks found)
    mockLoadPage.mockResolvedValue(
      page({
        url: 'https://example.com',
        title: 'Test Page',
        lastCrawled: new Date().toISOString(),
        queries: [
          {
            query: 'test query',
            results: [],
          },
        ],
      })
    );
  });

  test('omitted minimal returns full results just like explicit false', async () => {
    const item = {
      title: 'Article',
      link: 'https://example.com',
      displayLink: 'example.com',
      snippet: 'snippet',
      formattedUrl: 'https://example.com',
    };
    const raw = { providerField: 'raw payload' };
    mockSearchProvider.search.mockResolvedValue(
      mockProviderResponse('test', { raw, items: [{ ...item, raw }] })
    );

    const args = { query: 'test', enableSimilaritySearch: false };
    const omitted = await handleWebSearch(args, mockLogger);
    const full = await handleWebSearch({ ...args, minimal: false }, mockLogger);
    const minimal = await handleWebSearch({ ...args, minimal: true }, mockLogger);

    expect(omitted).toEqual(full);
    const clean = { sourceId: 's1', ...item };
    expect(omitted.structuredContent.payload).toEqual({
      queries: [{ query: 'test', result: { provider: 'google', items: [clean] } }],
    });
    expect(minimal.structuredContent.payload).toEqual({
      queries: [
        {
          query: 'test',
          result: {
            provider: 'google',
            items: [{ sourceId: 's1', title: item.title, link: item.link, snippet: item.snippet }],
          },
        },
      ],
    });
  });

  test('11 provider and page metadata stay internal in all modes', async () => {
    const metadata = {
      title: 'Article',
      siteName: null,
      byline: null,
      publishedAt: null,
      modifiedAt: null,
      lang: 'en',
      canonicalUrl: null,
      wordCount: 2,
      truncated: false,
      sources: {
        title: 'json-ld',
        siteName: null,
        byline: null,
        publishedAt: null,
        modifiedAt: null,
        lang: 'inferred',
        canonicalUrl: null,
      },
    };
    mockSearchProvider.search.mockResolvedValue(
      mockProviderResponse('test', {
        items: [
          {
            title: 'Article',
            link: 'https://example.com',
            displayLink: 'example.com',
            snippet: 'snippet',
            formattedUrl: 'https://example.com',
          },
        ],
      })
    );
    mockLoadPage.mockResolvedValue(
      page({
        url: 'https://example.com',
        title: 'Article',
        metadata,
        lastCrawled: '2026-03-04T00:00:00Z',
        queries: [{ query: 'test', results: [] }],
      })
    );
    const withMetadata = JSON.parse(
      (await handleWebSearch({ query: 'test', minimal: false, includeMetadata: true }, mockLogger))
        .content[0].text
    ).payload;
    expect(withMetadata.queries[0].result.items[0]).not.toHaveProperty('metadata');
    const without = JSON.parse(
      (await handleWebSearch({ query: 'test', minimal: false, includeMetadata: false }, mockLogger))
        .content[0].text
    ).payload;
    expect(without.queries[0].result.items[0]).not.toHaveProperty('metadata');
    const minimal = JSON.parse(
      (await handleWebSearch({ query: 'test', minimal: true, includeMetadata: true }, mockLogger))
        .content[0].text
    ).payload;
    expect(minimal.queries[0].result.items[0]).not.toHaveProperty('metadata');
  });

  test('should call configured search provider and return formatted results for a single query', async () => {
    const mockGoogleResult: SearchProviderResult = {
      provider: 'google',
      kind: 'customsearch#search',
      items: [
        {
          title: 'Test Result',
          link: 'https://example.com',
          displayLink: 'example.com',
          snippet: 'Test snippet',
          formattedUrl: 'https://example.com',
        },
      ],
    };
    const mockSearchResult = mockProviderResponse('test', mockGoogleResult);
    mockSearchProvider.search.mockResolvedValue(mockSearchResult);

    const input = { query: 'test', resultsPerQuery: 7, minimal: false };
    const result = await handleWebSearch(input, mockLogger);

    expect(mockSearchProvider.search).toHaveBeenCalledWith('test', {
      resultsPerQuery: 7,
    });

    const parsedResult = JSON.parse(result.content[0].text).payload;
    expect(parsedResult.queries).toHaveLength(1);
    expect(parsedResult.queries[0].query).toBe('test');
    expect(parsedResult.queries[0].result.items).toHaveLength(1);
  });

  test('should handle an array of queries', async () => {
    const mockSearchResult: SearchProviderResponse = {
      queries: [
        {
          query: 'q1',
          result: {
            provider: 'google',
            items: [
              {
                title: 'R1',
                link: 'https://r1.com',
                displayLink: 'r1.com',
                snippet: 'R1 snippet',
                formattedUrl: 'https://r1.com',
              },
            ],
          },
        },
        {
          query: 'q2',
          result: {
            provider: 'google',
            items: [
              {
                title: 'R2',
                link: 'https://r2.com',
                displayLink: 'r2.com',
                snippet: 'R2 snippet',
                formattedUrl: 'https://r2.com',
              },
            ],
          },
        },
      ],
    };
    mockSearchProvider.search.mockResolvedValue(mockSearchResult);

    const input = { query: ['q1', 'q2'], resultsPerQuery: 10, minimal: true };
    const result = await handleWebSearch(input, mockLogger);

    const parsedResult = JSON.parse(result.content[0].text).payload;
    expect(parsedResult.queries).toHaveLength(2);
    expect(parsedResult.queries[0].query).toBe('q1');
    expect(parsedResult.queries[1].query).toBe('q2');
  });

  test('only allowlisted provider fields survive', async () => {
    mockSearchProvider = {
      name: 'tavily',
      displayName: 'Tavily Search',
      search: jest.fn(),
    };
    MockedCreateSearchProvider.mockReturnValue(mockSearchProvider);

    const mockSearchResult: SearchProviderResponse = {
      queries: [
        {
          query: 'latest ai news',
          result: {
            provider: 'tavily',
            answer: 'Concise answer',
            responseTime: 1.67,
            items: [
              {
                title: 'AI Update',
                link: 'https://example.com/ai',
                displayLink: 'example.com',
                snippet: 'Latest AI update',
                formattedUrl: 'https://example.com/ai',
                score: 0.92,
                favicon: 'https://example.com/favicon.ico',
                raw: { providerSpecific: true },
              },
            ],
            raw: { request_id: 'req-123' },
          },
        },
      ],
    };
    mockSearchProvider.search.mockResolvedValue(mockSearchResult);

    const result = await handleWebSearch(
      { query: 'latest ai news', resultsPerQuery: 5, minimal: true },
      mockLogger
    );

    const parsedResult = JSON.parse(result.content[0].text).payload;
    const providerResult = parsedResult.queries[0].result;

    expect(providerResult.provider).toBe('tavily');
    expect(providerResult.answer).toBeUndefined();
    expect(providerResult.responseTime).toBeUndefined();
    expect(providerResult.items[0].score).toBe(0.92);
    expect(providerResult.items[0].favicon).toBeUndefined();
  });

  test('should perform similarity search when enabled and Google results contain URLs', async () => {
    const mockGoogleResult: SearchProviderResult = {
      provider: 'google',
      items: [
        {
          link: 'https://example.com/page1',
          title: 'Page 1',
          displayLink: 'example.com',
          snippet: 'Snippet 1',
          formattedUrl: 'https://example.com/page1',
        },
      ],
    };
    const mockSearchResult = mockProviderResponse('test query', mockGoogleResult);
    mockSearchProvider.search.mockResolvedValue(mockSearchResult);

    // Mock readFromPage to return chunks
    mockLoadPage.mockResolvedValue(
      page({
        url: 'https://example.com/page1',
        title: 'Page 1',
        lastCrawled: new Date().toISOString(),
        queries: [
          {
            query: 'test query',
            results: [
              {
                id: 'chunk1',
                text: 'Relevant content chunk',
                score: 0.8,
                sectionPath: ['Introduction'],
              },
            ],
          },
        ],
      })
    );

    const input = { query: 'test query', resultsPerQuery: 5, enableSimilaritySearch: true };
    const result = await handleWebSearch(input, mockLogger);

    // Verify readFromPage was called with correct parameters
    expect(mockLoadPage).toHaveBeenCalled();
    const callArgs = mockLoadPage.mock.calls[0];
    expect(callArgs[0]).toMatchObject({
      url: 'https://example.com/page1',
      query: 'test query',
      maxResults: 30, // Higher limit to get all relevant chunks above threshold
    });

    // Verify results include similarity matches
    const parsedResult = JSON.parse(result.content[0].text).payload;
    const googleResult = parsedResult.queries[0].result;

    expect(googleResult.items).toHaveLength(1);
    expect(googleResult.items[0].inPageMatchingReferences).toBeDefined();
    expect(googleResult.items[0].inPageMatchingReferences.relevantChunks).toHaveLength(1);
    expect(googleResult.items[0].inPageMatchingReferences.relevantChunks[0].text).toBe(
      'Relevant content chunk'
    );
  });

  test('should skip similarity search when embedding service fails to initialize', async () => {
    const mockGoogleResult: SearchProviderResult = {
      provider: 'google',
      items: [
        {
          link: 'https://example.com',
          title: 'Test',
          displayLink: 'example.com',
          snippet: 'Snippet',
          formattedUrl: 'https://example.com',
        },
      ],
    };
    const mockSearchResult = mockProviderResponse('test query', mockGoogleResult);
    mockSearchProvider.search.mockResolvedValue(mockSearchResult);

    // Mock readFromPage to fail gracefully (returns content without chunks)
    mockLoadPage.mockResolvedValue(
      page({
        url: 'https://example.com',
        title: 'Test',
        lastCrawled: new Date().toISOString(),
        queries: [
          {
            query: 'test query',
            results: [],
          },
        ],
        note: 'Embedding service unavailable; returning content without semantic search',
      })
    );

    const input = { query: 'test query', resultsPerQuery: 5, enableSimilaritySearch: true };
    const result = await handleWebSearch(input, mockLogger);

    const parsedResult = JSON.parse(result.content[0].text).payload;
    const googleResult = parsedResult.queries[0].result;

    expect(googleResult.items).toHaveLength(1);
    expect(googleResult.items[0].inPageMatchingReferences).toBeUndefined();
  });

  test('should skip similarity search when explicitly disabled', async () => {
    const mockGoogleResult: SearchProviderResult = {
      provider: 'google',
      items: [
        {
          link: 'https://example.com',
          title: 'Test',
          displayLink: 'example.com',
          snippet: 'Snippet',
          formattedUrl: 'https://example.com',
        },
      ],
    };
    const mockSearchResult = mockProviderResponse('test query', mockGoogleResult);
    mockSearchProvider.search.mockResolvedValue(mockSearchResult);

    const input = { query: 'test query', resultsPerQuery: 5, enableSimilaritySearch: false };
    const result = await handleWebSearch(input, mockLogger);

    // Verify readFromPage was NOT called
    expect(mockLoadPage).not.toHaveBeenCalled();

    const parsedResult = JSON.parse(result.content[0].text).payload;
    expect(parsedResult.queries).toHaveLength(1);
  });

  test('should handle similarity search failures gracefully', async () => {
    const mockGoogleResult: SearchProviderResult = {
      provider: 'google',
      items: [
        {
          link: 'https://example.com',
          title: 'Test',
          displayLink: 'example.com',
          snippet: 'Snippet',
          formattedUrl: 'https://example.com',
        },
      ],
    };
    const mockSearchResult = mockProviderResponse('test query', mockGoogleResult);
    mockSearchProvider.search.mockResolvedValue(mockSearchResult);

    // Mock readFromPage to throw an error
    mockLoadPage.mockRejectedValue(new Error('Network error'));

    const input = { query: 'test query', resultsPerQuery: 5, enableSimilaritySearch: true };
    const result = await handleWebSearch(input, mockLogger);

    const parsedResult = JSON.parse(result.content[0].text).payload;
    const googleResult = parsedResult.queries[0].result;

    expect(googleResult.items).toHaveLength(1);
    expect(googleResult.items[0].inPageMatchingReferences).toBeUndefined();
  });

  test('should filter results by similarity threshold', async () => {
    const mockGoogleResult: SearchProviderResult = {
      provider: 'google',
      items: [
        {
          link: 'https://example.com/page1',
          title: 'Page 1',
          displayLink: 'example.com',
          snippet: 'Snippet 1',
          formattedUrl: 'https://example.com/page1',
        },
      ],
    };
    const mockSearchResult = mockProviderResponse('test query', mockGoogleResult);
    mockSearchProvider.search.mockResolvedValue(mockSearchResult);

    // Mock readFromPage to return high-score chunks
    mockLoadPage.mockResolvedValue(
      page({
        url: 'https://example.com/page1',
        title: 'Page 1',
        lastCrawled: new Date().toISOString(),
        queries: [
          {
            query: 'test query',
            results: [
              {
                id: 'chunk1',
                text: 'Highly relevant chunk',
                score: 0.95,
                sectionPath: ['Section 1'],
              },
            ],
          },
        ],
      })
    );

    const input = { query: 'test query', resultsPerQuery: 5, enableSimilaritySearch: true };
    const result = await handleWebSearch(input, mockLogger);

    const parsedResult = JSON.parse(result.content[0].text).payload;
    const googleResult = parsedResult.queries[0].result;

    expect(googleResult.items).toHaveLength(1);
    expect(googleResult.items[0].inPageMatchingReferences).toBeDefined();
    expect(googleResult.items[0].inPageMatchingReferences.relevantChunks[0].score).toBe(0.95);
  });

  test('should reject invalid input', async () => {
    const invalidInput = { query: '', resultsPerQuery: -1 };
    await expect(handleWebSearch(invalidInput, mockLogger)).rejects.toThrow();
  });

  test('should propagate errors from the configured search provider', async () => {
    mockSearchProvider.search.mockRejectedValue(new Error('API rate limit exceeded'));

    const input = { query: 'failing query', resultsPerQuery: 5 };
    const result = await handleWebSearch(input, mockLogger);
    expect(JSON.parse(result.content[0].text).error.code).toBe('all_queries_failed');
  });

  test('should crawl and index URLs not in database before similarity search', async () => {
    const mockGoogleResult: SearchProviderResult = {
      provider: 'google',
      items: [
        {
          link: 'https://example.com/page1',
          title: 'Page 1',
          displayLink: 'example.com',
          snippet: 'Snippet 1',
          formattedUrl: 'https://example.com/page1',
        },
        {
          link: 'https://example.com/page2',
          title: 'Page 2',
          displayLink: 'example.com',
          snippet: 'Snippet 2',
          formattedUrl: 'https://example.com/page2',
        },
      ],
    };
    const mockSearchResult = mockProviderResponse('test query', mockGoogleResult);
    mockSearchProvider.search.mockResolvedValue(mockSearchResult);

    // Mock readFromPage to return chunks for both URLs
    mockLoadPage.mockImplementation(async (args: unknown) => {
      const parsedArgs = args as { url: string; query: string };
      return page({
        url: parsedArgs.url,
        title: `Page for ${parsedArgs.url}`,
        lastCrawled: new Date().toISOString(),
        queries: [
          {
            query: parsedArgs.query,
            results: [
              {
                id: 'chunk1',
                text: 'Relevant content chunk',
                score: 0.8,
                sectionPath: ['Introduction'],
              },
            ],
          },
        ],
      });
    });

    const input = { query: 'test query', resultsPerQuery: 5, enableSimilaritySearch: true };
    const result = await handleWebSearch(input, mockLogger);

    // Verify readFromPage was called for both URLs
    expect(mockLoadPage).toHaveBeenCalledTimes(2);

    // Verify results include similarity matches for both URLs
    const parsedResult = JSON.parse(result.content[0].text).payload;
    const googleResult = parsedResult.queries[0].result;

    expect(googleResult.items).toHaveLength(2);
    expect(googleResult.items[0].inPageMatchingReferences).toBeDefined();
    expect(googleResult.items[1].inPageMatchingReferences).toBeDefined();
  });

  test('should return all relevant chunks above threshold (not limited to 3)', async () => {
    const mockGoogleResult: SearchProviderResult = {
      provider: 'google',
      items: [
        {
          link: 'https://example.com/article',
          title: 'Test Article',
          displayLink: 'example.com',
          snippet: 'A test article',
          formattedUrl: 'https://example.com/article',
        },
      ],
    };
    const mockSearchResult = mockProviderResponse('test query', mockGoogleResult);
    mockSearchProvider.search.mockResolvedValue(mockSearchResult);

    // Mock readFromPage to return many relevant chunks (more than 3)
    // This simulates finding multiple relevant sections in a page
    const manyChunks = Array.from({ length: 15 }, (_, i) => ({
      id: `chunk${i + 1}`,
      text: `Relevant content chunk ${i + 1}`,
      score: 0.9 - i * 0.02, // Decreasing scores, all above typical threshold
      sectionPath: [`Section ${i + 1}`],
    }));

    mockLoadPage.mockResolvedValue(
      page({
        url: 'https://example.com/article',
        title: 'Test Article',
        lastCrawled: new Date().toISOString(),
        queries: [
          {
            query: 'test query',
            results: manyChunks,
          },
        ],
      })
    );

    const input = { query: 'test query', resultsPerQuery: 5, enableSimilaritySearch: true };
    const result = await handleWebSearch(input, mockLogger);

    // Verify readFromPage was called with higher maxResults (30 instead of 3)
    expect(mockLoadPage).toHaveBeenCalled();
    const callArgs = mockLoadPage.mock.calls[0];
    expect(callArgs[0]).toMatchObject({
      url: 'https://example.com/article',
      query: 'test query',
      maxResults: 30, // Should be 30, not 3
    });

    // Verify all 15 chunks are returned (not just 3)
    const parsedResult = JSON.parse(result.content[0].text).payload;
    const googleResult = parsedResult.queries[0].result;

    expect(googleResult.items).toHaveLength(1);
    expect(googleResult.items[0].inPageMatchingReferences).toBeDefined();
    expect(googleResult.items[0].inPageMatchingReferences.relevantChunks).toHaveLength(15);

    // Verify chunks are properly mapped
    const relevantChunks = googleResult.items[0].inPageMatchingReferences.relevantChunks;
    expect(relevantChunks[0].text).toBe('Relevant content chunk 1');
    expect(relevantChunks[0].score).toBe(0.9);
    expect(relevantChunks[14].text).toBe('Relevant content chunk 15');
    expect(relevantChunks[14].score).toBeCloseTo(0.62, 2);
  });
  const threeItems = [1, 2, 3].map(n => ({
    title: `Title ${n}`,
    link: `https://example.com/${n}`,
    displayLink: 'example.com',
    snippet: `Snippet ${n}`,
    formattedUrl: `https://example.com/${n}`,
    providerField: `field-${n}`,
  }));

  test('10. One of three crawl failures leaves three provider items with one typed error', async () => {
    mockSearchProvider.search.mockResolvedValue(
      mockProviderResponse('test', { items: threeItems })
    );
    mockLoadPage.mockImplementation(async (args: unknown) => {
      const url = (args as { url: string }).url;
      if (url.endsWith('/2')) throw new HttpStatusError(404);
      return page({ queries: [{ results: [] }], lastCrawled: '2026-01-01' });
    });
    const result = await handleWebSearch({ query: 'test', minimal: false }, mockLogger);
    const items = JSON.parse(result.content[0].text).payload.queries[0].result.items;
    expect(result).not.toHaveProperty('isError');
    expect(items).toHaveLength(3);
    expect(items[1]).not.toHaveProperty('providerField');
    expect(items[1]).toMatchObject({
      title: 'Title 2',

      error: { code: 'not_found', status: 404 },
    });
    expect(items[0]).not.toHaveProperty('error');
    expect(items[2]).not.toHaveProperty('error');
  });

  test('11. Every provider query failure returns all_queries_failed with ordered entries', async () => {
    mockSearchProvider.search.mockResolvedValue({
      queries: [
        { query: 'q1', error: toToolError(new HttpStatusError(429)) },
        { query: 'q2', error: toToolError(new HttpStatusError(503)) },
      ],
    });
    const result = await handleWebSearch({ query: ['q1', 'q2'] }, mockLogger);
    const payload = JSON.parse(result.content[0].text).payload;
    expect(result).toHaveProperty('isError', true);
    expect(result.structuredContent.error?.code).toBe('all_queries_failed');
    expect(payload.queries.map((q: { query: string }) => q.query)).toEqual(['q1', 'q2']);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  test('12. One failed query keeps its error while a successful query keeps results', async () => {
    mockSearchProvider.search.mockResolvedValue({
      queries: [
        { query: 'q1', error: toToolError(new HttpStatusError(429)) },
        { query: 'q2', result: { provider: 'google', items: threeItems } },
      ],
    });
    const result = await handleWebSearch(
      { query: ['q1', 'q2'], enableSimilaritySearch: false },
      mockLogger
    );
    const payload = JSON.parse(result.content[0].text).payload;
    expect(result).not.toHaveProperty('isError');
    expect(payload.queries[0].error.code).toBe('rate_limited');
    expect(payload.queries[1].result.items).toHaveLength(3);
  });

  test('13. Every crawl failure with provider items remains a successful search', async () => {
    mockSearchProvider.search.mockResolvedValue(
      mockProviderResponse('test', { items: threeItems })
    );
    mockLoadPage.mockRejectedValue(new HttpStatusError(503));
    const result = await handleWebSearch({ query: 'test' }, mockLogger);
    const items = JSON.parse(result.content[0].text).payload.queries[0].result.items;
    expect(result).not.toHaveProperty('isError');
    expect(items).toHaveLength(3);
    expect(
      items.every((item: { error?: { code: string } }) => item.error?.code === 'http_error')
    ).toBe(true);
  });

  test('14. Minimal item errors keep code status and retryAfterMs but omit message', async () => {
    mockSearchProvider.search.mockResolvedValue(
      mockProviderResponse('test', { items: threeItems.slice(0, 1) })
    );
    mockLoadPage.mockRejectedValue(new HttpStatusError(429, false, 30000));
    const result = await handleWebSearch({ query: 'test', minimal: true }, mockLogger);
    const error = JSON.parse(result.content[0].text).payload.queries[0].result.items[0].error;
    expect(error).toEqual({
      code: 'rate_limited',
      recovery: 'retry_later',
      status: 429,
      retryAfterMs: 30000,
    });
  });

  test('17. A returned page error envelope is never interpreted as zero matches', async () => {
    mockSearchProvider.search.mockResolvedValue(
      mockProviderResponse('test', { items: threeItems.slice(0, 1) })
    );
    mockLoadPage.mockRejectedValue(new HttpStatusError(404));
    const result = await handleWebSearch({ query: 'test' }, mockLogger);
    const item = JSON.parse(result.content[0].text).payload.queries[0].result.items[0];
    expect(item.error.code).toBe('not_found');
    expect(item).not.toHaveProperty('inPageMatchingReferences');
  });
});

describe('search projection and admission', () => {
  const log = createChildLogger('test');
  const item = {
    title: 'Excerpt',
    link: 'https://example.com/document',
    displayLink: 'example.com',
    formattedUrl: 'https://example.com/document',
    snippet: 'Useful evidence',
  };
  function fixture(items: SearchProviderResult['items']) {
    const search = jest
      .fn<SearchProvider['search']>()
      .mockResolvedValue(mockProviderResponse('test', { items }));
    MockedCreateSearchProvider.mockReturnValue({ name: 'google', displayName: 'Google', search });
    return search;
  }
  test('a later failed inspection withholds every alias but leaves independent evidence', async () => {
    fixture([
      item,
      { ...item, link: item.link + '#alias' },
      { ...item, link: item.link + '2', title: 'Independent' },
    ]);
    const success = page({
      queries: [{ query: 'test', results: [{ id: 'one', text: 'match' }] }],
      lastCrawled: '2026-01-01',
    });
    mockLoadPage
      .mockResolvedValueOnce(success)
      .mockRejectedValueOnce(new ControlError('inspection_failed'))
      .mockResolvedValueOnce(success);
    const output = await handleWebSearch({ query: 'test' }, log);
    const body = JSON.parse(output.content[0].text);
    expect(body).toEqual(output.structuredContent);
    expect(body.delivery).toMatchObject({
      conditions: ['withheld'],
      withheldSources: 1,
      returnedSources: 1,
    });
    expect(body.security.sources[0]).toMatchObject({
      decision: 'deny',
      coverage: { text: 'failed' },
    });
    expect(
      body.payload.queries[0].result.items.map((entry: { title: string }) => entry.title)
    ).toEqual(['Independent']);
  });
  test('provider cannot inject a decision', async () => {
    fixture([{ ...item, security: { decision: 'allow' } }]);
    const result = await handleWebSearch({ query: 'test', enableSimilaritySearch: false }, log);
    expect(result.structuredContent.payload).toMatchObject({
      queries: [{ result: { items: [{ title: 'Excerpt' }] } }],
    });
    expect(result.content[0].text.match(/"security"/g)).toHaveLength(1);
  });
  test('normalized duplicates share one evidence allowance', async () => {
    const large = { ...item, snippet: 'x'.repeat(2200) };
    fixture([large, { ...large, link: large.link + '#fragment' }]);
    const result = await handleWebSearch(
      { query: 'test', enableSimilaritySearch: false, minimal: true },
      log
    );
    const items = JSON.parse(result.content[0].text).payload.queries[0].result.items;
    expect(items[0].sourceId).toBe(items[1].sourceId);
    expect(
      items[0].snippet.length + items[1].snippet.length + 2 * item.title.length
    ).toBeLessThanOrEqual(3200);
    expect(result.structuredContent.delivery.outcome).toBe('truncated');
  });
  test('source overflow stops admission and reports truncation', async () => {
    fixture(Array.from({ length: 50 }, (_, i) => ({ ...item, link: item.link + i })));
    const result = await handleWebSearch(
      { query: 'test', resultsPerQuery: 50, enableSimilaritySearch: false },
      log
    );
    const body = JSON.parse(result.content[0].text);
    expect(body).toEqual(result.structuredContent);
    expect(body.payload).not.toBeNull();
    const items = body.payload.queries[0].result.items;
    expect(items.length).toBeGreaterThan(1);
    expect(items.length).toBeLessThan(50);
    expect(body.security.sources).toEqual(items.map((x: { sourceId: string }) => x.sourceId));
    expect(body.delivery.reason).toBe('continuation_unavailable');
  });

  test('provider budget error is local even if no query succeeded', async () => {
    fixture([]).mockRejectedValue(new ControlError('limit_exceeded'));
    const output = await handleWebSearch({ query: 'test' }, log);
    expect(output.structuredContent.delivery.conditions ?? []).not.toContain('source_unavailable');
    expect(output.structuredContent.payload).toMatchObject({
      queries: [{ error: { code: 'limit_exceeded' } }],
    });
  });

  test('a stronger chunk outranks a long provider snippet', async () => {
    fixture([{ ...item, snippet: 's'.repeat(4000), score: 0.5 }]);
    mockLoadPage.mockResolvedValue(
      page({
        queries: [{ results: [{ id: 'strong', text: 'x'.repeat(2000), score: 0.99 }] }],
        lastCrawled: '2026',
      })
    );
    const result = await handleWebSearch({ query: 'test' }, log);
    const entry = JSON.parse(result.content[0].text).payload.queries[0].result.items[0];
    expect(entry.inPageMatchingReferences?.relevantChunks[0].text).toHaveLength(2000);
    expect(entry.snippet.length).toBeLessThan(2000);
  });
  test('admission reserves enriched evidence for both queries before more links', async () => {
    const queries = ['one', 'two'];
    fixture([]).mockResolvedValue({
      queries: queries.map(query => ({
        query,
        result: {
          provider: 'google',
          items: Array.from({ length: 10 }, (_, i) => ({
            ...item,
            link: item.link + query + i,
            title: 'T',
            snippet: 'S',
          })),
        },
      })),
    });
    mockLoadPage.mockResolvedValue(
      page({
        queries: [{ results: [{ id: 'best', text: 'π'.repeat(400), score: 0.98 }] }],
        lastCrawled: '2026',
      })
    );
    const result = await handleWebSearch({ query: queries, resultsPerQuery: 10 }, log);
    const body = JSON.parse(result.content[0].text);
    expect(body.delivery.outcome).toBe('truncated');
    for (const q of body.payload.queries) {
      const best = q.result.items[0].inPageMatchingReferences?.relevantChunks[0];
      expect(Buffer.byteLength(best?.text ?? '')).toBeGreaterThanOrEqual(400);
    }
  });

  function equalQueries(queries: string[], title = '') {
    fixture([]).mockResolvedValue({
      queries: queries.map(query => ({
        query,
        result: {
          provider: 'google',
          items: [
            {
              ...item,
              link: 'https://example.com/doc' + query,
              title,
              snippet: 's'.repeat(500),
            },
          ],
        },
      })),
    });
  }
  test('four successful queries share the serialized capacity before score growth', async () => {
    const query = ['1', '2', '3', '4'];
    equalQueries(query, item.title);
    mockLoadPage.mockResolvedValue(
      page({
        queries: [{ results: [{ id: 'a'.repeat(64), text: 'w'.repeat(500), score: 0.99 }] }],
        lastCrawled: '2026-01-01T00:00:00.000Z',
      })
    );
    const result = await handleWebSearch({ query }, log);
    const body = JSON.parse(result.content[0].text);
    expect(body.delivery.outcome).toBe('truncated');
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8000);
    expect(body.payload.queries).toHaveLength(4);
    const sizes = [];
    for (const q of body.payload.queries) {
      const match = q.result.items[0]?.inPageMatchingReferences?.relevantChunks[0];
      sizes.push(match?.text?.length ?? 0);
    }
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(100);
    // The indivisible remainder is smaller than one byte per query.
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThan(4);
  });
  function fourLinks(linkBytes: number[], snippet: (i: number) => string) {
    const queries = ['1', '2', '3', '4'];
    fixture([]).mockResolvedValue({
      queries: queries.map((query, i) => ({
        query,
        result: {
          provider: 'google',
          items: [
            {
              ...item,
              link: ('https://example.com/doc' + query).padEnd(linkBytes[i], 'x'),
              title: '',
              snippet: snippet(i),
            },
          ],
        },
      })),
    });
    return queries;
  }

  test('a saturated source leaves the other three UTF-8 reservations intact', async () => {
    const query = fourLinks([99, 24, 24, 24], i => (i ? 'π'.repeat(250) : 'a'.repeat(500)));
    const result = await withCall(
      () => handleWebSearch({ query, enableSimilaritySearch: false }, log),
      undefined,
      { sourceTokens: 25, evidenceTokens: 58 }
    );
    const body = JSON.parse(result.content[0].text);
    expect(body).toEqual(result.structuredContent);
    const snippets = [];
    for (const q of body.payload.queries) snippets.push(q.result.items[0].snippet);
    expect(snippets).toEqual(['a', ...Array(3).fill('π'.repeat(10))]);
    expect(Buffer.byteLength(JSON.stringify(result))).toBe(2764);
  });

  async function rankedLinks(
    limit: number,
    offers: (i: number) => { id: string; text: string; score: number }[],
    snippetBytes = 500
  ) {
    const query = fourLinks([300, 300, 300, 300], () => 's'.repeat(snippetBytes));
    for (const i of query.keys()) {
      mockLoadPage.mockResolvedValueOnce(
        page({ queries: [{ results: offers(i) }], lastCrawled: '2026-01-01T00:00:00.000Z' })
      );
    }
    const run = () => handleWebSearch({ query, minimal: true }, log);
    const result =
      limit === 8000 ? await run() : await withCall(run, undefined, { resultTokens: limit / 4 });
    const body = JSON.parse(result.content[0].text);
    expect(body).toEqual(result.structuredContent);
    expect(body.delivery).toMatchObject({
      outcome: 'truncated',
      budgetTruncated: true,
      reason: 'continuation_unavailable',
    });
    expect(Buffer.byteLength(JSON.stringify(result))).toBe(limit);
    expect(body.payload.queries).toHaveLength(4);
    const matches = [];
    const snippets = [];
    for (const q of body.payload.queries) {
      const first = q.result.items[0];
      matches.push(first.inPageMatchingReferences?.relevantChunks ?? []);
      snippets.push(Buffer.byteLength(first.snippet));
    }
    return { matches, snippets };
  }

  const hit = { id: 'a'.repeat(64), text: 'hit', score: 0.99 };
  test('#50 preserves #44 by query identity including the measured wire and source totals', async () => {
    const groups = [
      [{ ...hit, score: 0.999, id: 'a'.repeat(207) }],
      [{ ...hit, score: 0.999, id: 'b'.repeat(467) }, hit],
      [{ ...hit, id: 'c'.repeat(207) }],
      [
        { ...hit, id: 'd'.repeat(142) },
        { ...hit, score: 0.98 },
      ],
    ];
    for (const reverse of [false, true]) {
      const query = fourLinks([300, 300, 300, 300], () => 's'.repeat(500));
      if (reverse) query.reverse();
      mockLoadPage.mockImplementation(async ({ query }) =>
        page({
          queries: [{ results: groups[Number(query) - 1] }],
          lastCrawled: '2026-01-01T00:00:00.000Z',
        })
      );
      const output = await withCall(
        () => handleWebSearch({ query, minimal: true }, log),
        undefined,
        { resultTokens: 1861 }
      );
      const body = JSON.parse(output.content[0].text);
      expect(body).toEqual(output.structuredContent);
      const sizes = Object.fromEntries(
        body.payload.queries.map(
          ({
            query,
            result: {
              items: [first],
            },
          }: {
            query: string;
            result: { items: import('../../../src/mcp/results/contract').Item[] };
          }) => [
            query,
            [first?.snippet.length, first?.inPageMatchingReferences?.relevantChunks[0]?.id.length],
          ]
        )
      );
      expect([sizes, Buffer.byteLength(JSON.stringify(output)), evidence(body.payload)]).toEqual([
        { 1: [13, 207], 2: [12, 64], 3: [15, undefined], 4: [12, 142] },
        7444,
        { tokens: 316, peak: 79 },
      ]);
    }
  });
  test('repricing an earlier fallback preserves the best affordable fourth match', async () => {
    const first = { ...hit, score: 0.999, id: 'a'.repeat(207) };
    const second = { ...first, id: 'b'.repeat(467) };
    const third = { ...hit, id: 'c'.repeat(207) };
    const fourth = { ...hit, id: 'd'.repeat(142) };
    const cheaper = { ...hit, score: 0.98 };
    const groups = [[first], [second, hit], [third], [fourth, cheaper]];
    const result = await rankedLinks(7444, i => groups[i]);
    expect(result).toMatchObject({
      matches: [[first], [hit], [], [fourth]],
      snippets: [13, 12, 15, 12],
    });
  });

  test('equal scores within a query use ID length then lexicographic ID in either order', async () => {
    const later = { ...hit, id: 'b'.repeat(64) };
    const longer = { ...hit, id: '0'.repeat(65) };
    for (const pair of [
      [hit, later],
      [later, hit],
      [longer, hit],
      [hit, longer],
    ]) {
      expect(await rankedLinks(7444, () => pair)).toMatchObject({
        matches: [[hit], [hit], [hit], [hit]],
        snippets: [10, 10, 10, 10],
      });
    }
  });

  test('tied references on different links use the same ID order for the first reservation', async () => {
    const later = { ...hit, id: 'b'.repeat(64) };
    for (const pair of [
      [later, hit],
      [hit, later],
    ]) {
      fixture(pair.map(c => ({ ...item, link: item.link + c.id })));
      for (const chunk of pair)
        mockLoadPage.mockResolvedValueOnce(
          page({ queries: [{ results: [chunk] }], lastCrawled: '2026' })
        );
      const result = await handleWebSearch({ query: 'test', minimal: true }, log);
      const items = JSON.parse(result.content[0].text).payload.queries[0].result.items;
      expect(items[0].inPageMatchingReferences.relevantChunks).toMatchObject([hit]);
    }
  });

  type Match = typeof hit & { sectionPath?: string[] };
  type LinkFixture = {
    a: Match[];
    b: Match[];
    expectedOutcome?: 'truncated' | 'complete';
    linkBytes?: number;
    limits?: { evidenceTokens?: number; resultTokens?: number; sourceTokens?: number };
    minimal?: boolean;
  };

  async function orderedLinks(letters: ('a' | 'b')[], fixture: LinkFixture) {
    const { linkBytes = 1223, limits = {}, minimal } = fixture;
    const items = letters.map(letter => ({
      link: ('https://example.com/doc' + letter).padEnd(linkBytes, 'x'),
      displayLink: 'example.com/doc' + letter,
      formattedUrl: ('https://example.com/doc' + letter).padEnd(26, 'x'),
      title: 'T',
      snippet: 'S',
      ...(linkBytes === 1223 && { score: 1 }),
    }));
    const search = jest
      .fn<SearchProvider['search']>()
      .mockResolvedValue(mockProviderResponse('test', { provider: 'tavily', items }));
    MockedCreateSearchProvider.mockReturnValue({ name: 'tavily', displayName: 'Tavily', search });
    mockLoadPage.mockImplementation(async ({ url }) => {
      const letter = letters.find(key => url.includes('/doc' + key))!;
      return page({ queries: [{ results: fixture[letter] }], lastCrawled: '2026' });
    });
    const run = () => handleWebSearch({ query: 'test', ...(minimal && { minimal }) }, log);
    const result = await withCall(run, undefined, limits);
    const body = JSON.parse(result.content[0].text);
    expect(body).toEqual(result.structuredContent);
    if (fixture.expectedOutcome === 'complete') {
      expect(body.delivery.outcome).toBe('complete');
      expect(body.delivery).not.toHaveProperty('budgetTruncated');
      expect(body.delivery).not.toHaveProperty('reason');
    } else {
      expect(body.delivery).toMatchObject({
        outcome: 'truncated',
        budgetTruncated: true,
        reason: 'continuation_unavailable',
      });
    }
    const serialized = JSON.stringify(result);
    const returned = body.payload.queries[0].result.items;
    expect(returned).toMatchObject([
      { title: 'T', snippet: 'S' },
      { title: 'T', snippet: 'S' },
    ]);
    const chunks = [];
    for (const entry of returned)
      chunks.push(...(entry.inPageMatchingReferences?.relevantChunks ?? []));
    const bytes = Buffer.byteLength(serialized);
    const displays = returned.filter(
      (entry: typeof item) => entry.displayLink || entry.formattedUrl
    );
    return { serialized, chunks, bytes, displays, returned };
  }

  async function bothOrders(fixture: LinkFixture, bytes: number, expected: Match[]) {
    const forward = await orderedLinks(['a', 'b'], fixture);
    const reversed = await orderedLinks(['b', 'a'], fixture);
    for (const result of [forward, reversed]) {
      expect(result.chunks).toMatchObject(expected);
      expect(result.bytes).toBe(bytes);
    }
    expect(reversed.serialized).toBe(forward.serialized);
    return forward;
  }

  const later = { ...hit, id: 'b'.repeat(64) };
  const tied = { a: [hit], b: [later], minimal: true, limits: { resultTokens: 7444 / 4 } };
  const headed = {
    a: [{ ...hit, sectionPath: ['a'.repeat(256)] }],
    b: [{ ...later, sectionPath: ['b'.repeat(256)] }],
    linkBytes: 26,
    limits: { evidenceTokens: 100 },
  };

  test('tied provider offers compare their best references before reservation', async () => {
    await bothOrders(tied, 7444, [hit]);
  });

  test('optional headings follow reference order when links are reversed', async () => {
    const { chunks } = await bothOrders({ ...headed, minimal: true }, 3594, [headed.a[0], later]);
    expect(chunks[1]).not.toHaveProperty('sectionPath');
  });

  describe('global evidence selection in either link order', () => {
    // Each source has 1,228 bytes. The URL, title and snippet leave three,
    // so the four-byte opening fails even though the next reference fits.
    const apple = { ...hit, id: '0'.repeat(64), text: '🍏' };
    const limits = { ...tied.limits, sourceTokens: 307 };

    test('#24 an unaffordable opening cannot give its sibling priority over a', async () => {
      await bothOrders({ ...tied, b: [apple, later], limits }, 7444, [hit]);
    });

    test.each<[number, 'truncated' | 'complete', number]>([
      [1968, 'truncated', 7872],
      [1991, 'truncated', 7872],
      [1992, 'complete', 7968],
      [2000, 'complete', 7968],
    ])(
      '#26 b beats a lower score sharing the open container on a at %i tokens (%s, %i bytes)',
      async (resultTokens, expectedOutcome, bytes) => {
        const second = { ...later, score: 0.98 };
        const third = { ...hit, id: 'c'.repeat(64), score: 0.97 };
        const a = expectedOutcome === 'complete' ? [hit, third] : [hit];
        const { returned } = await bothOrders(
          {
            a: [hit, third],
            b: [second],
            minimal: true,
            limits: { resultTokens },
            expectedOutcome,
          },
          bytes,
          [...a, second]
        );
        expect(returned).toMatchObject([
          {
            link: expect.stringContaining('/doca'),
            inPageMatchingReferences: { relevantChunks: a },
          },
          {
            link: expect.stringContaining('/docb'),
            inPageMatchingReferences: { relevantChunks: [second] },
          },
        ]);
      }
    );

    test('#27 display fields follow the best retained reference with default minimal', async () => {
      const { displays } = await bothOrders(headed, 3756, [headed.a[0], later]);
      expect(displays).toMatchObject([
        {
          link: 'https://example.com/docaxx',
          displayLink: 'example.com/doca',
          formattedUrl: 'https://example.com/docaxx',
        },
      ]);
    });

    test('a failed top score cannot reserve space for a lower-scoring fallback', async () => {
      const b = [
        { ...apple, score: 0.999 },
        { ...later, score: 0.9 },
      ];
      await bothOrders({ ...tied, b, limits }, 7444, [hit]);
    });
  });

  test('an unaffordable reference cannot lock in the cost of its link', async () => {
    // Either link fits alone, but even both empty items would exceed the wire budget.
    const a = { ...item, link: item.link.padEnd(1223, 'a') };
    const b = { ...item, link: item.link.padEnd(2200, 'b') };
    const oversized = { ...hit, id: '0'.repeat(4000), score: 0.999 };
    for (const pair of [
      [a, b],
      [b, a],
    ]) {
      fixture(pair);
      mockLoadPage.mockImplementation(async ({ url }) => {
        const results = url === a.link ? [hit] : [oversized, { ...later, score: 0.9 }];
        return page({ queries: [{ results }], lastCrawled: '2026' });
      });
      const result = await handleWebSearch({ query: 'test', minimal: true }, log);
      const body = JSON.parse(result.content[0].text);
      expect(body).toEqual(result.structuredContent);
      expect(body.delivery.outcome).toBe('truncated');
      expect(body.payload.queries[0].result.items).toMatchObject([
        { link: a.link, inPageMatchingReferences: { relevantChunks: [hit] } },
      ]);
    }
  });

  test('optional headings rank score before query position and query position before ID', async () => {
    const query = fourLinks([26, 26, 26, 26], () => 'S');
    const path = ['h'.repeat(256)];
    for (const [i, id] of ['a', 'zzz', 'bb', 'c'].entries()) {
      const chunk = { id, text: 'hit', score: i === 0 ? 0.98 : 0.99, sectionPath: path };
      mockLoadPage.mockResolvedValueOnce(
        page({ queries: [{ results: [chunk] }], lastCrawled: '2026' })
      );
    }
    const result = await withCall(() => handleWebSearch({ query, minimal: true }, log), undefined, {
      evidenceTokens: 100,
    });
    const body = JSON.parse(result.content[0].text);
    const paths = [];
    for (const q of body.payload.queries)
      paths.push(q.result.items[0].inPageMatchingReferences.relevantChunks[0].sectionPath);
    expect(paths).toEqual([undefined, path, undefined, undefined]);
  });

  test.each([8000, 7444])(
    'a second chunk cannot displace four affordable best matches at %i bytes',
    async limit => {
      const next = { id: 'b'.repeat(64), text: 'more', score: 0.95 };
      const result = await rankedLinks(limit, () => [hit, next]);
      expect(result).toMatchObject({
        matches:
          limit === 8000 ? [[hit, next], [hit, next], [hit], [hit]] : [[hit], [hit], [hit], [hit]],
        snippets: limit === 8000 ? [16, 16, 19, 19] : [10, 10, 10, 10],
      });
    }
  );

  test('a longer first ID preserves affordable tied matches in query order', async () => {
    const baseline = await rankedLinks(7444, () => [hit]);
    expect(baseline).toMatchObject({
      matches: [[hit], [hit], [hit], [hit]],
      snippets: [10, 10, 10, 10],
    });

    const longer = { ...hit, id: 'a'.repeat(142) };
    const result = await rankedLinks(7444, i => [i === 0 ? longer : hit]);
    expect(result).toMatchObject({
      matches: [[longer], [hit], [hit], []],
      snippets: [49, 48, 48, 51],
    });
  });

  test('a tied first choice outranks a cheaper second choice', async () => {
    const top = { id: 'b'.repeat(64), text: 'best', score: 0.999 };
    const full = await rankedLinks(7444, () => [top, hit]);
    expect(full).toMatchObject({
      matches: [[top], [top], [top], [top]],
      snippets: [8, 8, 8, 8],
    });

    // Opening all four top references with one byte each costs 7,356 bytes.
    const firstByte = { ...top, text: 'b' };
    expect(await rankedLinks(7356, () => [top, hit])).toMatchObject({
      matches: [[firstByte], [firstByte], [firstByte], [firstByte]],
      snippets: [0, 0, 0, 0],
    });
    const result = await rankedLinks(7352, () => [top, hit]);
    expect(result).toMatchObject({
      matches: [[top, hit], [top], [top], []],
      snippets: [22, 25, 24, 28],
    });
  });

  test('a higher score wins even with a long ID and a four-byte first character', async () => {
    const top = { id: 'b'.repeat(142), text: '🍏', score: 0.999 };
    const result = await rankedLinks(7444, i => [i === 3 ? top : hit]);
    expect(result).toMatchObject({
      matches: [[hit], [hit], [], [top]],
      snippets: [48, 48, 51, 47],
    });
  });

  test('an omitted tied reference reports truncation even when every snippet is complete', async () => {
    const longer = { ...hit, id: 'a'.repeat(142) };
    const result = await rankedLinks(7444, () => [longer], 10);
    expect(result).toMatchObject({
      matches: [[longer], [longer], [longer], []],
      snippets: [10, 10, 10, 10],
    });
  });

  test('only an unaffordable reference falls back to the next ranked chunk', async () => {
    const query = fourLinks([300, 300, 300, 300], () => 's'.repeat(500));
    const best = { id: 'a'.repeat(64), text: 'hit', score: 0.99 };
    const next = { id: 'b'.repeat(64), text: 'alt', score: 0.95 };
    const lastCrawled = '2026-01-01T00:00:00.000Z';
    mockLoadPage
      .mockResolvedValueOnce(
        page({ queries: [{ results: [{ ...best, id: 'x'.repeat(4000) }, next] }], lastCrawled })
      )
      .mockResolvedValue(page({ queries: [{ results: [best] }], lastCrawled }));
    const result = await handleWebSearch({ query, minimal: true }, log);
    const matches = [];
    for (const q of JSON.parse(result.content[0].text).payload.queries)
      matches.push(q.result.items[0].inPageMatchingReferences?.relevantChunks[0]);
    expect(matches).toMatchObject([next, best, best, best]);
  });
  test('two links and both 176-byte snippets fit a 100-token pool', async () => {
    const query = ['1', '2'];
    equalQueries(query);
    const result = await withCall(
      () => handleWebSearch({ query, enableSimilaritySearch: false }, log),
      undefined,
      { evidenceTokens: 100 }
    );
    const body = JSON.parse(result.content[0].text);
    expect(body.delivery.outcome).toBe('truncated');
    expect(body.payload.queries).toHaveLength(2);
    for (const q of body.payload.queries) {
      expect(q.result.items[0]?.snippet).toBe('s'.repeat(176));
    }
  });
  test('provider evidence fills the query whose reference container cannot fit', async () => {
    const query = ['1', '2', '3', '4'];
    equalQueries(query);
    mockLoadPage.mockResolvedValue(
      page({
        queries: [{ results: [{ id: 'a'.repeat(600), text: 'w'.repeat(500), score: 0.99 }] }],
        lastCrawled: '2026',
      })
    );
    const result = await handleWebSearch({ query }, log);
    const body = JSON.parse(result.content[0].text);
    expect(body.delivery.outcome).toBe('truncated');
    expect(Buffer.byteLength(JSON.stringify(result))).toBe(8000);
    const sizes = [];
    for (const q of body.payload.queries) {
      const first = q.result.items[0];
      const match = first.inPageMatchingReferences?.relevantChunks[0];
      sizes.push([Buffer.byteLength(match?.text ?? ''), Buffer.byteLength(first.snippet)]);
    }
    expect(sizes).toEqual([
      [30, 0],
      [29, 0],
      [29, 0],
      [0, 29],
    ]);
  });
  test('a 3200-byte optional heading cannot displace a match or provider evidence', async () => {
    fixture([item]);
    mockLoadPage.mockResolvedValue(
      page({
        queries: [
          {
            results: [
              { id: 'best', text: 'matched', score: 0.99, sectionPath: ['h'.repeat(3200)] },
            ],
          },
        ],
        lastCrawled: '2026',
      })
    );
    const result = await handleWebSearch({ query: 'test' }, log);
    const entry = JSON.parse(result.content[0].text).payload.queries[0].result.items[0];
    expect(entry).toMatchObject({
      title: item.title,
      snippet: item.snippet,
      inPageMatchingReferences: { relevantChunks: [{ text: 'matched' }] },
    });
    expect(entry.inPageMatchingReferences.relevantChunks[0]).not.toHaveProperty('sectionPath');
    expect(result.structuredContent.delivery.outcome).toBe('truncated');
  });
  test('an unfit chunk does not block a smaller chunk, title or snippet', async () => {
    fixture([item]);
    mockLoadPage.mockResolvedValue(
      page({
        queries: [
          {
            results: [
              { id: 'x'.repeat(4000), text: 'too expensive', score: 0.99 },
              { id: 'small', text: 'fits', score: 0.95, sectionPath: ['Useful'] },
            ],
          },
        ],
        lastCrawled: '2026',
      })
    );
    const result = await handleWebSearch({ query: 'test' }, log);
    const entry = JSON.parse(result.content[0].text).payload.queries[0].result.items[0];
    expect(entry).toMatchObject({
      title: item.title,
      snippet: item.snippet,
      inPageMatchingReferences: { relevantChunks: [{ text: 'fits', sectionPath: ['Useful'] }] },
    });
  });
});
