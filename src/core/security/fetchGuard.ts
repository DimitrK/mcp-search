import { inspectOutbound } from './outbound/inspector';
import { logger } from '../../utils/logger';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserContext, Page } from 'playwright';
import { BlockedAddressError } from './publicHttpUrl';
import { Client } from 'undici';
import type { LookupFunction } from 'node:net';
import { Writable, Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';
import {
  CredentialDetectedError,
  ControlError,
  HttpStatusError,
  ServiceRedirectError,
  UrlInputError,
} from '../errors';
import {
  browserRequest,
  claimNavigation,
  onCancel,
  track,
  withAcquisition,
  type PageToken,
  checkDeadline,
  requireLimit,
  scope,
  withRequest,
} from './budget';
import {
  publicDestination,
  serviceDestination,
  type Operation,
  type ServiceRequest,
} from './policy';

async function readBody(body: Readable, encoding: string) {
  const { budget, signal } = scope();
  let wire = 0,
    decoded = 0;
  const pieces: Buffer[] = [];
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      try {
        checkDeadline();
        wire += chunk.length;
        requireLimit(wire <= budget.limits.wireBytes);
        budget.meter('wireBytes', chunk.length);
        done(null, chunk);
      } catch (error) {
        done(error as Error);
      }
    },
  });
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      try {
        checkDeadline();
        decoded += chunk.length;
        requireLimit(decoded <= budget.limits.decodedBytes);
        budget.meter('decodedBytes', chunk.length);
        pieces.push(chunk);
        done();
      } catch (error) {
        done(error as Error);
      }
    },
  });
  switch (encoding.trim().toLowerCase()) {
    case '':
    case 'identity':
      await pipeline(body, meter, sink, { signal });
      break;
    case 'gzip':
      await pipeline(body, meter, createGunzip(), sink, { signal });
      break;
    case 'deflate':
      await pipeline(body, meter, createInflate(), sink, { signal });
      break;
    case 'br':
      await pipeline(body, meter, createBrotliDecompress(), sink, { signal });
      break;
    default:
      body.on('error', () => {}).destroy();
      throw new ControlError('limit_exceeded');
  }
  return Buffer.concat(pieces, decoded);
}

const redirects = new Set([300, 301, 302, 303, 307, 308]);
async function exchange({
  url,
  lookup,
  method,
  headers,
  body,
  admit,
}: ServiceRequest & { url: URL; lookup: LookupFunction; admit?: () => void }) {
  const { signal, budget } = scope();
  return budget.slot(async () => {
    const client = new Client(url.origin, {
      connect: { lookup, signal },
      pipelining: 0,
      maxHeaderSize: 16384,
    });
    let closing: Promise<void> | undefined;
    const destroy = () => (closing ??= Promise.resolve(client.destroy()));
    const detach = onCancel(destroy);
    try {
      admit?.();
      const response = await client.request({
        path: url.pathname + url.search,
        method,
        headers,
        body,
        signal,
      });
      if (signal.aborted) response.body.on('error', () => {}).destroy();
      checkDeadline();
      const { statusCode, headers: received } = response;
      const location = received.location;
      if ((redirects.has(statusCode) && location) || statusCode === 304) {
        response.body.on('error', () => {}).destroy();
        return {
          statusCode,
          headers: received,
          bytes: Buffer.alloc(0),
          location: Array.isArray(location) ? location[0] : location,
        };
      }
      const bytes = await readBody(response.body, String(received['content-encoding'] ?? ''));
      return { statusCode, headers: received, bytes };
    } finally {
      await destroy();
      detach();
    }
  });
}

export async function publicRequest(
  url: URL,
  headers: Record<string, string>,
  page?: PageToken,
  timeoutMs?: number
) {
  return withAcquisition('http', url.href, page, () =>
    withRequest(() => followRedirects(url, headers, false), timeoutMs)
  );
}

async function followRedirects(url: URL, headers: Record<string, string>, browser: boolean) {
  for (let hop = 0; ; hop++) {
    if (browser && hop > 0) browserRequest();
    // Both browser and HTTP requests are rebuilt here, including each redirect.
    inspectOutbound([url.href, ...Object.values(headers)], logger);
    const response = await exchange({
      url,
      method: 'GET',
      headers,
      lookup: publicDestination(url),
    });
    if (!response.location) return { ...response, url };
    if (hop === 3) {
      const error = new HttpStatusError(response.statusCode);
      error.message += ': Too many redirects (maximum 3)';
      throw error;
    }
    try {
      url = new URL(response.location, url);
    } catch {
      throw new HttpStatusError(response.statusCode);
    }
  }
}

export function serviceRequest(
  raw: string,
  request: ServiceRequest,
  op: Operation,
  timeoutMs?: number
) {
  return withRequest(async () => {
    const response = await exchange(serviceDestination(op, raw, request));
    if (response.statusCode >= 300 && response.statusCode < 400) throw new ServiceRedirectError();
    const parse = (): unknown => {
      try {
        return JSON.parse(response.bytes.toString('utf8'));
      } catch {
        throw new HttpStatusError(response.statusCode);
      }
    };
    if (op !== 'embedding' && response.statusCode >= 200 && response.statusCode < 300) {
      const data = parse();
      if (data && typeof data === 'object' && 'error' in data && data.error)
        throw new HttpStatusError(response.statusCode);
      return { ...response, body: { json: async () => data } };
    }
    return { ...response, body: { json: async () => parse() } };
  }, timeoutMs);
}
// Playwright callbacks may run on its transport's async context. Capture the
// invocation explicitly so a late callback can only see its own spent budget.
export async function guardBrowserRoutes(context: BrowserContext, userAgent: string) {
  const { budget } = scope();
  let failure: unknown;
  const fail = (error: unknown) => {
    if (!(failure instanceof CredentialDetectedError)) failure = error;
  };
  let redirect: URL | undefined;
  let expected: string | undefined;
  const requestUrl = (target: string) => new URL(target).href.split('#')[0];
  context.on('page', page => {
    // One untrusted tab per operation. The image decoder runs in a separate context.
    if (context.pages().length > 1) {
      fail(new ControlError('limit_exceeded'));
      void page.close().catch(() => {});
    }
  });
  const check = () => {
    checkDeadline();
    if (failure) throw failure;
  };
  await context.routeWebSocket(
    '**/*',
    AsyncLocalStorage.bind(socket =>
      track(
        (async () => {
          try {
            browserRequest();
            // Never connect a socket or relay frames, even in observe mode.
            inspectOutbound([socket.url()], logger);
            fail(new BlockedAddressError());
          } catch (error) {
            fail(error);
          }
          await socket.close().catch(() => {});
        })()
      )
    )
  );
  const lanes = Array.from({ length: budget.limits.concurrency }, () => Promise.resolve());
  let next = 0;
  await context.route(
    '**/*',
    AsyncLocalStorage.bind(route =>
      track(
        (async () => {
          try {
            check();
            const request = route.request();
            // No Playwright continuation, request body, cookie or custom header
            // escapes. Only the two values copied below can reach the HTTP client.
            if (request.method() !== 'GET') {
              browserRequest();
              return await route.abort();
            }
            // Only the matching main request can spend goto's claim. Frames
            // and script-initiated navigations must acquire their own page.
            const planned =
              request.isNavigationRequest() &&
              expected === requestUrl(request.url()) &&
              request.frame().parentFrame() === null;
            if (planned) expected = undefined;
            const lane = next++ % lanes.length;
            const perform = async () => {
              check();
              browserRequest();
              const response = await followRedirects(
                new URL(request.url()),
                {
                  'user-agent': request.headers()['user-agent'] ?? userAgent,
                  accept: request.headers().accept ?? '*/*',
                  'accept-encoding': 'gzip, br, deflate',
                },
                true
              );
              check();
              if (request.isNavigationRequest() && request.url() !== response.url.href) {
                // Never install redirected content under the starting origin. Chromium
                // may bypass routing on a native redirect, so initiate a new navigation.
                if (planned) redirect = response.url;
                return route.abort();
              }
              const headers: Record<string, string> = {};
              for (const key of [
                'content-type',
                'content-security-policy',
                'access-control-allow-origin',
                'x-content-type-options',
                'cross-origin-resource-policy',
              ]) {
                const value = response.headers[key];
                if (typeof value === 'string') headers[key] = value;
              }
              await route.fulfill({ status: response.statusCode, headers, body: response.bytes });
            };
            const task = lanes[lane].then(() =>
              request.isNavigationRequest() && !planned
                ? withAcquisition('render', request.url(), undefined, perform)
                : perform()
            );
            lanes[lane] = task.catch(() => {});
            await task;
          } catch (error) {
            if (
              error instanceof ControlError ||
              error instanceof BlockedAddressError ||
              error instanceof UrlInputError
            )
              fail(error);
            await route.abort().catch(() => {});
          }
        })()
      )
    )
  );
  return Object.assign(check, {
    async navigate(page: Page, url: string, timeout: number) {
      check();
      claimNavigation(new URL(url).href);
      const go = async (target: string) => {
        expected = requestUrl(target);
        try {
          return await page.goto(target, { waitUntil: 'domcontentloaded', timeout });
        } finally {
          expected = undefined;
        }
      };
      redirect = undefined;
      try {
        return await go(url);
      } catch (error) {
        check();
        const target = redirect as URL | undefined;
        if (!target) throw error;
        if (!target.hash) target.hash = new URL(url).hash;
        return go(target.href);
      }
    },
  });
}
