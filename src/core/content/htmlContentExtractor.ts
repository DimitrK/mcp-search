import { extractWithReadability } from './extractors/readabilityExtractor';
import { extractWithCheerio } from './extractors/cheerioExtractor';
import {
  extractWithSpa,
  getVisibleHtmlTextLength,
  SPA_EXTRACTION_OPTIONS,
} from './extractors/spaExtractor';
import { extractWithRaw } from './extractors/rawExtractor';
import type { ExtractionResult, ExtractorOptions } from './types/extraction';
import { createChildLogger, generateCorrelationId, withTiming } from '../../utils/logger';
import { BrowserFailureError, ControlError } from '../errors';
import { TimeoutError, ExtractionError } from '../../mcp/errors';

export const JS_HEAVY_HOSTS = [
  'reddit.com',
  'old.reddit.com',
  'x.com',
  'twitter.com',
  'facebook.com',
  'instagram.com',
  'linkedin.com',
  'tiktok.com',
  'medium.com',
] as const;

function isJsHeavyHost(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return JS_HEAVY_HOSTS.some(host => hostname === host || hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
}

export async function extractContent(
  html: string,
  url: string,
  options?: { correlationId?: string; render?: () => Promise<ExtractionResult> }
): Promise<ExtractionResult> {
  const correlationId = options?.correlationId || generateCorrelationId();
  const logger = createChildLogger(correlationId);
  const extractorOptions: ExtractorOptions = { url, correlationId };

  return withTiming(logger, 'content_extraction', async () => {
    const visibleTextLength = isJsHeavyHost(url) ? getVisibleHtmlTextLength(html) : undefined;
    if (
      visibleTextLength !== undefined &&
      visibleTextLength < SPA_EXTRACTION_OPTIONS.shellTextThreshold
    ) {
      logger.info(
        {
          event: 'static_extraction_skipped',
          url,
          visibleTextLength,
          threshold: SPA_EXTRACTION_OPTIONS.shellTextThreshold,
        },
        'Skipping readability and cheerio for thin HTML from JavaScript-heavy host'
      );
    } else {
      try {
        const readability = await extractWithReadability(html, extractorOptions);
        if (readability?.textContent.trim()) return readability;
      } catch (cause) {
        logger.warn({ cause }, 'Readability extraction failed');
      }

      try {
        const cheerio = await extractWithCheerio(html, extractorOptions);
        if (cheerio.textContent.trim().length > 100) {
          return {
            ...cheerio,
            note: 'Content extracted using fallback method due to insufficient structured content',
          };
        }
      } catch (cause) {
        logger.warn({ cause }, 'Cheerio extraction failed');
      }
    }

    let browserError: unknown;
    try {
      const spa = await (options?.render?.() ?? extractWithSpa(html, extractorOptions));
      if (spa.textContent.trim()) {
        return {
          ...spa,
          note: 'Content extracted using browser rendering for JavaScript-heavy page',
        };
      }
    } catch (cause) {
      if (cause instanceof ControlError && cause.reason === 'limit_exceeded') throw cause;
      browserError = cause;
      logger.warn({ cause }, 'Browser extraction failed');
    }

    try {
      const raw = await extractWithRaw(html, extractorOptions);
      if (raw.textContent.trim()) return raw;
    } catch (cause) {
      logger.warn({ cause }, 'Raw extraction failed');
    }

    if (
      browserError instanceof BrowserFailureError ||
      browserError instanceof TimeoutError ||
      browserError instanceof ExtractionError
    ) {
      throw browserError;
    }
    throw new ExtractionError('No usable page text', url);
  });
}
