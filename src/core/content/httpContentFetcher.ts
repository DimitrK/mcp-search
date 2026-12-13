import { lookup } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { Client } from 'undici';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'zlib';
import { getEnvironment } from '../../config/environment';
import { withTiming, createChildLogger, generateCorrelationId } from '../../utils/logger';
import { TimeoutError, NetworkError } from '../../mcp/errors';
import { HttpStatusError } from '../errors';
import { assertPublicHttpUrl } from '../security/publicHttpUrl';
import { parseRetryAfter } from './retryAfter';

export interface FetchOptions {
  etag?: string;
  timeoutMs?: number;
  lastModified?: string;
}

export interface FetchResult {
  statusCode: number;
  bodyText: string;
  etag?: string;
  lastModified?: string;
  notModified?: boolean;
}

const REDIRECT_STATUSES = new Set([300, 301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;

// Check the actual socket lookup results so a second DNS lookup cannot rebind the host.
const lookupPublicAddress: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, records) => {
    if (error) return callback(error, []);
    try {
      for (const { address, family } of records) {
        assertPublicHttpUrl(family === 6 ? `http://[${address}]/` : `http://${address}/`);
      }
    } catch (err) {
      return callback(err as Error, []);
    }
    if (options.all) return callback(null, records);
    callback(null, records[0].address, records[0].family);
  });
};

async function requestWithRedirects(
  currentUrl: URL,
  headers: Record<string, string>,
  signal: AbortSignal
) {
  for (let redirects = 0; ; redirects++) {
    signal.throwIfAborted();
    assertPublicHttpUrl(currentUrl.href);
    const client = new Client(currentUrl.origin, {
      connect: { lookup: lookupPublicAddress, signal },
    });
    try {
      const res = await client.request({
        path: currentUrl.pathname + currentUrl.search,
        method: 'GET',
        signal,
        headers,
      });
      const { statusCode, headers: responseHeaders } = res;
      const location = responseHeaders.location;
      if (!REDIRECT_STATUSES.has(statusCode) || !location) {
        const body = statusCode === 304 ? null : await res.body.arrayBuffer();
        return { statusCode, headers: responseHeaders, body };
      }

      // Discard the unused stream immediately, including Undici's expected abort error.
      res.body.on('error', () => {}).destroy();
      if (redirects === MAX_REDIRECTS) {
        const error = new HttpStatusError(statusCode);
        error.message += `: Too many redirects (maximum ${MAX_REDIRECTS})`;
        throw error;
      }
      try {
        currentUrl = new URL(Array.isArray(location) ? location[0] : location, currentUrl);
      } catch {
        throw new HttpStatusError(statusCode);
      }
    } finally {
      try {
        // A graceful close can reconnect while an aborted request is still in flight.
        await client.destroy();
      } catch {
        // Cleanup must not mask the response or the original error.
      }
    }
  }
}

export async function fetchUrl(url: string, options: FetchOptions = {}): Promise<FetchResult> {
  const { REQUEST_TIMEOUT_MS } = getEnvironment();
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  if (!/^https?:\/\//i.test(url)) {
    throw new NetworkError('Only http(s) schemes are allowed');
  }

  const headers: Record<string, string> = {
    'accept-ranges': 'none',
    'accept-language': 'en-US,en;q=0.9,el;q=0.8,de;q=0.7,ru;q=0.6,ja;q=0.5,zh-CN;q=0.4,zh;q=0.3',
    'accept-encoding': 'gzip, br, deflate',
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    date: new Date().toISOString(),
    accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    dnt: '1',
    connection: 'keep-alive',
    'upgrade-insecure-requests': '1',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none',
    'cache-control': 'max-age=0',
    'sec-ch-ua-platform': 'macOS',
    'sec-ch-ua': '"Google Chrome";v="120", "Chromium";v="120", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-fetch-user': '?1',
  };
  if (options.etag) headers['if-none-match'] = options.etag;
  if (options.lastModified) headers['if-modified-since'] = options.lastModified;

  const log = createChildLogger(generateCorrelationId());
  const controller = new AbortController();
  let timeout: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      const error = new TimeoutError('Request timed out', timeoutMs);
      reject(error);
      controller.abort(error);
    }, timeoutMs);
  });

  try {
    const res = await withTiming(log, 'http.fetch', () =>
      Promise.race([requestWithRedirects(new URL(url), headers, controller.signal), timeoutPromise])
    );

    const statusCode = res.statusCode;
    const etag = (res.headers?.etag as string | undefined) ?? undefined;
    const lastModified = (res.headers?.['last-modified'] as string | undefined) ?? undefined;

    if (res.body === null) {
      return { statusCode, bodyText: '', etag, lastModified, notModified: true };
    }

    const encoding = (
      (res.headers?.['content-encoding'] as string | undefined) || ''
    ).toLowerCase();

    let buf: Buffer = Buffer.from(res.body);
    log.debug({ bufferSize: buf.length }, 'Buffer conversion completed');

    if (encoding.includes('br')) {
      log.debug({}, 'Decompressing with brotli...');
      buf = brotliDecompressSync(buf);
      log.debug({ decompressedSize: buf.length }, 'Brotli decompression completed');
    } else if (encoding.includes('gzip')) {
      log.debug({}, 'Decompressing with gzip...');
      buf = gunzipSync(buf);
      log.debug({ decompressedSize: buf.length }, 'Gzip decompression completed');
    } else if (encoding.includes('deflate')) {
      log.debug({}, 'Decompressing with deflate...');
      buf = inflateSync(buf);
      log.debug({ decompressedSize: buf.length }, 'Deflate decompression completed');
    } else {
      log.debug({}, 'No decompression needed');
    }

    log.debug({ bufferSize: buf.length }, 'About to convert buffer to UTF-8 string...');
    const bodyText = buf.toString('utf8');
    log.debug({ textLength: bodyText.length }, 'UTF-8 string conversion completed');
    if (statusCode < 200 || statusCode >= 300) {
      const retryAfterMs =
        statusCode === 429 || statusCode === 503
          ? parseRetryAfter(res.headers?.['retry-after'] as string | string[] | undefined)
          : undefined;
      const authMarker = statusCode === 403 && /\b(?:sign\s?in|log\s?in|paywall)\b/i.test(bodyText);
      throw new HttpStatusError(statusCode, authMarker, retryAfterMs);
    }

    return { statusCode, bodyText, etag, lastModified };
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      throw new TimeoutError('Request timed out', timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}
