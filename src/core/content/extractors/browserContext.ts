import type { BrowserContext } from 'playwright';
import { guardBrowserRoutes } from '../../security/fetchGuard';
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

export function guardBrowserContext(context: BrowserContext) {
  return guardBrowserRoutes(context, BROWSER_USER_AGENT);
}
