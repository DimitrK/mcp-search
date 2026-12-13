import { withPage, withRequest } from '../security/budget';
import { publicRequest } from '../security/fetchGuard';
import { NetworkError } from '../../mcp/errors';
import { HttpStatusError } from '../errors';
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

export async function fetchUrl(
  url: string,
  options: FetchOptions = {},
  joinPage = false
): Promise<FetchResult> {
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

  return withPage(
    () =>
      withRequest(async () => {
        const res = await publicRequest(new URL(url), headers);
        const statusCode = res.statusCode;
        const etag = (res.headers?.etag as string | undefined) ?? undefined;
        const lastModified = (res.headers?.['last-modified'] as string | undefined) ?? undefined;

        if (statusCode === 304) {
          return { statusCode, bodyText: '', etag, lastModified, notModified: true };
        }

        const bodyText = res.bytes.toString('utf8');
        if (statusCode < 200 || statusCode >= 300) {
          const retryAfterMs =
            statusCode === 429 || statusCode === 503
              ? parseRetryAfter(res.headers?.['retry-after'] as string | string[] | undefined)
              : undefined;
          const authMarker =
            statusCode === 403 && /\b(?:sign\s?in|log\s?in|paywall)\b/i.test(bodyText);
          throw new HttpStatusError(statusCode, authMarker, retryAfterMs);
        }

        return { statusCode, bodyText, etag, lastModified };
      }, options.timeoutMs),
    joinPage
  );
}
