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

export async function dismissConsentOverlay(page: Page): Promise<'consent_overlay_hidden'[]> {
  const candidate = await page.evaluate(
    ({ selector, rejectPattern, closePattern }) => {
      const reject = new RegExp(rejectPattern, 'i');
      const close = new RegExp(closePattern, 'i');
      for (const banner of document.querySelectorAll<HTMLElement>(selector)) {
        const style = getComputedStyle(banner);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        if (
          !/cookie|consent|privacy|gdpr/i.test(
            `${banner.id} ${banner.className} ${banner.getAttribute('aria-label') ?? ''} ${banner.textContent ?? ''}`
          )
        )
          continue;
        banner.setAttribute('data-mcp-screenshot-banner', 'candidate');
        const controls = Array.from(
          banner.querySelectorAll<HTMLElement>('button, [role="button"], input[type="button"]')
        );
        for (const control of controls) {
          const label =
            control.getAttribute('aria-label') ||
            control.getAttribute('value') ||
            control.textContent ||
            '';
          if (reject.test(label.replace(/\s+/g, ' ').trim())) {
            control.setAttribute('data-mcp-screenshot-dismiss', 'reject');
            return 'reject';
          }
        }
        for (const control of controls) {
          const label =
            control.getAttribute('aria-label') ||
            control.getAttribute('value') ||
            control.textContent ||
            '';
          if (close.test(label.replace(/\s+/g, ' ').trim())) {
            control.setAttribute('data-mcp-screenshot-dismiss', 'close');
            return 'close';
          }
        }
        return 'hide';
      }
      return 'none';
    },
    { selector: BANNER_SELECTOR, rejectPattern: REJECT.source, closePattern: CLOSE.source }
  );
  if (candidate === 'reject' || candidate === 'close') {
    try {
      await page
        .locator(`[data-mcp-screenshot-dismiss="${candidate}"]`)
        .first()
        .click({ timeout: 1000 });
    } catch {
      // A detached or covered control is safer to leave untouched.
    }
    const hidden = await page
      .locator('[data-mcp-screenshot-banner="candidate"]')
      .first()
      .evaluate(element => {
        const banner = element as HTMLElement;
        const style = getComputedStyle(banner);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        banner.style.display = 'none';
        return true;
      })
      .catch(() => false);
    return hidden ? ['consent_overlay_hidden'] : [];
  }
  if (candidate === 'hide') {
    await page
      .locator('[data-mcp-screenshot-banner="candidate"]')
      .first()
      .evaluate(element => {
        (element as HTMLElement).style.display = 'none';
      });
    return ['consent_overlay_hidden'];
  }
  return [];
}
