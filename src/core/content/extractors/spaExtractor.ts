import type { ExtractionResult, ExtractorOptions } from '../types/extraction';
import { ExtractionError } from '../../../mcp/errors';
import { createChildLogger, withTiming } from '../../../utils/logger';
import {
  HEADING_SELECTORS,
  ALL_NON_TEXTUAL_SELECTORS,
  NOISE_SELECTORS,
  PAGE_HEADER_SELECTORS,
  CONTENT_SELECTORS,
} from './selectors';
import { cleanRenderedCssFromText } from './textCleaner';
import { MarkdownConverter } from './markdownConverter';

// Timeout constants for better maintainability
const TIMEOUTS = {
  BROWSER_LAUNCH: 10000,
  BROWSER_LAUNCH_RACE: 12000,
  CONTEXT_CREATION: 5000,
  SET_CONTENT: 3000,
  SET_CONTENT_RACE: 5000,
  WAIT_FOR_FUNCTION: 2000,
  WAIT_FOR_FUNCTION_RACE: 3000,
  SMALL_WAIT: 200,
  URL_NAVIGATION: 8000,
  URL_NAVIGATION_RACE: 10000,
  URL_WAIT: 1000,
  BROWSER_CLEANUP: 5000,
} as const;

const PLAYWRIGHT_PACKAGE_NAME: string = 'playwright';

interface SpaPlaywright {
  chromium: {
    launch(options: Record<string, unknown>): Promise<SpaBrowser>;
  };
}

interface SpaBrowser {
  newContext(options: Record<string, unknown>): Promise<SpaBrowserContext>;
  close(): Promise<void>;
}

interface SpaBrowserContext {
  newPage(): Promise<SpaPage>;
  close(): Promise<void>;
}

interface SpaPage {
  setContent(
    html: string,
    options: { waitUntil: 'domcontentloaded'; timeout: number }
  ): Promise<void>;
  waitForFunction(pageFunction: () => boolean, options: { timeout: number }): Promise<void>;
  waitForTimeout(timeout: number): Promise<void>;
  evaluate<TArgument, TResult>(
    pageFunction: (argument: TArgument) => TResult | Promise<TResult>,
    argument: TArgument
  ): Promise<TResult>;
  goto(
    url: string,
    options: { waitUntil: 'domcontentloaded'; timeout: number }
  ): Promise<{ status(): number } | null>;
}

function getPlaywrightPackageName(): string {
  return PLAYWRIGHT_PACKAGE_NAME;
}

async function loadPlaywright(): Promise<SpaPlaywright> {
  const playwrightModule = (await import(getPlaywrightPackageName())) as
    | SpaPlaywright
    | { default?: SpaPlaywright };

  if ('default' in playwrightModule && playwrightModule.default) {
    return playwrightModule.default;
  }

  return playwrightModule as SpaPlaywright;
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      timer.unref?.();
      operation.then(resolve, reject);
    });
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function extractWithSpa(
  html: string,
  options: ExtractorOptions
): Promise<ExtractionResult> {
  const logger = createChildLogger(options.correlationId || 'unknown');

  return withTiming(logger, 'spa_extraction', async () => {
    let browser: SpaBrowser | undefined;
    let context: SpaBrowserContext | undefined;
    try {
      // Check if Playwright is available
      let playwright: SpaPlaywright;
      try {
        playwright = await loadPlaywright();
      } catch (error) {
        logger.error(
          {
            event: 'spa_playwright_unavailable',
            error: error instanceof Error ? error.message : 'Unknown error',
            url: options.url,
          },
          'Playwright not available for SPA extraction'
        );
        throw new ExtractionError(
          'Playwright is required for SPA content extraction. Install with: npm install playwright',
          options.url
        );
      }

      logger.debug(
        {
          event: 'spa_browser_launch',
          url: options.url,
          htmlLength: html.length,
        },
        'Launching browser for SPA content extraction'
      );

      // Launch browser with aggressive timeouts and performance optimizations
      browser = await withTimeout(
        playwright.chromium.launch({
          headless: true,
          timeout: TIMEOUTS.BROWSER_LAUNCH,
          args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--disable-gpu',
            '--disable-extensions',
            '--disable-default-apps',
            '--disable-background-networking',
          ],
        }),
        TIMEOUTS.BROWSER_LAUNCH_RACE,
        'Browser launch timeout'
      );

      context = await withTimeout(
        browser.newContext({
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          locale: 'en-US',
          viewport: { width: 1280, height: 720 },
          ignoreHTTPSErrors: true,
        }),
        TIMEOUTS.CONTEXT_CREATION,
        'Context creation timeout'
      );

      const page = await context.newPage();

      try {
        logger.debug(
          { event: 'spa_content_setting' },
          'Setting HTML content and waiting for JavaScript execution'
        );

        // Set the HTML content with aggressive timeout
        await withTimeout(
          page.setContent(html, {
            waitUntil: 'domcontentloaded',
            timeout: TIMEOUTS.SET_CONTENT,
          }),
          TIMEOUTS.SET_CONTENT_RACE,
          'setContent timeout'
        );

        // Wait for dynamic content with shorter timeout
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

                if (!appElement) return false;

                const content = appElement.textContent?.trim() || '';
                return content.length > 50;
              },
              { timeout: TIMEOUTS.WAIT_FOR_FUNCTION }
            ),
            TIMEOUTS.WAIT_FOR_FUNCTION_RACE,
            'waitForFunction timeout'
          );

          logger.debug({ event: 'spa_content_ready' }, 'Dynamic content detected');
        } catch (error) {
          logger.debug(
            {
              event: 'spa_wait_timeout',
              error: error instanceof Error ? error.message : 'Unknown error',
            },
            'Dynamic content wait timed out, proceeding with current content'
          );
        }

        // Short wait for remaining operations
        await page.waitForTimeout(TIMEOUTS.SMALL_WAIT);

        logger.debug({ event: 'spa_content_extraction' }, 'Extracting content from rendered page');

        // Extract content after JavaScript execution
        const extractedData = await page.evaluate(
          (selectors: {
            ALL_NON_TEXTUAL_SELECTORS: string;
            NOISE_SELECTORS: string;
            PAGE_HEADER_SELECTORS: string;
            CONTENT_SELECTORS: string;
            HEADING_SELECTORS: string;
          }) => {
            // Extract title FIRST, before removing any elements (including <head>)
            const title = document.title || undefined;

            // Remove non-textual elements (similar to other extractors)
            const nonTextualSelectors = selectors.ALL_NON_TEXTUAL_SELECTORS.split(',').map(
              (s: string) => s.trim()
            );

            // Remove multimedia and non-textual elements
            nonTextualSelectors.forEach((selector: string) => {
              document.querySelectorAll(selector).forEach(el => el.remove());
            });

            // Remove noise elements
            const noiseSelectors = selectors.NOISE_SELECTORS.split(',').map((s: string) =>
              s.trim()
            );

            noiseSelectors.forEach((selector: string) => {
              document.querySelectorAll(selector).forEach(el => el.remove());
            });

            // Remove page-level headers
            const pageHeaderSelectors = selectors.PAGE_HEADER_SELECTORS.split(',').map(
              (s: string) => s.trim()
            );
            pageHeaderSelectors.forEach((selector: string) => {
              document.querySelectorAll(selector).forEach(el => el.remove());
            });

            // Extract language
            const lang =
              document.documentElement.lang ||
              document.querySelector('html')?.getAttribute('lang') ||
              undefined;

            // Find content area (prioritize semantic elements)
            const contentSelectors = selectors.CONTENT_SELECTORS.split(',').map((s: string) =>
              s.trim()
            );

            // Add SPA-specific selectors
            const spaSpecificSelectors = ['#app', '#root', '[data-reactroot]', '.app'];
            const allContentSelectors = [...contentSelectors, ...spaSpecificSelectors];

            let contentElement: Element = document.body;
            for (const selector of allContentSelectors) {
              const element = document.querySelector(selector);
              if (element && element.textContent && element.textContent.trim().length > 0) {
                contentElement = element;
                break;
              }
            }

            // Extract text content and fix missing spaces between words
            const rawText = contentElement.textContent || '';

            const textContent = rawText.replace(/\s+/g, ' ').trim();

            // Extract section paths from headings
            const sectionPaths: string[] = [];
            const headings = contentElement.querySelectorAll(selectors.HEADING_SELECTORS);

            headings.forEach(heading => {
              const text = heading.textContent?.trim();
              if (text && text.length > 0) {
                sectionPaths.push(text);
              }
            });

            // If no headings in content area, check entire document
            if (sectionPaths.length === 0) {
              document.querySelectorAll(selectors.HEADING_SELECTORS).forEach(heading => {
                const text = heading.textContent?.trim();
                if (text && text.length > 0) {
                  sectionPaths.push(text);
                }
              });
            }

            // Generate excerpt from first 300 characters
            const excerpt =
              textContent.length > 300
                ? textContent.substring(0, 300).trim() + '...'
                : textContent || undefined;

            return {
              title,
              textContent,
              excerpt,
              sectionPaths,
              lang,
              contentLength: textContent.length,
              cleanedHtml: contentElement.innerHTML, // Capture the cleaned HTML structure
            };
          },
          {
            ALL_NON_TEXTUAL_SELECTORS,
            NOISE_SELECTORS,
            PAGE_HEADER_SELECTORS,
            CONTENT_SELECTORS,
            HEADING_SELECTORS,
          }
        );

        // Content quality validation completed

        // Check content quality - if insufficient, try URL navigation
        const contentLength = extractedData.contentLength || 0;
        const minContentThreshold = 500; // Same threshold as readability

        if (contentLength < minContentThreshold) {
          logger.debug(
            {
              event: 'spa_insufficient_content',
              contentLength,
              threshold: minContentThreshold,
              method: 'setContent',
            },
            'Insufficient content from setContent, trying URL navigation'
          );

          // Try navigating to the actual URL as fallback
          try {
            const response = await withTimeout(
              page.goto(options.url, {
                waitUntil: 'domcontentloaded',
                timeout: TIMEOUTS.URL_NAVIGATION,
              }),
              TIMEOUTS.URL_NAVIGATION_RACE,
              'goto timeout'
            );

            const status = response?.status();
            if (status !== undefined && status >= 400) {
              throw new Error(`URL navigation returned HTTP ${status}`);
            }

            // Wait briefly for any dynamic content
            await page.waitForTimeout(TIMEOUTS.URL_WAIT);

            // Re-extract content after navigation
            const urlExtractedData = await page.evaluate(
              (selectors: {
                ALL_NON_TEXTUAL_SELECTORS: string;
                NOISE_SELECTORS: string;
                PAGE_HEADER_SELECTORS: string;
                CONTENT_SELECTORS: string;
                HEADING_SELECTORS: string;
              }) => {
                // Same extraction logic as before
                const nonTextualSelectors = selectors.ALL_NON_TEXTUAL_SELECTORS.split(',').map(
                  (s: string) => s.trim()
                );
                nonTextualSelectors.forEach((selector: string) => {
                  document.querySelectorAll(selector).forEach(el => el.remove());
                });

                const noiseSelectors = selectors.NOISE_SELECTORS.split(',').map((s: string) =>
                  s.trim()
                );
                noiseSelectors.forEach((selector: string) => {
                  document.querySelectorAll(selector).forEach(el => el.remove());
                });

                const pageHeaderSelectors = selectors.PAGE_HEADER_SELECTORS.split(',').map(
                  (s: string) => s.trim()
                );
                pageHeaderSelectors.forEach((selector: string) => {
                  document.querySelectorAll(selector).forEach(el => el.remove());
                });

                const title = document.title || undefined;
                const lang =
                  document.documentElement.lang ||
                  document.querySelector('html')?.getAttribute('lang') ||
                  undefined;

                const contentSelectors = selectors.CONTENT_SELECTORS.split(',').map((s: string) =>
                  s.trim()
                );
                const spaSpecificSelectors = ['#app', '#root', '[data-reactroot]', '.app'];
                const allContentSelectors = [...contentSelectors, ...spaSpecificSelectors];

                let contentElement: Element = document.body;
                for (const selector of allContentSelectors) {
                  const element = document.querySelector(selector);
                  if (element && element.textContent && element.textContent.trim().length > 0) {
                    contentElement = element;
                    break;
                  }
                }

                // Extract text content and fix missing spaces between words
                const rawText = contentElement.textContent || '';
                const textContent = rawText.replace(/\s+/g, ' ').trim();
                const sectionPaths: string[] = [];
                const headings = contentElement.querySelectorAll(selectors.HEADING_SELECTORS);

                headings.forEach(heading => {
                  const text = heading.textContent?.trim();
                  if (text && text.length > 0) {
                    sectionPaths.push(text);
                  }
                });

                if (sectionPaths.length === 0) {
                  document.querySelectorAll(selectors.HEADING_SELECTORS).forEach(heading => {
                    const text = heading.textContent?.trim();
                    if (text && text.length > 0) {
                      sectionPaths.push(text);
                    }
                  });
                }

                const excerpt =
                  textContent.length > 300
                    ? textContent.substring(0, 300).trim() + '...'
                    : textContent || undefined;

                return {
                  title,
                  textContent,
                  excerpt,
                  sectionPaths,
                  lang,
                  contentLength: textContent.length,
                  cleanedHtml: contentElement.innerHTML, // Capture the cleaned HTML structure
                };
              },
              {
                ALL_NON_TEXTUAL_SELECTORS,
                NOISE_SELECTORS,
                PAGE_HEADER_SELECTORS,
                CONTENT_SELECTORS,
                HEADING_SELECTORS,
              }
            );

            // URL navigation content extracted

            // Check if URL navigation produced better content
            if (urlExtractedData.contentLength >= minContentThreshold) {
              logger.debug(
                {
                  event: 'spa_url_success',
                  contentLength: urlExtractedData.contentLength,
                  sectionCount: urlExtractedData.sectionPaths.length,
                  hasTitle: !!urlExtractedData.title,
                  language: urlExtractedData.lang,
                },
                'URL navigation produced sufficient content'
              );

              // Apply CSS cleaning to URL extracted content
              const cleanedUrlContent = cleanRenderedCssFromText(urlExtractedData.textContent);
              const finalUrlContent = cleanedUrlContent.trim() || urlExtractedData.textContent;

              // Convert the cleaned HTML structure to markdown using MarkdownConverter
              const markdownConverter = new MarkdownConverter();
              const markdownContent = markdownConverter.convertToMarkdown(
                urlExtractedData.cleanedHtml || `<div>${finalUrlContent}</div>`
              );
              const semanticInfo = markdownConverter.extractSemanticInfo(markdownContent);

              return {
                ...urlExtractedData,
                textContent: finalUrlContent,
                markdownContent,
                semanticInfo,
                extractionMethod: 'browser' as const,
                note: 'Content extracted using browser navigation after initial setContent failed',
              };
            } else {
              logger.debug(
                {
                  event: 'spa_url_insufficient',
                  contentLength: urlExtractedData.contentLength,
                  threshold: minContentThreshold,
                },
                'URL navigation also produced insufficient content'
              );
            }
          } catch (urlError) {
            logger.debug(
              {
                event: 'spa_url_failed',
                error: urlError instanceof Error ? urlError.message : 'Unknown error',
              },
              'URL navigation failed'
            );
          }

          // Both setContent and URL navigation failed to produce quality content
          throw new Error(
            `SPA extraction produced insufficient content: ${contentLength} < ${minContentThreshold} characters`
          );
        }

        // Content is sufficient from initial setContent approach
        logger.debug(
          {
            event: 'spa_extraction_success',
            contentLength: extractedData.contentLength,
            sectionCount: extractedData.sectionPaths.length,
            hasTitle: !!extractedData.title,
            language: extractedData.lang,
            method: 'setContent',
          },
          'SPA content extraction completed successfully'
        );

        // Apply CSS cleaning to the extracted text content in Node.js context
        const cleanedTextContent = cleanRenderedCssFromText(extractedData.textContent);

        // Fallback: if CSS cleaning removed everything, use the original text
        const finalTextContent = cleanedTextContent.trim() || extractedData.textContent;

        // Convert the cleaned HTML structure to markdown using MarkdownConverter
        const markdownConverter = new MarkdownConverter();
        const markdownContent = markdownConverter.convertToMarkdown(
          extractedData.cleanedHtml || `<div>${finalTextContent}</div>`
        );
        const semanticInfo = markdownConverter.extractSemanticInfo(markdownContent);

        const result: ExtractionResult = {
          ...extractedData,
          textContent: finalTextContent,
          markdownContent,
          semanticInfo,
          extractionMethod: 'browser',
          excerpt: extractedData.excerpt,
          note: 'Content extracted using browser rendering for JavaScript-heavy page',
        };

        return result;
      } finally {
        // Always clean up browser resources properly
        logger.debug({ event: 'spa_browser_cleanup' }, 'Cleaning up browser resources');
        try {
          // Clean up browser resources sequentially - context first, then browser
          if (context) {
            await context.close();
          }
          if (browser) {
            await browser.close();
          }
        } catch (cleanupError) {
          logger.warn(
            {
              event: 'spa_cleanup_failed',
              error: cleanupError instanceof Error ? cleanupError.message : 'Unknown cleanup error',
            },
            'Browser cleanup failed - attempting forced cleanup'
          );
          // Force close if possible
          try {
            await browser?.close();
          } catch {
            // Ignore final cleanup errors
          }
        }
      }
    } catch (error) {
      logger.error(
        {
          event: 'spa_extraction_error',
          error: error instanceof Error ? error.message : 'Unknown error',
          url: options.url,
        },
        'SPA extraction failed'
      );

      throw new ExtractionError(
        error instanceof Error ? error.message : 'Unknown SPA extraction error',
        options.url
      );
    }
  });
}
