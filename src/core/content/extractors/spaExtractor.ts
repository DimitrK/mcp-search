import type { Page as SpaPage } from 'playwright';
import {
  type PageToken,
  withAcquisition,
  withPage,
  scope,
  requireLimit,
} from '../../security/budget';
import { capabilityState, withBrowser } from '../../security/capabilities';
import { ControlError } from '../../errors';
import { assertPublicHttpUrl } from '../../security/publicHttpUrl';
import { randomUUID } from 'node:crypto';
import { convertWithTextHeadings } from './textHeadings';
import * as cheerio from 'cheerio';
import { BrowserFailureError } from '../../errors';
import type { ExtractionResult, ExtractorOptions } from '../types/extraction';
import { ExtractionError, TimeoutError } from '../../../mcp/errors';
import { createChildLogger } from '../../../utils/logger';
import {
  HEADING_SELECTORS,
  ALL_NON_TEXTUAL_SELECTORS,
  STYLE_SELECTORS,
  NOISE_SELECTORS,
  PAGE_HEADER_SELECTORS,
  CONTENT_SELECTORS,
} from './selectors';
import { cleanRenderedCssFromText } from './textCleaner';
import {
  browserContextOptions,
  installBrowserInitScript,
  guardBrowserContext,
} from './browserContext';

const TIMEOUTS = {
  CONTEXT_CREATION: 5000,
  SET_CONTENT: 3000,
  SET_CONTENT_RACE: 5000,
  WAIT_FOR_FUNCTION: 2000,
  WAIT_FOR_FUNCTION_RACE: 3000,
  SMALL_WAIT: 200,
  URL_NAVIGATION: 8000,
  URL_NAVIGATION_RACE: 10000,
} as const;

// Browser identity and extraction heuristics can be tuned together without
// changing the extractWithSpa API.
// The UA must not claim a Chrome major newer than the shipped stable channel:
// sites fingerprint that mismatch as a bot. Bump this ceiling, UA, and client hints deliberately together.
export const SPA_CHROME_STABLE_MAJOR_CEILING = 131;

const SPA_CLIENT_HINTS = {
  brands: [
    { brand: 'Chromium', version: '131' },
    { brand: 'Not_A Brand', version: '24' },
  ],
  platform: 'Windows',
};

export const SPA_EXTRACTION_OPTIONS = {
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  locale: 'en-US',
  timezoneId: 'America/New_York',
  viewport: { width: 1920, height: 1080 },
  deviceScaleFactor: 1,
  ignoreHTTPSErrors: false,
  extraHTTPHeaders: {
    'accept-language': 'en-US,en;q=0.9',
    'sec-ch-ua': SPA_CLIENT_HINTS.brands
      .map(({ brand, version }) => `"${brand}";v="${version}"`)
      .join(', '),
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': `"${SPA_CLIENT_HINTS.platform}"`,
  },
  navigatorLanguages: ['en-US', 'en'],
  navigatorPlugins: ['Chrome PDF Plugin', 'Chrome PDF Viewer', 'Native Client'],
  hardwareConcurrency: 8,
  shellTextThreshold: 800,
  bodyTextThreshold: 3000,
  navigationSettleMs: 2500,
};

// Ignore script payloads and metadata: their bytes can dwarf the visible text
// in an otherwise empty JavaScript shell.
export function getVisibleHtmlTextLength(html: string): number {
  const $ = cheerio.load(html);
  $('head, script, style, template, noscript').remove();
  return $('body').text().replace(/\s+/g, ' ').trim().length;
}

interface RenderedPageData {
  title?: string;
  markedText: string;
  marker: string;
  excerpt?: string;
  sectionPaths: string[];
  lang?: string;
  contentLength: number;
  cleanedHtml: string;
  renderedHtml: string;
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => reject(new TimeoutError(message, timeoutMs)), timeoutMs);
      timer.unref?.();
      operation.then(resolve, reject);
    });
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function navigate(
  guard: Awaited<ReturnType<typeof guardBrowserContext>>,
  page: SpaPage,
  url: string,
  insufficientContentMessage?: string
): Promise<void> {
  const response = await withTimeout(
    guard.navigate(page, url, TIMEOUTS.URL_NAVIGATION),
    TIMEOUTS.URL_NAVIGATION_RACE,
    'goto timeout'
  );
  const status = response?.status();
  if (status !== undefined && status >= 400) {
    const navigationMessage = `URL navigation returned HTTP ${status}`;
    throw new ExtractionError(
      insufficientContentMessage
        ? `${insufficientContentMessage} (${navigationMessage})`
        : navigationMessage,
      url
    );
  }

  await page.waitForTimeout(SPA_EXTRACTION_OPTIONS.navigationSettleMs);
}

async function extractRenderedPage(page: SpaPage): Promise<RenderedPageData> {
  // Keep the rendered metadata before the text extractor removes head and scripts.
  const { budget } = scope();
  const renderedHtml = await page.evaluate(limit => {
    const html = document.documentElement.outerHTML;
    return html.length <= limit ? html : null;
  }, budget.limits.decodedBytes);
  requireLimit(
    renderedHtml !== null && Buffer.byteLength(renderedHtml) <= budget.limits.decodedBytes
  );
  const marker = randomUUID();
  const extractedData = await page.evaluate(
    (selectors: {
      maxBytes: number;
      allNonTextual: string;
      deferred: string;
      noise: string;
      pageHeaders: string;
      content: string;
      headings: string;
      bodyTextThreshold: number;
      marker: string;
    }) => {
      const title = document.title || undefined;
      const lang =
        document.documentElement.lang ||
        document.querySelector('html')?.getAttribute('lang') ||
        undefined;

      // Keep stylesheets active until Chromium has measured visibility and text.
      const deferred = selectors.deferred.split(',').map(selector => selector.trim());
      for (const selectorGroup of [
        selectors.allNonTextual,
        selectors.noise,
        selectors.pageHeaders,
      ]) {
        selectorGroup
          .split(',')
          .map(selector => selector.trim())
          .filter(selector => !deferred.includes(selector))
          .forEach(selector =>
            document.querySelectorAll(selector).forEach(element => element.remove())
          );
      }

      // On a non-rendered root innerText falls back to raw textContent.
      // display: contents has no box of its own, but its text can still render.
      const hasRenderedBox = (element: Element): boolean => {
        let box = element;
        while (box.parentElement && getComputedStyle(box).display === 'contents') {
          box = box.parentElement;
        }
        return box.checkVisibility();
      };
      const renderedText = (element: HTMLElement): string =>
        hasRenderedBox(element) ? element.innerText : '';
      const contentSelectors = [
        ...selectors.content.split(',').map(selector => selector.trim()),
        '#app',
        '#root',
        '[data-reactroot]',
        '.app',
      ];
      let contentElement = document.body;
      for (const selector of contentSelectors) {
        const element = document.querySelector(selector);
        if (element instanceof HTMLElement && renderedText(element).trim()) {
          contentElement = element;
          break;
        }
      }

      // Batch layout reads before inserting markers. Keep hidden fragments in
      // place until after innerText so sibling selectors still match.
      const headings: { heading: HTMLElement; first: Text }[] = [];
      const hiddenHeadings: HTMLElement[] = [];
      const hiddenElements = new Set<Element>();
      document.querySelectorAll(selectors.headings).forEach(heading => {
        if (!(heading instanceof HTMLElement)) return;
        const walker = document.createTreeWalker(heading);
        let first: Text | undefined;
        // Walk through hidden elements: a descendant can restore visibility.
        for (let node: Node | null = heading; node; node = walker.nextNode()) {
          if (node instanceof Element) {
            const style = getComputedStyle(node);
            if (
              style.visibility !== 'visible' ||
              style.getPropertyValue('content-visibility') === 'hidden' ||
              !hasRenderedBox(node)
            ) {
              hiddenElements.add(node);
            }
          } else if (
            node instanceof Text &&
            node.parentElement &&
            !hiddenElements.has(node.parentElement)
          ) {
            if (!first && node.data.trim()) first = node;
          }
        }
        if (!first) {
          hiddenHeadings.push(heading);
        } else if (heading.matches('h1,h2,h3,h4,h5,h6')) {
          headings.push({ heading, first });
        }
      });

      // The marker must inherit the first visible fragment's style, even
      // when the heading itself has visibility: hidden.
      const markers = headings.map(({ first }, index) => {
        const node = document.createTextNode(`~${selectors.marker}~${index}~`);
        first.before(node);
        return node;
      });
      const pattern = new RegExp(`~${selectors.marker}~\\d+~`, 'gi');
      const normalize = (text: string): string =>
        text.replace(pattern, '').replace(/\s+/g, ' ').trim();
      let markedText = renderedText(contentElement);
      let textContent = normalize(markedText);
      // Some sites place the useful text outside the first matching content
      // selector. Use visible body text and its HTML when it is more complete.
      if (contentElement !== document.body && textContent.length < selectors.bodyTextThreshold) {
        const markedBody = renderedText(document.body);
        const bodyText = normalize(markedBody);
        if (bodyText.length > textContent.length) {
          contentElement = document.body;
          textContent = bodyText;
          markedText = markedBody;
        }
      }
      markers.forEach((node, index) => {
        node.remove();
        headings[index].heading.setAttribute('data-' + selectors.marker, String(index));
      });
      hiddenHeadings.forEach(heading => heading.remove());
      // Discard only direct text and hidden formatting (e.g. links). Keep
      // child elements so visible descendants retain their original case.
      for (const element of hiddenElements) {
        const children = Array.from(element.children);
        if (element.matches(selectors.headings)) element.replaceChildren(...children);
        else element.replaceWith(...children);
      }
      document.querySelectorAll(selectors.deferred).forEach(element => element.remove());

      const sectionPaths: string[] = [];
      const collectSection = (heading: Element): void => {
        if (!(heading instanceof HTMLElement)) return;
        const text = heading.textContent?.trim();
        if (text) sectionPaths.push(text);
      };
      contentElement.querySelectorAll(selectors.headings).forEach(collectSection);
      if (sectionPaths.length === 0) {
        document.querySelectorAll(selectors.headings).forEach(collectSection);
      }

      const cleanedHtml = contentElement.innerHTML;
      if (
        cleanedHtml.length > selectors.maxBytes ||
        markedText.length > selectors.maxBytes ||
        sectionPaths.reduce((sum, heading) => sum + heading.length, 0) > selectors.maxBytes
      )
        return null;
      return {
        title,
        markedText,
        excerpt:
          textContent.length > 300
            ? textContent.substring(0, 300).trim() + '...'
            : textContent || undefined,
        sectionPaths,
        lang,
        contentLength: textContent.length,
        cleanedHtml,
      };
    },
    {
      maxBytes: budget.limits.decodedBytes,
      allNonTextual: ALL_NON_TEXTUAL_SELECTORS,
      deferred: `head, ${STYLE_SELECTORS}`,
      noise: NOISE_SELECTORS,
      pageHeaders: PAGE_HEADER_SELECTORS,
      content: CONTENT_SELECTORS,
      headings: HEADING_SELECTORS,
      bodyTextThreshold: SPA_EXTRACTION_OPTIONS.bodyTextThreshold,
      marker,
    }
  );
  requireLimit(
    extractedData !== null &&
      Buffer.byteLength(extractedData.cleanedHtml) <= budget.limits.decodedBytes &&
      Buffer.byteLength(extractedData.markedText) <= budget.remaining('textBytes')
  );
  return { ...extractedData, renderedHtml, marker };
}

export function stripHeadingMarkers(
  text: string,
  marker: string
): { textContent: string; headingOffset: (heading: Element) => number | undefined } {
  const offsets = new Map<string, number>();
  const parts = text.split(new RegExp(`~${marker}~(\\d+)~`, 'i'));
  const spans = [parts[0]];
  let length = parts[0].length;
  // Whitespace on either side of a marker becomes a single word boundary.
  for (let i = 1; i < parts.length; i += 2) {
    const tail = parts[i + 1];
    if (length && tail.startsWith(' ') && !spans[spans.length - 1].endsWith(' ')) {
      spans.push(' ');
      length++;
    }
    offsets.set(parts[i], length);
    const span = tail.trimStart();
    if (span) spans.push(span);
    length += span.length;
  }
  return {
    textContent: spans.join('').trimEnd(),
    headingOffset: (heading): number | undefined =>
      offsets.get(heading.getAttribute('data-' + marker) ?? ''),
  };
}

export async function extractWithSpa(
  html: string,
  options: ExtractorOptions
): Promise<ExtractionResult> {
  if (!capabilityState().capabilities.browserExtraction) throw new BrowserFailureError();
  return withPage(async token => {
    const { prepareSpa } = await import('../pageProcessor');
    return prepareSpa(html, options.url, token);
  });
}

export function convertRendered(
  extractedData: RenderedPageData,
  browserSettled: boolean
): ExtractionResult {
  const { markedText, marker, cleanedHtml, ...data } = extractedData;
  const normalized = markedText.replace(/\s+/g, ' ').trim();
  const cleaned = stripHeadingMarkers(cleanRenderedCssFromText(normalized), marker);
  const { textContent, headingOffset } = cleaned.textContent
    ? cleaned
    : stripHeadingMarkers(normalized, marker);
  return {
    ...data,
    textContent,
    ...convertWithTextHeadings(cleanedHtml || `<div>${textContent}</div>`, headingOffset),
    extractionMethod: 'browser' as const,
    browserSettled,
    note: 'Content extracted using browser rendering for JavaScript-heavy page',
  };
}

export async function renderSpa(
  html: string,
  options: ExtractorOptions,
  visibleTextLength: number,
  token?: PageToken
) {
  const logger = createChildLogger(options.correlationId || 'unknown');

  return withAcquisition('render', new URL(options.url).href, token, async () => {
    assertPublicHttpUrl(options.url);
    try {
      return await withBrowser(async browser => {
        const context = await withTimeout(
          browser.newContext({
            ...browserContextOptions(SPA_EXTRACTION_OPTIONS.viewport, true),
            userAgent: SPA_EXTRACTION_OPTIONS.userAgent,
            locale: SPA_EXTRACTION_OPTIONS.locale,
            timezoneId: SPA_EXTRACTION_OPTIONS.timezoneId,
            deviceScaleFactor: SPA_EXTRACTION_OPTIONS.deviceScaleFactor,
            extraHTTPHeaders: SPA_EXTRACTION_OPTIONS.extraHTTPHeaders,
            ignoreHTTPSErrors: SPA_EXTRACTION_OPTIONS.ignoreHTTPSErrors,
          }),
          TIMEOUTS.CONTEXT_CREATION,
          'Context creation timeout'
        );

        const check = await guardBrowserContext(context);
        await installBrowserInitScript(context, SPA_CLIENT_HINTS);
        await context.addInitScript(
          fingerprint => {
            Object.defineProperty(navigator, 'webdriver', {
              get: () => undefined,
              configurable: true,
            });
            Object.defineProperty(navigator, 'languages', {
              get: () => fingerprint.languages,
              configurable: true,
            });
            Object.defineProperty(navigator, 'hardwareConcurrency', {
              get: () => fingerprint.hardwareConcurrency,
              configurable: true,
            });
            const plugins = fingerprint.plugins.map(name => ({ name }));
            Object.defineProperty(navigator, 'plugins', {
              get: () => plugins,
              configurable: true,
            });
            const chromeWindow = window as Window & { chrome?: { runtime?: object } };
            if (!chromeWindow.chrome) {
              Object.defineProperty(chromeWindow, 'chrome', {
                value: { runtime: {} },
                configurable: true,
              });
            } else if (!chromeWindow.chrome.runtime) {
              Object.defineProperty(chromeWindow.chrome, 'runtime', {
                value: {},
                configurable: true,
              });
            }
          },
          {
            languages: SPA_EXTRACTION_OPTIONS.navigatorLanguages,
            plugins: SPA_EXTRACTION_OPTIONS.navigatorPlugins,
            hardwareConcurrency: SPA_EXTRACTION_OPTIONS.hardwareConcurrency,
          }
        );

        const page = await context.newPage();
        try {
          const navigateFirst = visibleTextLength < SPA_EXTRACTION_OPTIONS.shellTextThreshold;
          let browserSettled = false;
          if (navigateFirst) {
            logger.debug(
              { event: 'spa_navigate_first', visibleTextLength, url: options.url },
              'Navigating to URL for thin HTML shell'
            );
            await navigate(check, page, options.url);
            browserSettled = true;
          } else {
            logger.debug(
              { event: 'spa_content_setting' },
              'Setting HTML content and waiting for JavaScript execution'
            );
            await withTimeout(
              page.setContent(html, {
                waitUntil: 'domcontentloaded',
                timeout: TIMEOUTS.SET_CONTENT,
              }),
              TIMEOUTS.SET_CONTENT_RACE,
              'setContent timeout'
            );

            logger.debug({ event: 'spa_wait_content' }, 'Waiting for dynamic content to render');
            try {
              await withTimeout(
                page.waitForFunction(
                  () => {
                    const appElement =
                      document.querySelector('#app') ||
                      document.querySelector('#root') ||
                      document.querySelector('[data-reactroot]') ||
                      document.querySelector('main');
                    return !!appElement && (appElement.textContent?.trim().length || 0) > 50;
                  },
                  undefined,
                  { timeout: TIMEOUTS.WAIT_FOR_FUNCTION }
                ),
                TIMEOUTS.WAIT_FOR_FUNCTION_RACE,
                'waitForFunction timeout'
              );
              logger.debug({ event: 'spa_content_ready' }, 'Dynamic content detected');
              browserSettled = true;
            } catch (error) {
              logger.debug(
                {
                  event: 'spa_wait_timeout',
                  error: error instanceof Error ? error.message : 'Unknown error',
                },
                'Dynamic content wait timed out, proceeding with current content'
              );
            }
            await page.waitForTimeout(TIMEOUTS.SMALL_WAIT);
          }

          logger.debug(
            { event: 'spa_content_extraction' },
            'Extracting content from rendered page'
          );
          let extractedData = await extractRenderedPage(page);
          let method = navigateFirst ? 'navigation' : 'setContent';
          const minContentThreshold = 500;
          if (extractedData.contentLength < minContentThreshold) {
            const insufficientContentMessage = `SPA extraction produced insufficient content: ${extractedData.contentLength} < ${minContentThreshold} characters`;
            if (!navigateFirst) {
              logger.debug(
                {
                  event: 'spa_insufficient_content',
                  contentLength: extractedData.contentLength,
                  threshold: minContentThreshold,
                  method,
                },
                'Insufficient content from setContent, trying URL navigation'
              );
              await navigate(check, page, options.url, insufficientContentMessage);
              browserSettled = true;
              extractedData = await extractRenderedPage(page);
              method = 'navigation';
            }
            if (extractedData.contentLength < minContentThreshold) {
              throw new ExtractionError(insufficientContentMessage, options.url);
            }
          }

          logger.debug(
            {
              event: 'spa_extraction_success',
              contentLength: extractedData.contentLength,
              sectionCount: extractedData.sectionPaths.length,
              hasTitle: !!extractedData.title,
              language: extractedData.lang,
              method,
            },
            'SPA content extraction completed successfully'
          );

          return { extractedData, browserSettled };
        } finally {
          check();
        }
      });
    } catch (error) {
      if (error instanceof ControlError && error.reason === 'capability_unavailable')
        throw new BrowserFailureError();
      if (
        error instanceof ControlError ||
        error instanceof TimeoutError ||
        error instanceof ExtractionError
      )
        throw error;
      throw new BrowserFailureError();
    }
  });
}
