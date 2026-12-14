import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { clearEnvironmentCache, getDatabasePath } from '../../src/config/environment';
import * as http from '../../src/core/content/httpContentFetcher';
import { fetchAndPersistDocument } from '../../src/core/content/httpFetchAndPersist';
import { getPageText } from '../../src/core/content/pageTextCache';
import { EmbeddingIntegrationService } from '../../src/core/vector/embeddingIntegrationService';
import { HttpEmbeddingProvider } from '../../src/core/vector/providers/httpEmbeddingProvider';
import * as store from '../../src/core/vector/store';
import { promisifyAll } from '../../src/core/vector/store/connection';
import { closeGlobalPool, getPool } from '../../src/core/vector/store/pool';
import { handleReadFromPage } from '../../src/handlers/readFromPage';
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
  return JSON.parse(result.content[0].text);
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
