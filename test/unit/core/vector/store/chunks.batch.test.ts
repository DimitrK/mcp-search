import '../../../../fixtures/publicDeployment';
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { upsertChunks, type ChunkRow } from '../../../../../src/core/vector/store/chunks';
import { promisifyRunParams } from '../../../../../src/core/vector/store/connection';

// Mock the connection module to spy on SQL calls
jest.mock('../../../../../src/core/vector/store/connection', () => ({
  promisifyRunParams: jest.fn(),
  promisifyAll: jest.fn(async () => []),
}));

jest.mock('../../../../../src/core/vector/store/pool', () => ({
  getPool: jest.fn(() => ({
    runInTransaction: jest.fn((callback: (conn: unknown) => Promise<void>) =>
      callback(mockConnection)
    ),
  })),
}));

const mockConnection = {
  run: jest.fn(),
  all: jest.fn(),
  close: jest.fn(),
};

const mockedPromisifyRunParams = promisifyRunParams as jest.MockedFunction<
  typeof promisifyRunParams
>;

describe('upsertChunks Batch Operations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedPromisifyRunParams.mockResolvedValue();
  });

  test('handles empty chunk array without database calls', async () => {
    await upsertChunks([]);

    expect(mockedPromisifyRunParams).not.toHaveBeenCalled();
  });

  test('single chunk creates simple INSERT', async () => {
    const chunks: ChunkRow[] = [
      {
        id: 'test-1',
        url: 'https://example.com',
        text: 'Test content',
        tokens: 10,
        embedding: new Array(1536).fill(0.1),
      },
    ];

    await upsertChunks(chunks);

    expect(mockedPromisifyRunParams).toHaveBeenCalledTimes(1);

    const [, sql, params] = mockedPromisifyRunParams.mock.calls[0];
    expect(sql).toContain('INSERT OR REPLACE INTO chunks');
    expect(sql).toContain('VALUES ($1, $2, $3, $4, $5, $6)');
    expect(sql).not.toMatch(/\[[-0-9.]+,/);
    expect(params).toEqual([
      'test-1',
      'https://example.com',
      null, // section_path
      'Test content',
      10,
      new Array(1536).fill(Math.fround(1 / Math.sqrt(1536))),
    ]);
  });

  test('multiple chunks in single batch create multi-VALUES INSERT', async () => {
    const chunks: ChunkRow[] = [
      {
        id: 'test-1',
        url: 'https://example.com',
        text: 'Content 1',
        tokens: 5,
        embedding: new Array(1536).fill(0.1),
      },
      {
        id: 'test-2',
        url: 'https://example.com',
        section_path: 'section-1',
        text: 'Content 2',
        tokens: 8,
        embedding: new Array(1536).fill(0.2),
      },
    ];

    await upsertChunks(chunks);

    expect(mockedPromisifyRunParams).toHaveBeenCalledTimes(1);

    const [, sql, params] = mockedPromisifyRunParams.mock.calls[0];

    // Verify multi-row VALUES structure
    expect(sql).toContain('INSERT OR REPLACE INTO chunks');
    expect(sql).toContain('VALUES ($1, $2, $3, $4, $5, $6), ($7, $8, $9, $10, $11, $12)');
    expect(sql).not.toMatch(/\[[-0-9.]+,/);
    expect(params).toHaveLength(12);
    expect(params).toEqual([
      'test-1',
      'https://example.com',
      null,
      'Content 1',
      5,
      new Array(1536).fill(Math.fround(1 / Math.sqrt(1536))),
      'test-2',
      'https://example.com',
      'section-1',
      'Content 2',
      8,
      new Array(1536).fill(Math.fround(1 / Math.sqrt(1536))),
    ]);
  });

  test('large number of chunks triggers batching (150 chunks = 2 batch calls)', async () => {
    const chunks: ChunkRow[] = Array.from({ length: 150 }, (_, i) => ({
      id: `chunk-${i}`,
      url: 'https://test.com',
      text: `Test content ${i}`,
      tokens: 10,
      embedding: new Array(1536).fill(i * 0.01),
    }));

    await upsertChunks(chunks);

    // Should create 2 batches: 100 + 50
    expect(mockedPromisifyRunParams).toHaveBeenCalledTimes(2);

    const [, firstSql, first] = mockedPromisifyRunParams.mock.calls[0];
    const [, secondSql, second] = mockedPromisifyRunParams.mock.calls[1];
    expect(first).toHaveLength(600);
    expect(second).toHaveLength(300);
    expect(firstSql.match(/\$\d+/g)).toHaveLength(600);
    expect(secondSql.match(/\$\d+/g)).toHaveLength(300);
    expect(first[5]).toBeNull();
    expect(first[599]).toEqual(new Array(1536).fill(Math.fround(1 / Math.sqrt(1536))));
    expect(second[0]).toBe('chunk-100');
    expect(second[5]).toEqual(new Array(1536).fill(Math.fround(1 / Math.sqrt(1536))));
  });

  test('exactly 100 chunks creates single batch', async () => {
    const chunks: ChunkRow[] = Array.from({ length: 100 }, (_, i) => ({
      id: `chunk-${i}`,
      url: 'https://test.com',
      text: `Test content ${i}`,
      tokens: 10,
      embedding: new Array(1536).fill(0.1),
    }));

    await upsertChunks(chunks);

    expect(mockedPromisifyRunParams).toHaveBeenCalledTimes(1);

    const [, , params] = mockedPromisifyRunParams.mock.calls[0];
    expect(params).toHaveLength(100 * 6);
  });

  test('handles null section_path correctly in batches', async () => {
    const chunks: ChunkRow[] = [
      {
        id: 'test-1',
        url: 'https://example.com',
        text: 'Content with section',
        section_path: 'intro',
        tokens: 5,
        embedding: new Array(1536).fill(0.1),
      },
      {
        id: 'test-2',
        url: 'https://example.com',
        text: 'Content without section',
        tokens: 8,
        embedding: new Array(1536).fill(0.2),
      },
    ];

    await upsertChunks(chunks);

    const [, , params] = mockedPromisifyRunParams.mock.calls[0];

    // Verify section_path handling: first has value, second is null
    expect(params[2]).toBe('intro');
    expect(params[8]).toBe(null);
  });
});
