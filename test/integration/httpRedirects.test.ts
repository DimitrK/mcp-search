import { runTool, failure } from '../../src/mcp/results/publish';
import dns from 'node:dns';
import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo, LookupFunction } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { fetchUrl } from '../../src/core/content/httpContentFetcher';

import * as addresses from '../../src/core/security/publicHttpUrl';
import { TimeoutError } from '../../src/mcp/errors';

const servers: Server[] = [];
const allowedOrigins = new Set<string>();

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  allowedOrigins.add(origin);
  return origin;
}

beforeEach(() => {
  // Permit only the local fixture origins. All other targets use the real guard.
  const validate = addresses.assertPublicHttpUrl;
  jest
    .spyOn(addresses, 'assertPublicHttpUrl')
    .mockImplementation(value =>
      allowedOrigins.has(new URL(value).origin) ? value : validate(value)
    );
});

afterEach(async () => {
  jest.restoreAllMocks();
  allowedOrigins.clear();
  await Promise.all(
    servers.splice(0).map(async server => {
      try {
        // Let the server observe the client disconnect and any reconnect after an abort.
        const connections = promisify(server.getConnections.bind(server));
        const deadline = Date.now() + 500;
        let open: number;
        do {
          await delay(25);
          open = await connections();
        } while (open > 0 && Date.now() < deadline);
        expect(open).toBe(0);
      } finally {
        server.close();
        server.closeAllConnections();
        await once(server, 'close');
      }
    })
  );
});

test('301 resolves a root-relative Location and decodes the final gzip body', async () => {
  const paths: string[] = [];
  const origin = await serve((req, res) => {
    paths.push(req.url!);
    if (req.url === '/text-splitter') {
      res.writeHead(301, { location: '/text-splitter/latest/text_splitter/' }).end('moved');
    } else {
      res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync('reached'));
    }
  });

  await expect(fetchUrl(`${origin}/text-splitter`)).resolves.toMatchObject({
    statusCode: 200,
    bodyText: 'reached',
  });
  expect(paths).toEqual(['/text-splitter', '/text-splitter/latest/text_splitter/']);
});

test('302 follows an absolute same-origin URL without waiting for the redirect body', async () => {
  const paths: string[] = [];
  const origin = await serve((req, res) => {
    paths.push(req.url!);
    if (req.url === '/start') {
      res.writeHead(302, { location: `${origin}/page?q=1#heading` });
      res.write('unused redirect body');
    } else {
      res.end('reached');
    }
  });

  await expect(fetchUrl(`${origin}/start`, { timeoutMs: 1000 })).resolves.toMatchObject({
    statusCode: 200,
    bodyText: 'reached',
  });
  expect(paths).toEqual(['/start', '/page?q=1']);
});

test('302 requests the absolute target on the second server', async () => {
  const targetPaths: string[] = [];
  const target = await serve((req, res) => {
    targetPaths.push(req.url!);
    res.end('second server');
  });
  const origin = await serve((req, res) => {
    if (req.url === '/start') res.writeHead(302, { location: `${target}/page` });
    res.end('first server');
  });

  await expect(fetchUrl(`${origin}/start`)).resolves.toMatchObject({
    bodyText: 'second server',
  });
  expect(targetPaths).toEqual(['/page']);
});

test('an A-B loop stops after exactly three redirects', async () => {
  const paths: string[] = [];
  const origin = await serve((req, res) => {
    paths.push(req.url!);
    if (req.url === '/a') res.writeHead(302, { location: `${origin}/b` });
    else res.writeHead(302, { location: `${origin}/a` });
    res.end();
  });

  await expect(fetchUrl(`${origin}/a`)).rejects.toThrow(/too many redirects.*3/i);
  expect(paths).toEqual(['/a', '/b', '/a', '/b']);
});

test('direct and redirected loopback targets are blocked before any request', async () => {
  let hits = 0;
  const target = await serve((_req, res) => {
    hits++;
    res.end('private');
  });
  allowedOrigins.delete(target);
  const origin = await serve((req, res) => {
    if (req.url === '/start') res.writeHead(302, { location: `${target}/private` });
    res.end('first server');
  });

  await expect(fetchUrl(`${origin}/start`)).rejects.toThrow(addresses.BlockedAddressError);
  await expect(fetchUrl(target)).rejects.toThrow(addresses.BlockedAddressError);
  expect(hits).toBe(0);
});

test('a redirected host is checked again when DNS rebinds on the next hop', async () => {
  const paths: string[] = [];
  const origin = await serve((req, res) => {
    paths.push(req.url!);
    if (req.url === '/start') res.writeHead(302, { location: `${host}/first` });
    if (req.url === '/first') res.writeHead(302, { location: `${host}/private` });
    res.end('unexpected access');
  });
  const host = origin.replace('127.0.0.1', 'rebind.test');
  // Simulate a public first answer with this fixture, then return another loopback IP.
  allowedOrigins.add('http://127.0.0.1');
  let lookups = 0;
  jest
    .spyOn(dns as { lookup: LookupFunction }, 'lookup')
    .mockImplementation((_name, options, callback) => {
      const address = ++lookups === 1 ? '127.0.0.1' : '127.0.0.2';
      if (options.all) callback(null, [{ address, family: 4 }]);
      else callback(null, address, 4);
    });

  await expect(fetchUrl(`${origin}/start`)).rejects.toThrow(addresses.BlockedAddressError);
  expect(paths).toEqual(['/start', '/first']);
});

test('three hops resolve protocol-relative and path-relative URLs at each step', async () => {
  const paths: string[] = [];
  const target = await serve((req, res) => {
    paths.push(req.url!);
    if (req.url === '/docs/v1/start') {
      res.writeHead(307, { location: '../latest/page' }).end();
    } else if (req.url === '/docs/latest/page') {
      res.writeHead(308, { location: 'end?lang=en' }).end();
    } else {
      res.end('reached');
    }
  });
  const origin = await serve((_req, res) => {
    res.writeHead(302, { location: `//${new URL(target).host}/docs/v1/start` }).end();
  });

  await expect(fetchUrl(origin)).resolves.toMatchObject({
    statusCode: 200,
    bodyText: 'reached',
  });
  expect(paths).toEqual(['/docs/v1/start', '/docs/latest/page', '/docs/latest/end?lang=en']);
});

async function expectRedirectHttpError(url: string, status: number) {
  try {
    await fetchUrl(url);
  } catch (cause) {
    const result = await runTool(async () => failure(cause));
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({ code: 'http_error', status });
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    return;
  }
  throw new Error('Expected the redirect to fail');
}

test('a malformed Location preserves the 302 status in both error channels', async () => {
  const origin = await serve((_req, res) => {
    res.writeHead(302, { location: 'http://[invalid' }).end();
  });

  await expectRedirectHttpError(origin, 302);
});

test('exhausting the hop limit preserves the last redirect status in both error channels', async () => {
  const paths: string[] = [];
  const locations = ['/1', '/2', '/3', '/4'];
  const origin = await serve((req, res) => {
    const step = paths.length;
    paths.push(req.url!);
    if (step < locations.length) {
      res.writeHead(step === 3 ? 302 : 307, { location: locations[step] });
    }
    res.end();
  });

  await expectRedirectHttpError(`${origin}/0`, 302);
  expect(paths).toEqual(['/0', '/1', '/2', '/3']);
});

test('a fourth redirect fails without requesting its target', async () => {
  const paths: string[] = [];
  const locations = ['/1', '/2', '/3', '/4'];
  const origin = await serve((req, res) => {
    const step = paths.length;
    paths.push(req.url!);
    if (step < locations.length) res.writeHead(302, { location: origin + locations[step] });
    res.end('end');
  });

  await expect(fetchUrl(`${origin}/0`)).rejects.toThrow(/too many redirects.*3/i);
  expect(paths).toEqual(['/0', '/1', '/2', '/3']);
});

test('a redirected conditional GET preserves both validators and reports 304', async () => {
  const etag = 'W/"abc"';
  const lastModified = 'Mon, 01 Jan 2024 00:00:00 GMT';
  const origin = await serve((req, res) => {
    if (req.url === '/start') res.writeHead(302, { location: '/cached' });
    else if (
      req.headers['if-none-match'] === etag &&
      req.headers['if-modified-since'] === lastModified
    ) {
      res.writeHead(304, { etag, 'last-modified': lastModified });
    }
    res.end();
  });

  await expect(fetchUrl(`${origin}/start`, { etag, lastModified })).resolves.toEqual({
    statusCode: 304,
    bodyText: '',
    notModified: true,
    etag,
    lastModified,
  });
});

test('one timeout covers the redirect and the final response body', async () => {
  const paths: string[] = [];
  const origin = await serve((req, res) => {
    paths.push(req.url!);
    if (req.url === '/start') {
      setTimeout(() => res.writeHead(302, { location: `${origin}/slow` }).end(), 200);
    } else {
      res.write('slow');
      setTimeout(() => res.end(' body'), 200);
    }
  });

  await expect(fetchUrl(`${origin}/start`, { timeoutMs: 300 })).rejects.toThrow(TimeoutError);
  expect(paths).toEqual(['/start', '/slow']);
});
