export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

export function browserContextOptions(viewport: { width: number; height: number }) {
  return {
    userAgent: BROWSER_USER_AGENT,
    locale: 'en-US',
    viewport,
    ignoreHTTPSErrors: true,
    serviceWorkers: 'block' as const,
  };
}
