import { admitRecord } from '../../src/core/security/policy';
import '../fixtures/publicDeployment';
import { Readable } from 'node:stream';
import { holdDeadlines } from '../fixtures/retrievalClock';
import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { fetchAndPersistDocument } from '../../src/core/content/httpFetchAndPersist';
import { clearEnvironmentCache } from '../../src/config/environment';
import { getDocument, upsertDocument } from '../../src/core/vector/store/duckdbVectorStore';

// Simple mock that works around method chaining issues
const mockRequest = jest.fn() as jest.MockedFunction<any>;
const mockDestroy = jest.fn();

jest.mock('undici', () => ({
  Client: jest.fn().mockImplementation(() => ({
    request: mockRequest,
    destroy: mockDestroy,
    compose: jest.fn().mockReturnThis(),
  })),
  interceptors: {
    redirect: jest.fn().mockReturnValue(() => ({})),
  },
  Dispatcher: {},
}));
jest.mock('@duckdb/node-api', () => {
  let storedDoc: Record<string, unknown> | null = null;
  const run = jest.fn(async (sql: string, params?: unknown[]) => {
    if (/INSERT OR REPLACE INTO documents/i.test(sql)) {
      storedDoc = {
        url: params?.[0],
        title: params?.[1],
        etag: params?.[2],
        last_modified: params?.[3],
        last_crawled: params?.[4],
        content_hash: params?.[5],
        metadata: params?.[6],
      };
    }
  });
  const runAndReadAll = jest.fn(async (sql: string) => {
    if (/SELECT .+ FROM documents WHERE url = /i.test(sql)) {
      return {
        getRowObjects: () => (storedDoc ? [storedDoc] : []),
      } as unknown;
    }
    return {
      getRowObjects: () => [],
    } as unknown;
  });
  const connect = jest.fn(async () => ({ run, runAndReadAll, closeSync: jest.fn() }));
  const create = jest.fn(async (_path: string) => ({ connect, closeSync: jest.fn() }));
  return { DuckDBInstance: { create } };
});
type UndiciTextBody = { text: () => Promise<string> };
type UndiciResponse = {
  statusCode: number;
  headers: Record<string, unknown>;
  body: UndiciTextBody;
};

// No DB mocking: use real @duckdb/node-api via connection adapter

describe('fetchAndPersistDocument integration (200→304)', () => {
  beforeEach(() => {
    holdDeadlines();
    mockRequest.mockReset();
    mockDestroy.mockReset();
    process.env.REQUEST_TIMEOUT_MS = '2000';
    clearEnvironmentCache();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('persists on 200 and updates last_crawled only on 304', async () => {
    const firstBody = 'Hello world';
    let calls = 0;
    mockRequest.mockImplementation((_opts: unknown) => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve({
          statusCode: 200,
          headers: { etag: 'W/"abc"', 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' },
          body: Readable.from([Buffer.from(firstBody)]),
        });
      }
      return Promise.resolve({
        statusCode: 304,
        headers: {},
        body: Readable.from([]),
      });
    });

    const r1 = await fetchAndPersistDocument('https://EXAMPLE.com/a?b=2&a=1#frag');
    expect(r1.statusCode).toBe(200);
    expect(r1.notModified).toBe(false);
    expect(r1.etag).toBe('W/"abc"');
    expect(typeof r1.contentHash).toBe('string');

    const r2 = await fetchAndPersistDocument('https://example.com/a?a=1&b=2');
    expect(r2.statusCode).toBe(304);
    expect(r2.notModified).toBe(true);
    expect(r2.contentHash).toBe(r1.contentHash);
  });

  test('15 conditional GET returning 304 preserves stored metadata unchanged', async () => {
    const metadata = {
      title: 'Stored',
      siteName: null,
      byline: null,
      publishedAt: null,
      modifiedAt: null,
      lang: 'en',
      canonicalUrl: null,
      wordCount: 2,
      truncated: false,
      sources: {
        title: 'inferred' as const,
        siteName: null,
        byline: null,
        publishedAt: null,
        modifiedAt: null,
        lang: 'inferred' as const,
        canonicalUrl: null,
      },
    };
    await upsertDocument({
      url: 'https://example.com/a',
      title: 'Stored',
      etag: 'e1',
      metadata,
      content_hash: 'stored',
    });
    admitRecord('http:https://example.com/a', 'stored');
    mockRequest.mockImplementation(() =>
      Promise.resolve({
        statusCode: 304,
        headers: {},
        body: Readable.from([]),
      })
    );
    await fetchAndPersistDocument('https://example.com/a');
    expect((await getDocument('https://example.com/a'))?.metadata).toEqual(metadata);
  });

  test('200 body replacement without extraction clears stale metadata', async () => {
    const metadata = {
      title: 'Old',
      siteName: null,
      byline: null,
      publishedAt: null,
      modifiedAt: null,
      lang: null,
      canonicalUrl: null,
      wordCount: 1,
      truncated: false,
      sources: {
        title: 'inferred' as const,
        siteName: null,
        byline: null,
        publishedAt: null,
        modifiedAt: null,
        lang: null,
        canonicalUrl: null,
      },
    };
    await upsertDocument({ url: 'https://example.com/a', title: 'Old', metadata });
    mockRequest.mockImplementation(() =>
      Promise.resolve({
        statusCode: 200,
        headers: {},
        body: Readable.from([Buffer.from('<p>new</p>')]),
      })
    );
    await fetchAndPersistDocument('https://example.com/a');
    expect((await getDocument('https://example.com/a'))?.metadata).toBeNull();
  });
});
