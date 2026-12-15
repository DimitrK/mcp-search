import { decide, withProvenance } from '../security/provenance';
import { sha256Hex } from '../../utils/contentHash';
import { chargePreparedChunks } from './chunkBudget';
import { textBytes } from './textBytes';
import { canExtractInline } from './inlineExtraction';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { extractMetadata } from './metadata';
import { semanticChunker } from './chunker';
import {
  type PageToken,
  withCall,
  checkDeadline,
  onCancel,
  requireLimit,
  scope,
  track,
} from '../security/budget';
import { extractWithReadability } from './extractors/readabilityExtractor';
import { extractWithCheerio } from './extractors/cheerioExtractor';
import {
  renderSpa,
  convertRendered,
  extractWithSpa,
  getVisibleHtmlTextLength,
  SPA_EXTRACTION_OPTIONS,
} from './extractors/spaExtractor';
import { extractWithRaw } from './extractors/rawExtractor';
import type { ExtractionResult, ExtractorOptions } from './types/extraction';
import { createChildLogger, generateCorrelationId, withTiming } from '../../utils/logger';
import { BrowserFailureError, ControlError, CredentialDetectedError } from '../errors';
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

function isRenderError(error: unknown) {
  return (
    error instanceof BrowserFailureError ||
    error instanceof TimeoutError ||
    error instanceof ExtractionError
  );
}

async function runExtractors(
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
      if (
        cause instanceof CredentialDetectedError ||
        (cause instanceof ControlError && cause.reason === 'limit_exceeded')
      )
        throw cause;
      browserError = cause;
      logger.warn({ cause }, 'Browser extraction failed');
    }

    try {
      const raw = await extractWithRaw(html, extractorOptions);
      if (raw.textContent.trim()) return raw;
    } catch (cause) {
      logger.warn({ cause }, 'Raw extraction failed');
    }

    if (isRenderError(browserError)) throw browserError;
    throw new ExtractionError('No usable page text', url);
  });
}

interface Job {
  html: string;
  url: string;
  find: boolean;
  maxTokens: number;
  maxChunks: number;
  maxText: number;
}

async function processPage(job: Job, render: () => Promise<ExtractionResult>) {
  const { html, url, maxChunks, maxTokens, maxText } = job;
  const extraction = await runExtractors(html, url, { render });
  let bytes = textBytes(extraction);
  requireLimit(bytes <= maxText);
  const metadata = extractMetadata(extraction.renderedHtml ?? html, { url, extraction });
  bytes += textBytes(metadata) + (job.find ? 0 : textBytes(metadata.title));
  requireLimit(bytes <= maxText);
  const chunks = job.find
    ? []
    : semanticChunker.chunk(extraction, { maxTokens, overlapPercentage: 15, maxChunks }, url);
  const pageBytes = bytes;
  for (const chunk of chunks) {
    bytes += textBytes(chunk.text) + textBytes(chunk.sectionPath.join(' > '));
    requireLimit(bytes <= maxText);
  }
  return { extraction, metadata, chunks, bytes, pageBytes };
}

type Processed = Awaited<ReturnType<typeof processPage>>;
type ExtractionJob = { html: string; url: string; spa: boolean };
type Reply =
  | { kind: 'render'; visible: number }
  | { kind: 'limit' | 'failed' }
  | { kind: 'result'; value: Processed | ExtractionResult };

// DOM parsers and synchronous regular expressions can't observe AbortSignal.
// Use a disposable worker for large or structurally dense inputs. It has no
// endpoint credentials, shared page state or browser authority.
async function isolated(job: Job, token?: PageToken): Promise<Processed>;
async function isolated(job: ExtractionJob, token?: PageToken): Promise<ExtractionResult>;
async function isolated(
  job: Job | ExtractionJob,
  token?: PageToken
): Promise<Processed | ExtractionResult> {
  const { signal } = scope();
  const source = import.meta.url.endsWith('.ts');
  const path = source
    ? new URL('./pageProcessor.ts', import.meta.url)
    : new URL(import.meta.url.replace(/^(.*\/dist\/).*$/, '$1core/content/pageProcessor.js'));
  const worker = new Worker(
    source ? "require('tsx/cjs');require(require('node:worker_threads').workerData.path)" : path,
    {
      eval: source,
      execArgv: [],
      env: { NODE_ENV: 'production' },
      workerData: { job, path: fileURLToPath(path), type: 'process_page' },
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    }
  );
  let stopped: Promise<number> | undefined;
  const stop = () => (stopped ??= worker.terminate());
  const detach = onCancel(stop);
  try {
    return await new Promise<Processed | ExtractionResult>((resolve, reject) => {
      let renderError: unknown;
      const fail = () => reject(new ExtractionError('processing_failed'));
      worker.once('exit', fail);
      worker.once('error', fail);
      worker.on('message', (message: Reply) => {
        if (signal.aborted) return;
        if (message.kind === 'render') {
          track(renderSpa(job.html, { url: job.url }, message.visible, token))
            .then(
              result => worker.postMessage(result),
              error => {
                if (
                  ('spa' in job && job.spa) ||
                  error instanceof CredentialDetectedError ||
                  (error instanceof ControlError && error.reason === 'limit_exceeded')
                )
                  reject(error);
                else {
                  // Let the worker try raw text. Keep the typed error here in
                  // case that fallback also fails, without cloning it over IPC.
                  renderError = error;
                  worker.postMessage(null);
                }
              }
            )
            .catch(fail);
        } else if (message.kind === 'result') resolve(message.value);
        else if (message.kind === 'limit') reject(new ControlError('limit_exceeded'));
        else if (isRenderError(renderError)) reject(renderError);
        else if ('spa' in job) reject(new BrowserFailureError());
        else fail();
      });
    });
  } finally {
    await stop();
    detach();
  }
}

if (parentPort && workerData?.type === 'process_page') {
  const port = parentPort;
  const render = () =>
    new Promise<ExtractionResult>((resolve, reject) => {
      port.once('message', result => {
        if (!result) return reject(new BrowserFailureError());
        try {
          resolve(convertRendered(result.extractedData, result.browserSettled));
        } catch {
          reject(new BrowserFailureError());
        }
      });
      port.postMessage({ kind: 'render', visible: getVisibleHtmlTextLength(workerData.job.html) });
    });
  const { job } = workerData;
  const task =
    'spa' in job
      ? job.spa
        ? render()
        : runExtractors(job.html, job.url, { render })
      : processPage(job, render);
  task.then(
    value => port.postMessage({ kind: 'result', value }),
    error => port.postMessage({ kind: error instanceof ControlError ? 'limit' : 'failed' })
  );
}

export function extractContent(
  html: string,
  url: string,
  options?: { correlationId?: string }
): Promise<ExtractionResult> {
  return withCall(async () => {
    requireLimit(Buffer.byteLength(html) <= scope().budget.limits.decodedBytes);
    const result = canExtractInline(html)
      ? await runExtractors(html, url, { correlationId: options?.correlationId })
      : await isolated({ html, url, spa: false });
    scope().budget.charge('textBytes', textBytes(result));
    return result;
  });
}

export async function prepareSpa(html: string, url: string, token?: PageToken) {
  checkDeadline();
  const extraction = await isolated({ html, url, spa: true }, token);
  scope().budget.charge('textBytes', textBytes(extraction));
  return extraction;
}

export async function preparePage(
  html: string,
  url: string,
  find: boolean,
  maxTokens: number,
  token?: PageToken
) {
  checkDeadline();
  const { budget } = scope();
  const job = {
    html,
    url,
    find,
    maxTokens,
    maxChunks: budget.remaining('chunks'),
    maxText: budget.remaining('textBytes'),
  };
  const inline = canExtractInline(html);
  requireLimit(job.maxText > 0 && (find || job.maxChunks > 0));
  const result = await (
    inline
      ? processPage(job, async () => {
          throw new BrowserFailureError();
        })
      : isolated(job, token)
  ).catch(error => {
    // A worker that hits a cap cannot report exact partial work. Don't spend
    // the same allowance again on subsequent enrichment pages.
    if (error instanceof ControlError && error.reason === 'limit_exceeded') {
      budget.charge('textBytes', budget.remaining('textBytes'));
      budget.charge('chunks', budget.remaining('chunks'));
    }
    throw error;
  });
  budget.charge('textBytes', result.pageBytes);
  // Extraction workers have no deployment configuration. Bind the returned
  // document and every derivative to the trusted caller's decision here.
  const provenance = decide(sha256Hex(result.extraction.textContent), result.extraction.provenance);
  const extraction = withProvenance({ ...result.extraction }, provenance);
  const chunks = result.chunks.map(chunk => ({ ...chunk, provenance }));
  chargePreparedChunks(chunks);
  return { ...result, extraction, chunks };
}
