import '../fixtures/publicDeployment';
import { holdDeadlines } from '../fixtures/retrievalClock';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { clearEnvironmentCache } from '../../src/config/environment';
import type { ContentChunk } from '../../src/core/content/chunker';
import type { EmbeddingProvider } from '../../src/core/vector/embeddingProvider';
import { EmbeddingIntegrationService } from '../../src/core/vector/embeddingIntegrationService';
import { getAllChunksByUrl, getDocument } from '../../src/core/vector/store';
import * as connection from '../../src/core/vector/store/connection';
import { closeGlobalPool } from '../../src/core/vector/store/pool';
import * as worker from '../../src/core/vector/store/worker/db-client';
import { EmbeddingError } from '../../src/mcp/errors';
import { stableChunkId } from '../../src/utils/contentHash';

const url = 'https://example.com/article';
const otherUrl = 'https://example.com/another-article';
const retirementTimeout = 'Database worker retirement timed out after 500ms';

// These subprocesses measure physical worker interruption and exit. Their
// retirement budgets intentionally run on the real clock, outside Jest.
async function runRetirementFixture(timeout: number, scenario: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-busy-worker-'));
  try {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        require.resolve('tsx'),
        resolve('test/fixtures/busyWorkerRetirement.ts'),
        String(timeout),
        scenario,
      ],
      { env: { ...process.env, TMPDIR: directory, TEMP: directory }, timeout: 27_000 }
    );
    expect(stderr.match(/"reason":"worker_timeout"/g)).toHaveLength(2);
    expect(stderr).toContain('"reason":"worker_retire"');
    expect(stdout).toContain('committed rows after retirement=[1]; after next write=[1,2]');
    return stdout;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test.each([400, 2000])(
  'retirement interrupts a busy DuckDB thread after a %i ms timeout',
  async timeout => {
    const trace = await runRetirementFixture(timeout, 'interrupt');
    expect(trace).toContain('DuckDB query rejected: database_interrupted');
  }
);

const testWithNamedPipe = process.platform === 'win32' ? test.skip : test;
testWithNamedPipe(
  'retirement releases leases before blocked native I/O ends and recovers after exit',
  async () => {
    const trace = await runRetirementFixture(400, 'blocked');
    expect(trace).toContain(`reader 8 rejected: ${retirementTimeout}`);
    expect(trace).toContain('fresh acquisition rejected before exit');
  }
);

test.each(['thread', 'process'])(
  'shutdown during %s retirement rejects queued leases',
  async mode => {
    const trace = await runRetirementFixture(400, `shutdown-${mode}`);
    expect(trace).toContain(`shutdown ${mode}: 8 readers rejected; 0 workers alive`);
    if (mode === 'thread') {
      expect(trace).toContain('DuckDB query rejected: database_interrupted');
    }
  }
);

test.each(['thread', 'process'])(
  'shutdown before %s retirement releases queued leases within the retirement budget',
  async mode => {
    const trace = await runRetirementFixture(400, `shutdown-before-retirement-${mode}`);
    expect(trace).toContain(`shutdown ${mode}: 8 readers rejected; 0 workers alive`);
  }
);

testWithNamedPipe.each(['thread', 'process'])(
  'shutdown before %s retirement releases leases while native I/O is blocked',
  async mode => {
    const trace = await runRetirementFixture(400, `shutdown-before-retirement-blocked-${mode}`);
    expect(trace).toContain(`shutdown ${mode}: 8 readers rejected; 0 workers alive`);
    if (mode === 'thread') {
      expect(trace).toContain(`third close rejected: ${retirementTimeout}`);
    }
  }
);

function makeChunks(url: string, ...texts: string[]): ContentChunk[] {
  return texts.map(text => ({
    id: stableChunkId(url, ['Article'], text),
    text,
    sectionPath: ['Article'],
    tokens: text.split(' ').length,
    overlapTokens: 0,
  }));
}

describe('Chunk reconciliation', () => {
  const createDuckDb = DuckDBInstance.create.bind(DuckDBInstance);
  let database: DuckDBInstance;
  let provider: EmbeddingProvider;
  let service: EmbeddingIntegrationService;

  beforeEach(async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VECTOR_DB_MODE: 'inline',
      CONCURRENCY: '2',
      SKIP_VSS_INSTALL: '1',
    });
    clearEnvironmentCache();
    database = await createDuckDb(':memory:');
    jest.spyOn(DuckDBInstance, 'create').mockResolvedValue(database);
    provider = {
      embed: async texts => texts.map(() => [0.1, 0.2, 0.3]),
      getModelName: () => 'reconciliation-test',
      getDimension: () => 3,
      close: async () => {},
    };
    service = new EmbeddingIntegrationService(provider);
  });

  afterEach(async () => {
    await closeGlobalPool();
    database.closeSync();
    jest.restoreAllMocks();
    clearEnvironmentCache();
  });

  test('refresh replaces obsolete boundaries and retrieves only the new chunks in document order', async () => {
    await service.storeWithEmbeddings(url, makeChunks(url, 'First and second paragraphs.'));
    await service.storeWithEmbeddings(otherUrl, makeChunks(otherUrl, 'Another page.'));

    await service.storeWithEmbeddings(
      url,
      makeChunks(url, 'First paragraph.', 'Second paragraph.')
    );

    expect((await getAllChunksByUrl(url)).map(chunk => chunk.text)).toEqual([
      'First paragraph.',
      'Second paragraph.',
    ]);
    expect((await getAllChunksByUrl(otherUrl)).map(chunk => chunk.text)).toEqual(['Another page.']);
  });

  test('identical refreshes keep the same chunk count and order across batches', async () => {
    const texts = Array.from({ length: 101 }, (_, index) => `Paragraph ${index + 1}.`);
    const chunks = makeChunks(url, ...texts);

    await service.storeWithEmbeddings(url, chunks);
    const original = await getAllChunksByUrl(url);
    expect(original.map(chunk => chunk.text)).toEqual(texts);

    await service.storeWithEmbeddings(url, chunks);
    expect(await getAllChunksByUrl(url)).toEqual(original);
  });

  test('an overlapping refresh preserves first occurrence order for IDs repeated across batches', async () => {
    const old = makeChunks(url, 'Deleted paragraph.', 'Shared paragraph.', 'Moved paragraph.');
    await service.storeWithEmbeddings(url, old);
    expect((await getAllChunksByUrl(url)).map(chunk => chunk.id)).toEqual(
      old.map(chunk => chunk.id)
    );

    const paragraphs = Array.from({ length: 100 }, (_, index) => `New paragraph ${index}.`);
    const replacement = makeChunks(
      url,
      'Shared paragraph.',
      ...paragraphs,
      'Moved paragraph.',
      'Shared paragraph.',
      paragraphs[0]
    );
    await service.storeWithEmbeddings(url, replacement);

    const indexed = await getAllChunksByUrl(url);
    expect(indexed.map(chunk => chunk.text)).toEqual([
      'Shared paragraph.',
      ...paragraphs,
      'Moved paragraph.',
    ]);
    expect(indexed[0].id).toBe(old[1].id);
    expect(indexed.at(-1)?.id).toBe(old[2].id);
  });

  test('an empty refresh removes all chunks without calling the embedding provider', async () => {
    await service.storeWithEmbeddings(url, makeChunks(url, 'Previous index.'));
    const embed = jest.spyOn(provider, 'embed');

    await service.storeWithEmbeddings(url, []);

    expect(embed).not.toHaveBeenCalled();
    expect(await getAllChunksByUrl(url)).toEqual([]);
  });

  test('a rejected embedding preserves the first index and surfaces the original error', async () => {
    await service.storeWithEmbeddings(url, makeChunks(url, 'Still searchable.'));
    const original = await getAllChunksByUrl(url);
    const failure = new EmbeddingError('API rate limit exceeded', 'http');
    jest.spyOn(provider, 'embed').mockRejectedValueOnce(failure);

    await expect(
      service.storeWithEmbeddings(url, makeChunks(url, 'Replacement text.'))
    ).rejects.toBe(failure);

    expect(await getAllChunksByUrl(url)).toEqual(original);
    expect((await service.searchSimilar(url, 'search', 5)).map(chunk => chunk.text)).toEqual([
      'Still searchable.',
    ]);
  });

  test.each([3, 4])(
    'a failed later insert batch rolls back the refresh with %i-dimensional embeddings',
    async dimension => {
      await service.storeWithEmbeddings(url, makeChunks(url, 'Previous index.'), {
        document: { etag: '"original"' },
      });
      await service.storeWithEmbeddings(otherUrl, makeChunks(otherUrl, 'Another page.'), {
        document: { etag: '"other"' },
      });
      const original = await getAllChunksByUrl(url);
      const other = await getAllChunksByUrl(otherUrl);

      const texts = Array.from({ length: 101 }, (_, index) => `Replacement paragraph ${index}.`);
      const chunks = makeChunks(url, ...texts);
      chunks[100].tokens = Number.NaN;
      jest
        .spyOn(provider, 'embed')
        .mockResolvedValueOnce(texts.map(() => Array(dimension).fill(0.1)));

      // Verify the exact native failure below the adapter, and the bounded
      // diagnostic above it. An unrelated first-batch failure cannot pass.
      const native = jest.spyOn(DuckDBConnection.prototype, 'run');
      await expect(service.storeWithEmbeddings(url, chunks)).rejects.toThrow(
        /^MCP error -32603: Database error: database_failed$/
      );
      const inserts = native.mock.calls.flatMap(([sql], index) =>
        sql.startsWith('INSERT INTO chunks(') ? [native.mock.results[index].value] : []
      );
      expect(inserts).toHaveLength(2);
      await expect(inserts[0]).resolves.toBeDefined();
      await expect(inserts[1]).rejects.toThrow(/out of range/i);

      expect(await getAllChunksByUrl(url)).toEqual(original);
      expect(await getAllChunksByUrl(otherUrl)).toEqual(other);
      expect((await getDocument(url))?.etag).toBe('"original"');
      expect((await getDocument(otherUrl))?.etag).toBe('"other"');
      expect((await service.searchSimilar(url, 'search', 5)).map(chunk => chunk.text)).toEqual([
        'Previous index.',
      ]);
    }
  );

  test('a failed document write rolls back the new chunk set', async () => {
    await service.storeWithEmbeddings(url, makeChunks(url, 'Previous index.'), {
      document: { title: 'Previous title' },
    });
    const run = connection.promisifyRunParams;
    const failure = new Error('Document write failed');
    jest.spyOn(connection, 'promisifyRunParams').mockImplementation((conn, sql, params) => {
      if (sql.includes('INTO documents(')) return Promise.reject(failure);
      return run(conn, sql, params);
    });

    await expect(
      service.storeWithEmbeddings(url, makeChunks(url, 'Replacement text.'), {
        document: { title: 'Replacement title' },
      })
    ).rejects.toBe(failure);

    expect((await getAllChunksByUrl(url)).map(chunk => chunk.text)).toEqual(['Previous index.']);
    expect((await getDocument(url))?.title).toBe('Previous title');
  });

  test('concurrent refreshes commit whole sets and readers see the last committed set', async () => {
    await service.storeWithEmbeddings(url, makeChunks(url, 'Previous index.'));
    const original = await getAllChunksByUrl(url);

    let markBatchWritten!: () => void;
    let resumeFirstRefresh!: () => void;
    const batchWritten = new Promise<void>(resolve => {
      markBatchWritten = resolve;
    });
    const firstCanFinish = new Promise<void>(resolve => {
      resumeFirstRefresh = resolve;
    });
    const texts = Array.from({ length: 101 }, (_, index) => `First refresh paragraph ${index}.`);
    const run = connection.promisifyRunParams;
    jest.spyOn(connection, 'promisifyRunParams').mockImplementation(async (conn, sql, params) => {
      await run(conn, sql, params);
      if (params[3] === texts[0]) {
        markBatchWritten();
        await firstCanFinish;
      }
    });

    const first = service.storeWithEmbeddings(url, makeChunks(url, ...texts));
    const second = batchWritten.then(() =>
      service.storeWithEmbeddings(url, makeChunks(url, 'Second refresh.', 'Final paragraph.'))
    );
    const both = Promise.all([first, second]);
    try {
      await Promise.race([batchWritten, both]);
      expect(await getAllChunksByUrl(url)).toEqual(original);
    } finally {
      resumeFirstRefresh();
      await both;
    }

    expect((await getAllChunksByUrl(url)).map(chunk => chunk.text)).toEqual([
      'Second refresh.',
      'Final paragraph.',
    ]);
  });
});

describe.each(['thread', 'process'])('Chunk reconciliation in %s mode', mode => {
  const statementMs = 2000;
  let directory: string;
  const service = new EmbeddingIntegrationService({
    embed: async texts => texts.map(() => [0.1, 0.2, 0.3]),
    getModelName: () => 'worker-reconciliation-test',
    getDimension: () => 3,
    close: async () => {},
  });

  beforeEach(async () => {
    holdDeadlines();
    directory = await mkdtemp(join(tmpdir(), 'mcp-reconciliation-'));
    jest.replaceProperty(process, 'env', {
      ...process.env,
      DATA_DIR: directory,
      VECTOR_DB_MODE: mode,
      VECTOR_DB_RESTART_ON_CRASH: 'true',
      VECTOR_DB_WORKER_PATH: resolve('src/core/vector/store/worker/db-worker.js'),
      WORKER_INIT_TIMEOUT_MS: '20000',
      REQUEST_TIMEOUT_MS: String(statementMs),
      SKIP_VSS_INSTALL: '1',
    });
    clearEnvironmentCache();
  });

  afterEach(async () => {
    jest.useRealTimers();
    await closeGlobalPool();
    jest.restoreAllMocks();
    clearEnvironmentCache();
    await rm(directory, { recursive: true, force: true });
  });

  test('replaces the old index and rolls back a failed later batch on the real worker', async () => {
    await service.storeWithEmbeddings(url, makeChunks(url, 'Original.'), {
      document: { title: 'Original' },
    });
    const texts = Array.from({ length: 101 }, (_, index) => `Indexed paragraph ${index}.`);
    await service.storeWithEmbeddings(url, makeChunks(url, ...texts), {
      document: { title: 'Indexed', etag: '"indexed"' },
    });
    expect((await getAllChunksByUrl(url)).map(chunk => chunk.text)).toEqual(texts);
    const indexed = await getDocument(url);
    expect(indexed).toMatchObject({ title: 'Indexed', etag: '"indexed"' });

    const badChunks = makeChunks(url, ...texts.map(text => `Replacement for ${text}`));
    badChunks[100].tokens = Number.NaN;
    await expect(
      service.storeWithEmbeddings(url, badChunks, {
        document: { title: 'Rejected' },
      })
    ).rejects.toThrow(/^database_failed$/);
    expect(await getDocument(url)).toEqual(indexed);
    expect((await getAllChunksByUrl(url)).map(chunk => chunk.text)).toEqual(texts);
  });

  test.each(['rollback rejection', 'rollback timeout'])(
    'retires the worker after %s and gives the next lease a clean connection',
    async rollbackFailure => {
      const connect = jest.spyOn(worker, 'connectToWorker');
      await service.storeWithEmbeddings(url, makeChunks(url, 'Original.'), {
        document: { title: 'Original' },
      });
      const oldSession = await worker.connectToWorker();
      const run = connection.promisifyRunParams;
      const failure = new Error('Injected document write failure');
      const documentWrite = jest
        .spyOn(connection, 'promisifyRunParams')
        .mockImplementation((conn, sql, params) => {
          if (sql.includes('INTO documents(')) return Promise.reject(failure);
          return run(conn, sql, params);
        });
      let markRollbackAttempted!: () => void;
      const rollbackAttempted = new Promise<void>(resolve => {
        markRollbackAttempted = resolve;
      });
      connect.mockResolvedValueOnce({
        ...oldSession,
        dbRun: async (sql, params) => {
          if (sql !== 'ROLLBACK') return oldSession.dbRun(sql, params);
          markRollbackAttempted();
          if (rollbackFailure === 'rollback rejection')
            throw new Error('Injected rollback failure');
          return new Promise<void>(() => {});
        },
      });
      process.env.VECTOR_DB_WORKER_PATH = resolve('test/fixtures/delayedWorkerInit.js');

      const write = service.storeWithEmbeddings(
        url,
        makeChunks(url, 'Uncommitted.', 'Also uncommitted.'),
        {
          document: { title: 'Uncommitted' },
        }
      );
      const failed = expect(write).rejects.toBe(failure);
      const nextRead = Promise.race([rollbackAttempted, failed]).then(() => getAllChunksByUrl(url));
      if (rollbackFailure === 'rollback timeout') {
        // Only the unacknowledged rollback should time out, after the reader queues.
        await rollbackAttempted;
        await jest.advanceTimersByTimeAsync(statementMs);
      }
      const [chunks] = await Promise.all([nextRead, failed]);
      expect(chunks.map(chunk => chunk.text)).toEqual(['Original.']);
      expect((await getDocument(url))?.title).toBe('Original');
      await expect(oldSession.dbAll('SELECT 1')).rejects.toThrow('worker terminated');

      documentWrite.mockRestore();
      await service.storeWithEmbeddings(url, makeChunks(url, 'Next committed index.'), {
        document: { title: 'Next committed title' },
      });
      expect((await getAllChunksByUrl(url)).map(chunk => chunk.text)).toEqual([
        'Next committed index.',
      ]);
      expect((await getDocument(url))?.title).toBe('Next committed title');
    }
  );
});
