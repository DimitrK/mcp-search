import type pino from 'pino';
import type { Browser, BrowserContext, Page } from 'playwright';
import { ScreenshotInput } from '../mcp/schemas';
import { BrowserFailureError, toolErrorResult, UrlInputError, type ToolResult } from '../core/errors';
import { browserContextOptions } from '../core/content/extractors/browserContext';
import { CONTENT_SELECTORS } from '../core/content/extractors/selectors';
import { dismissConsentOverlay } from './screenshotOverlays';

interface ScreenshotMetadata {
  url: string;
  requestedUrl?: string;
  capture: 'viewport' | 'content' | 'fullPage';
  width: number;
  height: number;
  bytes: number;
  truncated: boolean;
  downscaled?: boolean;
  warnings: string[];
}

interface ScreenshotSuccess {
  [key: string]: unknown;
  content: [{ type: 'text'; text: string }, { type: 'image'; mimeType: 'image/jpeg'; data: string }];
}

function inputUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UrlInputError('unsupported_scheme');
    return url.href;
  } catch (error) {
    if (error instanceof UrlInputError) throw error;
    throw new UrlInputError('invalid_url');
  }
}

async function settle(page: Page): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await Promise.race([
    page.evaluate(() => document.fonts.ready.then(() => undefined)),
    new Promise(resolve => setTimeout(resolve, 2500)),
  ]);
  try {
    await page.waitForLoadState('networkidle', { timeout: 1000 });
  } catch {
    // Network idle is only a hint; dashboards can keep polling.
  }
  await page.waitForTimeout(600);
}

async function frame(page: Page, capture: ScreenshotMetadata['capture'], quality: number) {
  const common = { type: 'jpeg' as const, quality, animations: 'disabled' as const, caret: 'hide' as const };
  if (capture === 'viewport') {
    const image = await page.screenshot(common);
    const viewport = page.viewportSize()!;
    return { image, width: viewport.width, height: viewport.height, truncated: false };
  }
  if (capture === 'content') {
    const selector = await page.evaluate(selectors => {
      for (const item of selectors.split(',').map(value => value.trim())) {
        if (document.querySelector(item)) return item;
      }
      return 'body';
    }, CONTENT_SELECTORS);
    const element = page.locator(selector).first();
    const box = await element.boundingBox();
    if (!box) throw new BrowserFailureError();
    const width = Math.max(1, Math.ceil(box.width));
    const height = Math.max(1, Math.min(4000, Math.ceil(box.height)));
    const image = await page.screenshot({ ...common, clip: { x: Math.max(0, box.x), y: Math.max(0, box.y), width, height } });
    return { image, width, height, truncated: box.height > 4000 };
  }
  const pageHeight = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body.scrollHeight));
  const width = page.viewportSize()!.width;
  const height = Math.max(1, Math.min(4000, pageHeight));
  const image = await page.screenshot({ ...common, clip: { x: 0, y: 0, width, height } });
  return { image, width, height, truncated: pageHeight > 4000 };
}

export async function handleScreenshot(args: unknown, logger: pino.Logger): Promise<ScreenshotSuccess | ToolResult> {
  const input = ScreenshotInput.parse(args);
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let deadline: NodeJS.Timeout | undefined;
  try {
    const requestedUrl = inputUrl(input.url);
    const work = async (): Promise<ScreenshotSuccess> => {
      let playwright: typeof import('playwright');
      try {
        playwright = await import('playwright');
        browser = await playwright.chromium.launch({ headless: true, timeout: 10000, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader'] });
      } catch {
        throw new BrowserFailureError();
      }
      context = await browser.newContext(browserContextOptions({ width: input.width, height: input.height }));
      const page = await context.newPage();
      await page.goto(requestedUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
      await settle(page);
      const warnings = input.dismissOverlays ? await dismissConsentOverlay(page) : [];
      const captured = await frame(page, input.capture, input.quality);
      const finalUrl = page.url();
      const metadata: ScreenshotMetadata = {
        url: finalUrl,
        ...(finalUrl !== requestedUrl && { requestedUrl }),
        capture: input.capture,
        width: captured.width,
        height: captured.height,
        bytes: captured.image.byteLength,
        truncated: captured.truncated,
        warnings,
      };
      return { content: [{ type: 'text', text: JSON.stringify(metadata) }, { type: 'image', mimeType: 'image/jpeg', data: captured.image.toString('base64') }] };
    };
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error('screenshot_deadline')), 30000);
      }),
    ]);
  } catch (cause) {
    logger.warn({ cause }, 'Screenshot failed');
    if (cause instanceof Error && cause.message === 'screenshot_deadline') return toolErrorResult(cause, { code: 'timeout' });
    return toolErrorResult(cause instanceof UrlInputError || cause instanceof BrowserFailureError ? cause : new BrowserFailureError());
  } finally {
    if (deadline) clearTimeout(deadline);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
  }
}
