import type { Page } from 'playwright';

const BANNER_SELECTOR =
  '[id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [id*="gdpr" i], [class*="gdpr" i], [aria-label*="cookie" i], [aria-label*="consent" i]';
const REJECT = /^(reject all|reject|only necessary|necessary only|essential only|decline all)$/i;
const CLOSE = /^(close|dismiss|×|✕|x)$/i;

export function overlayAction(label: string): 'reject' | 'close' | undefined {
  const normalized = label.replace(/\s+/g, ' ').trim();
  if (REJECT.test(normalized)) return 'reject';
  if (CLOSE.test(normalized)) return 'close';
  return undefined;
}

export async function dismissConsentOverlay(page: Page): Promise<string[]> {
  const candidate = await page.evaluate(selector => {
    for (const banner of document.querySelectorAll<HTMLElement>(selector)) {
      const style = getComputedStyle(banner);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (!/cookie|consent|privacy|gdpr/i.test(`${banner.id} ${banner.className} ${banner.getAttribute('aria-label') ?? ''} ${banner.textContent ?? ''}`)) continue;
      const controls = Array.from(banner.querySelectorAll<HTMLElement>('button, [role="button"], input[type="button"]'));
      for (const control of controls) {
        const label = control.getAttribute('aria-label') || control.getAttribute('value') || control.textContent || '';
        if (/^(reject all|reject|only necessary|necessary only|essential only|decline all)$/i.test(label.trim())) {
          control.setAttribute('data-mcp-screenshot-dismiss', 'reject');
          return 'reject';
        }
      }
      for (const control of controls) {
        const label = control.getAttribute('aria-label') || control.getAttribute('value') || control.textContent || '';
        if (/^(close|dismiss|×|✕|x)$/i.test(label.trim())) {
          control.setAttribute('data-mcp-screenshot-dismiss', 'close');
          return 'close';
        }
      }
      banner.setAttribute('data-mcp-screenshot-banner', 'hide');
      return 'hide';
    }
    return 'none';
  }, BANNER_SELECTOR);
  if (candidate === 'reject' || candidate === 'close') {
    try {
      await page.locator(`[data-mcp-screenshot-dismiss="${candidate}"]`).first().click({ timeout: 1000 });
    } catch {
      // A detached or covered control is safer to leave untouched.
    }
    return [];
  }
  if (candidate === 'hide') {
    await page.locator('[data-mcp-screenshot-banner="hide"]').first().evaluate(element => {
      (element as HTMLElement).style.display = 'none';
    });
    return ['consent_overlay_hidden'];
  }
  return [];
}
