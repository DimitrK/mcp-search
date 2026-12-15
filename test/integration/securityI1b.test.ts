import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mcpServer } from '../../src/mcp/mcpServer';
import { clearEnvironmentCache } from '../../src/config/environment';
import { withCall, scope } from '../../src/core/security/budget';
import { invalidateContinuations } from '../../src/core/security/continuations';
import * as addresses from '../../src/core/security/publicHttpUrl';
import { handleReadFromPage } from '../../src/handlers/readFromPage';
import { createChildLogger } from '../../src/utils/logger';
import { authorizeEndpoints } from '../../src/core/security/policy';
import { closeGlobalPool } from '../../src/core/vector/store/pool';

const original = process.env;
const client = new Client({ name: 'continuation', version: '1' });
let url: string, server: Server, hits: number;
const log = createChildLogger('test');
const compressed = gzipSync(
  '<article><p>' + 'A long document 📚 με κείμενο. '.repeat(450) + 'finalNeedle</p></article>'
);
beforeAll(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(a);
  await client.connect(b);
  server = createServer((req, res) => {
    hits++;
    if (req.url === '/anchor' || req.url === '/single') {
      const href = hits === 1 ? 'before' : 'after';
      const text = 'alpha beta '.repeat(60);
      return res
        .writeHead(200, { 'content-type': 'text/html' })
        .end(`<article><p>${text}<a href="/${href}">link</a></p></article>`);
    }
    if (req.url === '/gone') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end(compressed);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const check = addresses.assertPublicHttpUrl;
  jest
    .spyOn(addresses, 'assertPublicHttpUrl')
    .mockImplementation(value => (new URL(value).origin === url ? value : check(value)));
});
afterAll(async () => {
  await client.close();
  server.closeAllConnections();
  server.close();
  jest.restoreAllMocks();
  process.env = original;
  clearEnvironmentCache();
});
beforeEach(() => {
  hits = 0;
  process.env = {
    ...original,
    DEPLOYMENT_CLASSIFICATION: 'public',
    INPUT_CLASSIFICATION: 'public',
    DOCUMENT_CLASSIFICATION: 'public',
    ALLOW_RETENTION: 'true',
    ALLOW_EMBEDDING_DISCLOSURE: 'false',
  };
  clearEnvironmentCache();
});
async function call(args: Record<string, unknown>) {
  const result = await client.callTool({ name: 'web.readFromPage', arguments: args });
  const data = JSON.parse((result.content as { text: string }[])[0].text);
  expect(data).toEqual(result.structuredContent);
  expect(data.security.origin).toBe('untrusted_web');
  expect(data.notice).toContain('Untrusted');
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8000);
  return data;
}
test('compressed below both transport ceilings continues from a cursor alone', async () => {
  let page = await call({ url });
  expect(page.delivery).toMatchObject({
    outcome: 'truncated',
    conditions: ['more_available'],
    recovery: 'continue',
    cursor: expect.any(String),
  });
  let text = '',
    pages = 0;
  for (;;) {
    const chunks = page.payload.queries[0].results;
    expect(chunks.length).toBeGreaterThan(0);
    for (const chunk of chunks) {
      expect(chunk.sourceId).toBe(page.payload.sourceId);
      expect(chunk.text).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/);
      text += chunk.text;
    }
    if (!page.delivery.cursor) break;
    expect(++pages).toBeLessThan(30);
    page = await call({ cursor: page.delivery.cursor });
  }
  expect(text).toContain('finalNeedle');
  expect(page.delivery.outcome).toBe('complete');
  expect(hits).toBe(1);
});
test('tampering does not trigger a fallback fetch', async () => {
  const { cursor } = (await call({ url })).delivery;
  const bad = (cursor[0] === 'x' ? 'y' : 'x') + cursor.slice(1);
  expect((await call({ cursor: bad })).error.code).toBe('invalid_cursor');
  expect(hits).toBe(1);
});
test('cursor plus a new URL is rejected before fetching', async () => {
  const { cursor } = (await call({ url })).delivery;
  expect(await call({ cursor, url: url + '/other' })).toMatchObject({
    payload: null,
    error: { code: 'invalid_cursor' },
  });
  expect(hits).toBe(1);
});
test('stale cursor retrieves nothing after a replacement', async () => {
  const { cursor } = (await call({ url })).delivery;
  invalidateContinuations(url, 'different-hash');
  expect(await call({ cursor })).toMatchObject({
    payload: null,
    error: { code: 'cursor_stale', recovery: 'narrow_request' },
  });
  expect(hits).toBe(1);
});
test('revoked cursor retrieves nothing', async () => {
  const { cursor } = (await call({ url })).delivery;
  invalidateContinuations(url);
  expect(await call({ cursor })).toMatchObject({
    payload: null,
    error: { code: 'cursor_revoked', recovery: 'none' },
  });
  expect(hits).toBe(1);
});
test('policy forbidding retention reports continuation unavailable', async () => {
  process.env.ALLOW_RETENTION = 'false';
  const { delivery } = await call({ url });
  expect(delivery).toMatchObject({ outcome: 'truncated', reason: 'continuation_unavailable' });
  expect(delivery.cursor).toBeUndefined();
  expect(delivery.conditions ?? []).not.toContain('more_available');
});
test('ranked replay preserves query and charges page and output again', async () => {
  const result = await handleReadFromPage({ url, query: 'document' }, log);
  const cursor = result.structuredContent.delivery.cursor;
  expect(cursor).toBeDefined();
  await withCall(async () => {
    const b = scope().budget;
    const first = await handleReadFromPage({ cursor }, log);
    const used = { ...b.used };
    expect(first.structuredContent.payload).toMatchObject({ queries: [{ query: 'document' }] });
    expect(used.pages).toBe(1);
    expect(used.resultBytes).toBeGreaterThan(0);
    expect(used.resultTokens).toBe(Math.ceil(used.resultBytes / 4));
    expect(used.evidenceTokens).toBeGreaterThan(0);
    expect(used.envelopeBytes).toBeGreaterThan(0);
    const next = await handleReadFromPage({ cursor }, log);
    expect(next.structuredContent).toEqual(first.structuredContent);
    for (const k of [
      'pages',
      'resultBytes',
      'resultTokens',
      'envelopeBytes',
      'evidenceTokens',
    ] as const)
      expect(b.used[k]).toBe(2 * used[k]);
  });
  expect(hits).toBe(1);
});
test('confidential source withheld before lexical fallback', async () => {
  process.env.DOCUMENT_CLASSIFICATION = 'confidential';
  const data = await call({ url, query: 'document' });
  expect(data.delivery.conditions).toEqual(['withheld']);
  expect(data.payload).toBeNull();
  expect(hits).toBe(0);
});
test('HTTP failure is source_unavailable', async () => {
  expect((await call({ url: url + '/gone' })).delivery.conditions).toEqual(['source_unavailable']);
});
test('only an eligible miss is no_relevant_content', async () => {
  const data = await call({ url, query: 'notInThisFixture' });
  expect(data.retrieval).toMatchObject({
    method: 'lexical',
    lexicalCoverage: 'complete',
    semanticCoverage: 'not_run',
  });
  expect(data.payload.queries).toEqual([
    {
      query: 'notInThisFixture',
      outcome: 'no_match',
      method: 'lexical',
      results: [],
      note: 'no_match',
      warnings: ['embedding_unavailable'],
    },
  ]);
  expect(data.delivery.conditions ?? []).not.toContain('no_relevant_content');
});
test('zero semantic coverage coexists with full lexical retrieval', async () => {
  process.env.ALLOW_EMBEDDING_DISCLOSURE = 'true';
  process.env.EMBEDDING_SERVER_URL = 'http://127.0.0.1:23321';
  process.env.MAX_EMBEDDING_INPUTS = '1';
  await authorizeEndpoints();
  const data = await call({ url, query: 'finalNeedle' });
  expect(data.delivery.conditions ?? []).not.toContain('semantic_coverage_partial');
  expect(data.payload.note ?? '').not.toContain('semantic_coverage_partial');
  expect(data.retrieval).toMatchObject({
    method: 'lexical',
    lexicalCoverage: 'complete',
    semanticCoverage: 'failed',
    error: { code: 'embedding_unavailable' },
    embeddedChunks: 0,
  });
  expect(data.retrieval.totalChunks).toBeGreaterThan(1);
  expect(data.payload.queries[0].results[0].text).toContain('finalNeedle');
});
test('partial semantic coverage coexists with full lexical retrieval', async () => {
  const dataDir = await mkdtemp(join(process.env.MCP_TEST_DATABASE_ROOT!, 'partial-'));
  let submissions = 0;
  const provider = createServer((_req, res) => {
    if (++submissions > 1) return res.writeHead(400).end('{}');
    res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    process.env.DATA_DIR = dataDir;
    process.env.VECTOR_DB_MODE = 'inline';
    process.env.ALLOW_EMBEDDING_DISCLOSURE = 'true';
    process.env.EMBEDDING_SERVER_URL =
      'http://127.0.0.1:' + (provider.address() as AddressInfo).port;
    process.env.EMBEDDING_BATCH_SIZE = '1';
    await authorizeEndpoints();
    const data = await call({ url, query: 'finalNeedle' });
    expect(data.delivery.conditions).toContain('semantic_coverage_partial');
    expect(data.payload.note).toContain('semantic_coverage_partial');
    expect(data.retrieval).toMatchObject({
      method: 'lexical',
      lexicalCoverage: 'complete',
      semanticCoverage: 'partial',
      embeddedChunks: 1,
    });
    expect(data.retrieval.totalChunks).toBeGreaterThan(1);
    expect(data.payload.queries[0].results[0].text).toContain('finalNeedle');
  } finally {
    provider.closeAllConnections();
    provider.close();
    await closeGlobalPool();
    await rm(dataDir, { recursive: true, force: true });
  }
});
test.each([0, 100])('purge during progress %i prevents late issuance', async progress => {
  const result = await handleReadFromPage({ url }, log, {
    async sendProgress(n) {
      if (n === progress) invalidateContinuations(url + '#alias');
    },
  });
  expect(result.structuredContent.delivery).toMatchObject({
    outcome: 'truncated',
    reason: 'continuation_unavailable',
  });
  expect(result.structuredContent.delivery.cursor).toBeUndefined();
  expect((await call({ url })).delivery.cursor).toBeDefined();
});
test('href-only replacement invalidates the old Markdown chain', async () => {
  process.env.MAX_EVIDENCE_TOKENS = '100';
  const input = { url: url + '/anchor', forceRefresh: true };
  const old = await call(input);
  const fresh = await call(input);
  expect(
    (await call({ cursor: fresh.delivery.cursor })).payload.queries[0].results[0].text
  ).toContain('/after');
  expect(await call({ cursor: old.delivery.cursor })).toMatchObject({
    payload: null,
    error: { code: 'cursor_stale' },
  });
});
test('two query occurrences of one extracted chunk resume under MAX_CHUNKS one', async () => {
  process.env.MAX_CHUNKS = '1';
  process.env.MAX_EVIDENCE_TOKENS = '100';
  const first = await call({ url: url + '/single', query: ['alpha', 'beta'] });
  expect(first.delivery.conditions).toContain('more_available');
  const next = await call({ cursor: first.delivery.cursor });
  expect(next.error).toBeUndefined();
  expect(next.payload.queries[0].results[0].text).toBeTruthy();
  expect(hits).toBe(1);
});

async function searchFixture(enableSimilaritySearch: boolean) {
  const provider = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        items: [1, 2, 3].map(i => ({
          title: 'Result',
          link: url + '/doc' + i,
          snippet: 'evidence',
        })),
      })
    );
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    process.env.ALLOW_SEARCH_DISCLOSURE = 'true';
    process.env.SEARCH_PROVIDER_URL =
      'http://127.0.0.1:' + (provider.address() as AddressInfo).port;
    await authorizeEndpoints();
    expect((await client.listTools()).tools.map(t => t.name)).toContain('web.search');
    const result = await client.callTool({
      name: 'web.search',
      arguments: {
        query: 'absent',
        enableSimilaritySearch,
      },
    });
    const body = JSON.parse((result.content as { text: string }[])[0].text);
    expect(body).toEqual(result.structuredContent);
    return body;
  } finally {
    provider.closeAllConnections();
    provider.close();
  }
}
test('local page exhaustion is partial retrieval without source unavailability', async () => {
  process.env.MAX_PAGES = '1';
  const body = await searchFixture(true);
  expect(hits).toBe(1);
  expect(
    body.payload.queries[0].result.items
      .slice(1)
      .map((i: { error: { code: string } }) => i.error.code)
  ).toEqual(['limit_exceeded', 'limit_exceeded']);
  expect(body.delivery.outcome).toBe('partial_return');
  expect(body.delivery.conditions ?? []).not.toContain('source_unavailable');
});
test('advertised provider-only search stays available for confidential documents', async () => {
  process.env.DOCUMENT_CLASSIFICATION = 'confidential';
  const body = await searchFixture(false);
  expect(body.error).toBeUndefined();
  expect(body.payload.queries[0].result.items).toHaveLength(3);
  expect(body.security.classification).toBe('public');
  expect(body.delivery.outcome).toBe('complete');
  expect(hits).toBe(0);
});
test('confidential enrichment is withheld without fetching the document', async () => {
  process.env.DOCUMENT_CLASSIFICATION = 'confidential';
  const body = await searchFixture(true);
  expect(body.payload.queries[0].result.items).toHaveLength(3);
  expect(body.payload.queries[0].result.items[0].error.code).toBe('disclosure_denied');
  expect(body.delivery.conditions).toContain('withheld');
  expect(hits).toBe(0);
});
