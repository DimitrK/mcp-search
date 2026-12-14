import { EmbeddingIntegrationService } from '../../src/core/vector/embeddingIntegrationService';
import { HttpEmbeddingProvider } from '../../src/core/vector/providers/httpEmbeddingProvider';
import { SimilaritySearchManager } from '../../src/core/similarity/similaritySearchManager';
import { replaceChunksForUrl } from '../../src/core/vector/store';
import { closeGlobalPool } from '../../src/core/vector/store/pool';
import { markQuarantined } from '../../src/core/security/persistence';
import { sha256Hex } from '../../src/utils/contentHash';
import { guardDelivery } from '../../src/transport/deliveryGuard';
import { handleReadFromPage } from '../../src/handlers/readFromPage';
import { GoogleClient } from '../../src/core/search/googleClient';
import { serviceRequest } from '../../src/core/security/fetchGuard';
import { withCall } from '../../src/core/security/budget';
import * as documents from '../../src/core/vector/store/documents';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium, type Browser, type Route, type WebSocketRoute } from 'playwright';
import { clearEnvironmentCache } from '../../src/config/environment';
import { fetchUrl } from '../../src/core/content/httpContentFetcher';
import { fetchAndPersistDocument } from '../../src/core/content/httpFetchAndPersist';
import { renderSpa } from '../../src/core/content/extractors/spaExtractor';
import { CredentialDetectedError } from '../../src/core/errors';
import * as addresses from '../../src/core/security/publicHttpUrl';
import { authorizeEndpoints } from '../../src/core/security/policy';
import { probeBrowser } from '../../src/core/security/capabilities';
import { handleScreenshot } from '../../src/handlers/screenshot';
import { handleWebSearch } from '../../src/handlers/webSearch';
import { createLogger } from '../../src/utils/logger';

jest.mock('playwright', () => ({ chromium: { launch: jest.fn() } }));
const original = process.env;
const credential = 'AKIA' + '1BCD'.repeat(4);
const marker = 'syntheticRequestMarker';
const query = marker + ' ' + credential;
const submissions: string[][] = [];
const denial = { code: 'credential_detected', recovery: 'none' };
const paths: string[] = [];
const servers: Server[] = [];
let origin: string;
let service: string;
let directory: string;
let links: string[];
let logs: string;
const logger = createLogger({
  write(line) {
    logs += line;
  },
});
async function listen(handler: import('node:http').RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

beforeEach(async () => {
  logs = '';
  paths.length = 0;
  submissions.length = 0;
  links = [];
  directory = await mkdtemp(join(tmpdir(), 'i2b-'));
  origin = await listen((req, res) => {
    paths.push(req.url!);
    if (req.url === '/redirect')
      return res.writeHead(302, { location: '/blocked?k=' + credential }).end();
    if (req.headers['if-none-match'] === 'v1') return res.writeHead(304).end();
    if (req.url === '/shell') return res.end('<div id="root"></div>');
    res.end(
      '<article><p>' +
        'Local research remains available when indexing is disabled. '.repeat(
          req.url === '/literal' ? 12 : 2
        ) +
        'needle ' +
        credential.replace('A', '&#65;') +
        '</p></article>'
    );
  });
  service = await listen(async (req, res) => {
    paths.push(req.url!.split('?')[0]);
    if (req.url === '/v1/embeddings') {
      let body = '';
      for await (const part of req) body += part;
      submissions.push(JSON.parse(body).input);
      return res.writeHead(400).end(JSON.stringify({ error: { message: 'reflected ' + body } }));
    }
    const q = new URL(req.url!, service).searchParams.get('q');
    if (q) submissions.push([q]);
    if (!links.length)
      return res.writeHead(400).end(JSON.stringify({ error: { message: 'reflected ' + q } }));
    res.end(
      JSON.stringify({
        items: links.map(link => ({
          title: 'Result',
          link,
          embeddingError: { recovery: 'use_alternative' },
        })),
      })
    );
  });
  process.env = {
    ...original,
    VECTOR_DB_MODE: 'inline',
    DATA_DIR: directory,
    DEPLOYMENT_CLASSIFICATION: 'public',
    INPUT_CLASSIFICATION: 'public',
    DOCUMENT_CLASSIFICATION: 'public',
    ALLOW_SEARCH_DISCLOSURE: 'true',
    ALLOW_RETENTION: 'true',
    ALLOW_EMBEDDING_DISCLOSURE: 'true',
    SEARCH_PROVIDER_URL: service + '/search',
    EMBEDDING_SERVER_URL: service,
    EMBEDDING_BATCH_SIZE: '1',
    OUTBOUND_INSPECTION_MODE: 'enforce',
  };
  clearEnvironmentCache();
  await authorizeEndpoints();
  const validate = addresses.assertPublicHttpUrl;
  jest
    .spyOn(addresses, 'assertPublicHttpUrl')
    .mockImplementation(value =>
      new URL(value).origin === origin ? new URL(value).href : validate(value)
    );
  jest.mocked(chromium.launch).mockReset();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await closeGlobalPool();
  process.env = original;
  clearEnvironmentCache();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  await rm(directory, { force: true, recursive: true });
  expect(logs).not.toContain(credential);
  expect(logs).not.toContain(marker);
  expect(logs).not.toContain('reflected');
  expect(logs).not.toContain(origin);
  expect(logs).not.toContain(original.SEARCH_ENGINE_API_KEY);
});

function expectDenial(result: unknown) {
  expect(result).toMatchObject({ isError: true, structuredContent: { error: denial } });
  expect(JSON.stringify(result)).not.toContain(credential);
}

test('direct initial URL, persistence, redirect and both revalidation headers are inspected', async () => {
  const url = origin + '/?key=%41' + credential.slice(1);
  await expect(fetchUrl(url)).rejects.toThrow(CredentialDetectedError);
  await expect(fetchAndPersistDocument(url)).rejects.toThrow(CredentialDetectedError);
  await expect(fetchUrl(origin, { etag: credential })).rejects.toThrow(CredentialDetectedError);
  await expect(fetchUrl(origin, { lastModified: credential })).rejects.toThrow(
    CredentialDetectedError
  );
  await expect(fetchUrl(origin + '/redirect')).rejects.toThrow(CredentialDetectedError);
  expect(paths).toEqual(['/redirect']);
});

// Exercise the actual context callbacks and HTTP transport without requiring
// a locally installed, sandbox-capable Chromium in CI.
async function browser(onRequest: () => Promise<void>) {
  let route!: (request: Route) => Promise<void>;
  let socket!: (request: WebSocketRoute) => Promise<void>;
  const context = {
    on: jest.fn(),
    addInitScript: jest.fn(),
    route: async (_: string, fn: typeof route) => {
      route = fn;
    },
    routeWebSocket: async (_: string, fn: typeof socket) => {
      socket = fn;
    },
    newPage: async () => ({ goto: onRequest, setContent: onRequest }),
  };
  jest.mocked(chromium.launch).mockResolvedValue({
    newPage: async () => ({
      goto: jest.fn(),
      url: () => 'chrome://sandbox/',
      close: jest.fn(),
      locator: () => ({
        innerText: async () =>
          'Seccomp-BPF sandbox Yes\nPID namespaces Yes\nYou are adequately sandboxed.',
      }),
    }),
    newContext: async () => context,
    close: async () => {},
  } as unknown as Browser);
  await probeBrowser();
  jest.mocked(chromium.launch).mockClear();
  const abort = jest.fn().mockResolvedValue(undefined);
  const close = jest.fn().mockResolvedValue(undefined);
  const connectToServer = jest.fn();
  const forward = jest.fn();
  const send = (
    path: string,
    headers: Record<string, string> = {},
    method = 'GET',
    navigation = false
  ) =>
    route({
      request: () => ({
        url: () => origin + path,
        method: () => method,
        headers: () => headers,
        postData: () => credential,
        isNavigationRequest: () => navigation,
        frame: () => ({ parentFrame: () => null }),
      }),
      continue: forward,
      fulfill: forward,
      abort,
    } as unknown as Route);
  const ws = (suffix = '') =>
    socket({
      url: () => 'wss://example.test/' + suffix,
      close,
      connectToServer,
    } as unknown as WebSocketRoute);
  return { send, ws, abort, close, connectToServer, forward };
}

test('a screenshot fragment is inspected before browser launch', async () => {
  await browser(async () => {});
  expectDenial(await handleScreenshot({ url: origin + '/#' + credential }, logger));
  expect(chromium.launch).not.toHaveBeenCalled();
  expect(paths).toEqual([]);
});

test.each(['accept', 'user-agent'])(
  'screenshot inspects forwarded %s and a later WebSocket cannot mask the denial',
  async header => {
    const b = await browser(async () => {
      await b.send('/asset', { [header]: credential });
      await b.ws();
    });
    expectDenial(await handleScreenshot({ url: origin + '/' }, logger));
    expect(b.abort).toHaveBeenCalled();
    expect(b.close).toHaveBeenCalled();
    expect(b.connectToServer).not.toHaveBeenCalled();
    expect(b.forward).not.toHaveBeenCalled();
    expect(paths).toEqual([]);
  }
);

test('screenshot refuses POST bodies and WebSocket frames even with observation only', async () => {
  process.env.OUTBOUND_INSPECTION_MODE = 'observe';
  clearEnvironmentCache();
  const b = await browser(async () => {
    await b.send('/post', {}, 'POST');
    await b.ws(credential);
  });
  expect(await handleScreenshot({ url: origin + '/' }, logger)).toMatchObject({
    structuredContent: { error: { code: 'blocked_address' } },
  });
  expect(b.abort).toHaveBeenCalled();
  expect(b.close).toHaveBeenCalled();
  expect(b.connectToServer).not.toHaveBeenCalled();
  expect(b.forward).not.toHaveBeenCalled();
  expect(paths).toEqual([]);
});

test.each(['screenshot', 'spa'])(
  '%s inspects a navigation redirect before the second hop',
  async tool => {
    const b = await browser(() => b.send('/redirect', {}, 'GET', true));
    const url = origin + '/redirect';
    if (tool === 'screenshot') expectDenial(await handleScreenshot({ url }, logger));
    else await expect(renderSpa('', { url }, 0)).rejects.toThrow(CredentialDetectedError);
    expect(paths).toEqual(['/redirect']);
  }
);

test('SPA setContent inspects subresources', async () => {
  const b = await browser(() => b.send('/asset?key=' + credential));
  await expect(renderSpa('', { url: origin + '/' }, 1000)).rejects.toThrow(CredentialDetectedError);
  expect(paths).toEqual([]);
});

test('SPA enrichment preserves the credential denial through the extraction worker', async () => {
  const b = await browser(() => b.ws(credential));
  links = [origin + '/shell'];
  const result = await handleWebSearch({ query: 'needle', minimal: true }, logger);
  expect(JSON.parse(result.content[0].text).queries[0].result.items[0].error).toEqual(denial);
  expect(b.close).toHaveBeenCalled();
  expect(b.connectToServer).not.toHaveBeenCalled();
  expect(paths).toEqual(['/search', '/shell']);
});

test('late search credential stops the whole batch and arguments cannot disable enforcement', async () => {
  expectDenial(
    await handleWebSearch(
      { query: ['safe', query], OUTBOUND_INSPECTION_MODE: 'observe', mode: 'observe' },
      logger
    )
  );
  const provider = new GoogleClient(
    original.SEARCH_ENGINE_API_KEY!,
    original.GOOGLE_SEARCH_ENGINE_ID!,
    logger
  );
  await expect(provider.search(['safe', query])).rejects.toThrow(CredentialDetectedError);
  expect(paths).toEqual([]);
});

test.each(['url', 'query'])('read %s is inspected before lookup or fetch', async field => {
  const lookup = jest.spyOn(documents, 'getDocument');
  const url = origin + (field === 'url' ? '/?utm_source=%41' + credential.slice(1) : '/');
  expectDenial(
    await handleReadFromPage({ url, query: field === 'query' ? ['safe', query] : 'safe' }, logger)
  );
  expect(lookup).not.toHaveBeenCalled();
  expect(paths).toEqual([]);
});

test('literal credentials can use an eligible snapshot but cannot initiate a fetch or refresh', async () => {
  const url = origin + '/literal';
  const find = { pattern: credential };
  expectDenial(await handleReadFromPage({ url, find }, logger));
  expect(paths).toEqual([]);
  const first = await handleReadFromPage({ url, find: { pattern: 'needle' } }, logger);
  expect(JSON.parse(first.content[0].text).matches).toHaveLength(1);
  const local = await handleReadFromPage({ url, find }, logger);
  expect(JSON.parse(local.content[0].text).matches).toHaveLength(1);
  expectDenial(await handleReadFromPage({ url, find, forceRefresh: true }, logger));
  expect(paths).toEqual(['/literal']);
});

test('observation transmits the unchanged search query and sanitizes provider diagnostics', async () => {
  delete process.env.OUTBOUND_INSPECTION_MODE;
  clearEnvironmentCache();
  await authorizeEndpoints();
  await handleWebSearch({ query, mode: 'enforce' }, logger);
  expect(submissions).toEqual([[query]]);
  expect(logs).toContain('"counts":{"aws_access_key":1}');
});

test.each(['google', 'tavily'] as const)(
  'direct %s transport inspects the parsed query',
  async provider => {
    process.env.SEARCH_PROVIDER = provider;
    clearEnvironmentCache();
    await authorizeEndpoints();
    const params = new URLSearchParams({
      q: query,
      key: original.SEARCH_ENGINE_API_KEY!,
      cx: original.GOOGLE_SEARCH_ENGINE_ID!,
      num: '1',
    });
    await expect(
      withCall(() =>
        provider === 'google'
          ? serviceRequest(
              'https://www.googleapis.com/customsearch/v1?' + params,
              { method: 'GET' },
              provider
            )
          : serviceRequest(
              'https://api.tavily.com/search',
              {
                method: 'POST',
                body: JSON.stringify({
                  query,
                  topic: 'general',
                  search_depth: 'basic',
                  max_results: 1,
                }),
              },
              provider
            )
      )
    ).rejects.toThrow(CredentialDetectedError);
    expect(paths).toEqual([]);
  }
);

function embedder() {
  return new HttpEmbeddingProvider({
    type: 'http',
    serverUrl: service,
    apiKey: original.EMBEDDING_SERVER_API_KEY!,
    modelName: original.EMBEDDING_MODEL_NAME!,
    batchSize: 1,
  });
}

const chunks = ['safe', query].map((text, index) => ({
  id: String(index),
  text,
  tokens: 10,
  sectionPath: [],
  overlapTokens: 0,
}));
async function seed(url: string, partial = false) {
  await replaceChunksForUrl(
    url,
    chunks.map((chunk, i) => ({ ...chunk, embedding: partial && i === 1 ? null : [1, 0] })),
    {
      document: { content_hash: sha256Hex('fixture'), etag: 'v1' },
      embeddingConfig: { modelName: original.EMBEDDING_MODEL_NAME!, dimension: 2 },
    }
  );
}

test('retained chunks and direct queries stop before the provider, including a late chunk', async () => {
  const provider = embedder();
  const integration = new EmbeddingIntegrationService(provider);
  const embed = jest.spyOn(provider, 'embed');
  await expect(integration.storeWithEmbeddings(origin, chunks)).rejects.toThrow(
    CredentialDetectedError
  );
  await expect(integration.searchSimilar(origin, query, 1)).rejects.toThrow(
    CredentialDetectedError
  );
  expect(embed).not.toHaveBeenCalled();
  expect(paths).toEqual([]);
});

test('direct HTTP provider preflights every batch and the transport checks parsed inputs', async () => {
  await expect(embedder().embed(['safe', query])).rejects.toThrow(CredentialDetectedError);
  await expect(
    withCall(() =>
      serviceRequest(
        service + '/v1/embeddings',
        {
          method: 'POST',
          body: JSON.stringify({ input: [query], model: original.EMBEDDING_MODEL_NAME }),
        },
        'embedding'
      )
    )
  ).rejects.toThrow(CredentialDetectedError);
  expect(paths).toEqual([]);
});

test.each([true, false])(
  'standalone single and mixed queries preserve the denial before dispatch (partial %s)',
  async partial => {
    await seed(origin, partial);
    const manager = (await SimilaritySearchManager.create(logger))!;
    const embed = jest.spyOn(HttpEmbeddingProvider.prototype, 'embed');
    await expect(manager.searchSimilar(origin, query, 1)).rejects.toThrow(CredentialDetectedError);
    await expect(manager.searchMultiple(['safe', query], origin, 1)).rejects.toThrow(
      CredentialDetectedError
    );
    expect(embed).not.toHaveBeenCalled();
    embed.mockRejectedValue(new CredentialDetectedError());
    await expect(manager.searchMultiple(['safe'], origin, 1)).rejects.toThrow(
      CredentialDetectedError
    );
    expect(embed).toHaveBeenCalled();
    await manager.close();
    expect(paths).toEqual([]);
  }
);

test.each([
  { retain: 'true', input: undefined },
  { retain: 'true', input: 'needle' },
  { retain: 'false', input: 'needle' },
  { retain: 'false', input: ['needle', 'missing'] },
])(
  'decoded chunks stay local when embedding is denied $retain $input',
  async ({ retain, input }) => {
    process.env.ALLOW_RETENTION = retain;
    clearEnvironmentCache();
    await authorizeEndpoints();
    const embed = jest.spyOn(HttpEmbeddingProvider.prototype, 'embed');
    const result = await handleReadFromPage({ url: origin + '/article', query: input }, logger);
    const page = JSON.parse(result.content[0].text);
    expect(page.embeddingError).toEqual(denial);
    expect(page.note).toBeUndefined();
    expect(page.retrieval.semanticCoverage).toBe('none');
    expect(result.content[0].text).not.toContain('embedding_unavailable');
    expect(page.queries[0].results).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining(credential) })
    );
    if (input) expect(page.queries[0].outcome).toBe('lexical_match');
    expect(embed).not.toHaveBeenCalled();
    expect(paths).toEqual(['/article']);
  }
);

test('enrichment reports the blocked link and preserves an independently permitted lexical result', async () => {
  links = [origin + '/unsafe?k=' + credential, origin + '/article'];
  const result = await handleWebSearch({ query: 'needle', minimal: true }, logger);
  const items = JSON.parse(result.content[0].text).queries[0].result.items;
  expect(items[0].error).toEqual(denial);
  expect(items[0]).not.toHaveProperty('embeddingError');
  expect(items[1].embeddingError).toEqual(denial);
  expect(items[1].inPageMatchingReferences.relevantChunks[0].text).toContain('needle');
  expect(paths).toEqual(['/search', '/article']);
});

test('304 delivery claim cannot authorize embedding cached rows or a quarantined source', async () => {
  const url = origin + '/cached';
  await seed(url);
  const result = await handleReadFromPage({ url }, logger);
  const page = JSON.parse(result.content[0].text);
  expect(page.retrieval.semanticCoverage).toBe('full');
  const rows = page.queries[0].results;
  const integration = new EmbeddingIntegrationService(embedder());
  await expect(
    integration.storeWithEmbeddings(
      url,
      rows.map((row: { text: string }, i: number) => ({ ...chunks[i], text: row.text }))
    )
  ).rejects.toThrow(CredentialDetectedError);
  expect(guardDelivery(result, () => ({ failed: true }))).toMatchObject({
    toJSON: expect.any(Function),
  });
  markQuarantined(url);
  await expect(integration.storeWithEmbeddings(url, [chunks[0]])).rejects.toThrow(
    'disclosure_denied'
  );
  expect(paths).toEqual(['/cached']);
});

test('observation sends the actual extracted chunk and standalone query unchanged on HTTP failure', async () => {
  delete process.env.OUTBOUND_INSPECTION_MODE;
  clearEnvironmentCache();
  await authorizeEndpoints();
  const url = origin + '/article';
  const page = JSON.parse((await handleReadFromPage({ url }, logger)).content[0].text);
  expect(page.warnings).toContain('embedding_unavailable');
  expect(page.embeddingError).toBeUndefined();
  expect(submissions[0]).toEqual(
    page.queries[0].results.map((chunk: { text: string }) => chunk.text)
  );
  expect(submissions[0][0]).toContain(credential);
  await seed(url);
  const manager = (await SimilaritySearchManager.create(logger))!;
  await manager.searchMultiple([query], url, 1);
  await manager.close();
  expect(submissions[1]).toEqual([query]);
  expect(logs).toContain('outbound_inspection');
});
