import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserContext, Page } from 'playwright';
import { browserRequest, checkDeadline, scope, track } from '../../security/budget';
import { publicRequest } from '../../security/fetchGuard';
import { BlockedAddressError } from '../../security/publicHttpUrl';
import { ControlError, UrlInputError } from '../../errors';
export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

interface BrowserClientHints {
  brands: { brand: string; version: string }[];
  platform: string;
}

const SCREENSHOT_CLIENT_HINTS: BrowserClientHints = {
  brands: [
    { brand: 'Chromium', version: '122' },
    { brand: 'Not(A:Brand', version: '24' },
  ],
  platform: 'macOS',
};

export function browserContextOptions(
  viewport: { width: number; height: number },
  blockServiceWorkers = false
) {
  return {
    userAgent: BROWSER_USER_AGENT,
    locale: 'en-US',
    viewport,
    ignoreHTTPSErrors: false,
    ...(blockServiceWorkers && { serviceWorkers: 'block' as const }),
    extraHTTPHeaders: {
      'sec-ch-ua': '"Chromium";v="122", "Not(A:Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"macOS"',
    },
  };
}

export async function installBrowserInitScript(
  context: {
    addInitScript?: (
      script: (hints: BrowserClientHints) => void,
      hints: BrowserClientHints
    ) => Promise<unknown>;
  },
  hints = SCREENSHOT_CLIENT_HINTS
): Promise<void> {
  await context.addInitScript?.(({ brands, platform }) => {
    Object.defineProperty(navigator, 'userAgentData', {
      configurable: true,
      value: {
        brands,
        mobile: false,
        platform,
        getHighEntropyValues: async () => ({ brands, mobile: false, platform }),
      },
    });
  }, hints);
}

// Playwright callbacks may run on its transport's async context. Capture the
// invocation explicitly so a late callback can only see its own spent budget.
export async function guardBrowserContext(context: BrowserContext) {
  const { budget } = scope();
  let failure: unknown;
  let redirect: URL | undefined;
  context.on('page', page => {
    // One untrusted tab per operation. The image decoder runs in a separate context.
    if (context.pages().length > 1) {
      failure = new ControlError('limit_exceeded');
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
            failure = new BlockedAddressError();
          } catch (error) {
            failure = error;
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
            browserRequest();
            const request = route.request();
            if (request.method() !== 'GET') return await route.abort();
            const lane = next++ % lanes.length;
            const task = lanes[lane].then(async () => {
              check();
              const response = await publicRequest(
                new URL(request.url()),
                {
                  'user-agent': request.headers()['user-agent'] ?? BROWSER_USER_AGENT,
                  accept: request.headers().accept ?? '*/*',
                  'accept-encoding': 'gzip, br, deflate',
                },
                true
              );
              check();
              if (request.isNavigationRequest() && request.url() !== response.url.href) {
                // Never install redirected content under the starting origin. Chromium
                // may bypass routing on a native redirect, so initiate a new navigation.
                if (request.frame().parentFrame() === null) redirect = response.url;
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
            });
            lanes[lane] = task.catch(() => {});
            await task;
          } catch (error) {
            if (
              error instanceof ControlError ||
              error instanceof BlockedAddressError ||
              error instanceof UrlInputError
            )
              failure = error;
            await route.abort().catch(() => {});
          }
        })()
      )
    )
  );
  return Object.assign(check, {
    async navigate(page: Page, url: string, timeout: number) {
      const go = (target: string) => page.goto(target, { waitUntil: 'domcontentloaded', timeout });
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
