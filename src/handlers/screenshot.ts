import { withBrowser, capabilityState } from '../core/security/capabilities';
import { withPage, scope } from '../core/security/budget';
import { ControlError } from '../core/errors';
import { TimeoutError } from '../mcp/errors';
import type pino from 'pino';
import type { Page } from 'playwright';
import { ScreenshotInput } from '../mcp/schemas';
import { BrowserFailureError, UrlInputError } from '../core/errors';
import {
  guardBrowserContext,
  browserContextOptions,
  installBrowserInitScript,
} from '../core/content/extractors/browserContext';
import { CONTENT_SELECTORS } from '../core/content/extractors/selectors';
import { dismissConsentOverlay } from './screenshotOverlays';
import { assertPublicHttpUrl, BlockedAddressError } from '../core/security/publicHttpUrl';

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

import { runTool, publish, failure } from '../mcp/results/publish';
import { eligible, record } from '../mcp/results/envelope';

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

export async function handleScreenshot(args: unknown, logger: pino.Logger) {
  const input = ScreenshotInput.parse(args);
  return runTool(async () => {
    const source = record('s1');
    if (!eligible(source)) return failure(null, { code: 'disclosure_denied' });
    if (!capabilityState().capabilities.screenshots)
      return failure(undefined, { code: 'capability_unavailable' });
    try {
      const requestedUrl = assertPublicHttpUrl(input.url);
      return await withPage(() =>
        withBrowser(async browser => {
          const viewport =
            input.capture === 'viewport'
              ? fitDimensions(input.width, input.height)
              : { width: input.width, height: 800 };
          const context = await browser.newContext(browserContextOptions(viewport, true));
          await installBrowserInitScript(context);
          const check = await guardBrowserContext(context);
          const page = await context.newPage();
          try {
            await check.navigate(page, requestedUrl, 12000);
          } finally {
            check();
          }
          await settle(page);
          check();
          const warnings = input.dismissOverlays ? await dismissConsentOverlay(page) : [];
          let captured = await frame(page, input.capture, input.quality);
          // Keep image processing independent of the captured document's CSP and scripts.
          const decoderPage = await browser.newPage();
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
          check();
          const downscaled =
            encoded.downscaled ||
            ('downscaled' in captured && captured.downscaled === true) ||
            (input.capture === 'viewport' &&
              (viewport.width < input.width || viewport.height < input.height));
          if (downscaled) warnings.push('downscaled');
          scope().budget.image(encoded.width * encoded.height, encoded.bytes);
          const finalUrl = assertPublicHttpUrl(page.url());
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
          return publish(
            {
              sources: [source],
              truncated: metadata.truncated,
              payload: {
                ...metadata,
                sourceId: source.sourceId,
                warnings: metadata.warnings as (
                  | 'consent_overlay_hidden'
                  | 'downscaled'
                  | 'possibly_blank'
                )[],
              },
            },
            encoded.data
          );
        })
      );
    } catch (cause) {
      logger.warn({ reason: 'screenshot_failed' });
      if (
        cause instanceof TimeoutError ||
        (cause instanceof Error && cause.name === 'TimeoutError')
      )
        return failure(cause, { code: 'timeout' });
      return failure(
        cause instanceof ControlError ||
          cause instanceof UrlInputError ||
          cause instanceof BlockedAddressError
          ? cause
          : new BrowserFailureError()
      );
    }
  });
}
