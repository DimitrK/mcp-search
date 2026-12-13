import type pino from 'pino';
import type { Browser, BrowserContext, Page } from 'playwright';
import { ScreenshotInput } from '../mcp/schemas';
import {
  BrowserFailureError,
  toolErrorResult,
  UrlInputError,
  type ToolResult,
} from '../core/errors';
import {
  browserContextOptions,
  installBrowserInitScript,
} from '../core/content/extractors/browserContext';
import { CONTENT_SELECTORS } from '../core/content/extractors/selectors';
import { dismissConsentOverlay } from './screenshotOverlays';
import { assertPublicHttpUrl, BlockedAddressError } from '../core/security/publicHttpUrl';
import { assertPublicWebSocketUrl } from './screenshotAddresses';
import { fitDimensions, processScreenshot } from './screenshotImage';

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
  content: [
    { type: 'text'; text: string },
    { type: 'image'; mimeType: 'image/jpeg'; data: string },
  ];
}

async function settle(page: Page): Promise<void> {
  const started = Date.now();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await Promise.race([
    page.evaluate(() => document.fonts.ready.then(() => undefined)),
    new Promise(resolve => setTimeout(resolve, 1200)),
  ]);
  try {
    await page.waitForLoadState('networkidle', {
      timeout: Math.max(1, Math.min(700, 2500 - (Date.now() - started))),
    });
  } catch {
    // Network idle is only a hint; dashboards can keep polling.
  }
  const remaining = 2500 - (Date.now() - started);
  if (remaining > 0) await page.waitForTimeout(Math.min(600, remaining));
}

async function frame(page: Page, capture: ScreenshotMetadata['capture'], quality: number) {
  const common = {
    type: 'jpeg' as const,
    quality,
    animations: 'disabled' as const,
    caret: 'hide' as const,
  };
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
    const clipped = await captureClip(
      page,
      { x: Math.max(0, box.x), y: Math.max(0, box.y), width, height },
      quality
    );
    return { ...clipped, truncated: box.height > 4000 };
  }
  const pageHeight = await page.evaluate(() =>
    Math.max(document.documentElement.scrollHeight, document.body.scrollHeight)
  );
  const width = page.viewportSize()!.width;
  const height = Math.max(1, Math.min(4000, pageHeight));
  const clipped = await captureClip(page, { x: 0, y: 0, width, height }, quality);
  return { ...clipped, truncated: pageHeight > 4000 };
}

async function captureClip(
  page: Page,
  clip: { x: number; y: number; width: number; height: number },
  quality: number
) {
  const target = fitDimensions(clip.width, clip.height);
  const downscaled = target.width < clip.width || target.height < clip.height;
  const scale = downscaled
    ? Math.min(target.width / clip.width, target.height / clip.height) * 0.999
    : 1;
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Animation.enable');
    await session.send('Animation.setPlaybackRate', { playbackRate: 0 });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const result = await session.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality,
      captureBeyondViewport: true,
      clip: { ...clip, scale },
    });
    return {
      image: Buffer.from(result.data, 'base64'),
      width: target.width,
      height: target.height,
      downscaled,
    };
  } finally {
    await session.detach();
  }
}

export async function handleScreenshot(
  args: unknown,
  logger: pino.Logger,
  testOptions?: {
    launchBrowser?: () => Promise<Browser>;
  }
): Promise<ScreenshotSuccess | ToolResult> {
  const input = ScreenshotInput.parse(args);
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let deadline: NodeJS.Timeout | undefined;
  const started = Date.now();
  try {
    const requestedUrl = assertPublicHttpUrl(input.url);
    const work = async (): Promise<ScreenshotSuccess> => {
      let playwright: typeof import('playwright');
      try {
        playwright = await import('playwright');
        browser = testOptions?.launchBrowser
          ? await testOptions.launchBrowser()
          : await playwright.chromium.launch({
              headless: true,
              timeout: 10000,
              args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--enable-webgl',
                '--use-gl=angle',
                '--use-angle=swiftshader',
              ],
            });
      } catch {
        throw new BrowserFailureError();
      }
      const viewport =
        input.capture === 'viewport'
          ? fitDimensions(input.width, input.height)
          : { width: input.width, height: 800 };
      context = await browser.newContext(browserContextOptions(viewport, true));
      await installBrowserInitScript(context);
      let blockedRequest = false;
      let redirectTarget: string | undefined;
      await context.routeWebSocket('**/*', websocket => {
        try {
          assertPublicWebSocketUrl(websocket.url());
          websocket.connectToServer();
        } catch {
          blockedRequest = true;
          websocket.close();
        }
      });
      await context.route('**/*', async route => {
        try {
          let current = assertPublicHttpUrl(route.request().url());
          let response;
          for (let hop = 0; hop < 10; hop++) {
            response = await route.fetch({ url: current, maxRedirects: 0, timeout: 8000 });
            const location = response.headers()['location'];
            if (response.status() < 300 || response.status() >= 400 || !location) break;
            const next = assertPublicHttpUrl(new URL(location, current).href);
            await response.dispose();
            current = next;
          }
          if (!response) throw new Error('Empty browser response');
          if (response.status() >= 300 && response.status() < 400 && response.headers()['location'])
            throw new Error('Too many redirects');
          if (route.request().isNavigationRequest() && current !== route.request().url()) {
            const initialRequest = new URL(requestedUrl);
            initialRequest.hash = '';
            if (
              route.request().url() === initialRequest.href &&
              initialRequest.href !== requestedUrl
            ) {
              const target = new URL(current);
              if (!target.hash) target.hash = new URL(requestedUrl).hash;
              current = target.href;
            }
            redirectTarget = current;
            await response.dispose();
            await route.abort();
          } else {
            await route.fulfill({ response });
            await response.dispose();
          }
        } catch (error) {
          if (error instanceof BlockedAddressError || error instanceof UrlInputError)
            blockedRequest = true;
          await route.abort();
        }
      });
      let page = await context.newPage();
      try {
        await page.goto(requestedUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
      } catch (cause) {
        if (blockedRequest) throw new BlockedAddressError();
        if (!redirectTarget) throw cause;
        await page.close();
        page = await context.newPage();
        await page.goto(redirectTarget, { waitUntil: 'domcontentloaded', timeout: 12000 });
      }
      await settle(page);
      if (blockedRequest) throw new BlockedAddressError();
      const warnings = input.dismissOverlays ? await dismissConsentOverlay(page) : [];
      let captured = await frame(page, input.capture, input.quality);
      // Keep image processing independent of the captured document's CSP and scripts.
      const decoderPage = await context.newPage();
      let encoded = await processScreenshot(
        decoderPage,
        captured.image,
        captured.width,
        captured.height,
        input.quality
      );
      if (encoded.luminanceStddev < 3) {
        await page.waitForTimeout(1000);
        captured = await frame(page, input.capture, input.quality);
        encoded = await processScreenshot(
          decoderPage,
          captured.image,
          captured.width,
          captured.height,
          input.quality
        );
        if (encoded.luminanceStddev < 3) warnings.push('possibly_blank');
      }
      if (blockedRequest) throw new BlockedAddressError();
      const downscaled =
        encoded.downscaled ||
        ('downscaled' in captured && captured.downscaled === true) ||
        (input.capture === 'viewport' &&
          (viewport.width < input.width || viewport.height < input.height));
      if (downscaled) warnings.push('downscaled');
      const finalUrl = page.url();
      const metadata: ScreenshotMetadata = {
        url: finalUrl,
        ...(finalUrl !== requestedUrl && { requestedUrl }),
        capture: input.capture,
        width: encoded.width,
        height: encoded.height,
        bytes: encoded.bytes,
        truncated: captured.truncated,
        ...(downscaled && { downscaled: true }),
        warnings,
      };
      return {
        content: [
          { type: 'text', text: JSON.stringify(metadata) },
          { type: 'image', mimeType: 'image/jpeg', data: encoded.data },
        ],
      };
    };
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error('screenshot_deadline')), 30000);
      }),
    ]);
  } catch (cause) {
    logger.warn({ cause }, 'Screenshot failed');
    if (
      cause instanceof Error &&
      (cause.message === 'screenshot_deadline' || cause.name === 'TimeoutError')
    )
      return toolErrorResult(cause, { code: 'timeout' });
    return toolErrorResult(
      cause instanceof UrlInputError ||
        cause instanceof BlockedAddressError ||
        cause instanceof BrowserFailureError
        ? cause
        : new BrowserFailureError()
    );
  } finally {
    if (deadline) clearTimeout(deadline);
    if (browser) {
      const remaining = 30000 - (Date.now() - started);
      const closing = browser.close().catch(() => undefined);
      if (remaining > 0) {
        let closeTimer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            closing,
            new Promise(resolve => {
              closeTimer = setTimeout(resolve, remaining);
            }),
          ]);
        } finally {
          if (closeTimer) clearTimeout(closeTimer);
        }
      }
    }
  }
}
