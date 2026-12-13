import { textBytes } from './textBytes';
import { capabilityState } from '../security/capabilities';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { extractContent } from './htmlContentExtractor';
import { renderSpa, convertRendered, getVisibleHtmlTextLength } from './extractors/spaExtractor';
import { extractMetadata } from './metadata';
import { semanticChunker } from './chunker';
import { type PageToken, checkDeadline, requireLimit, scope, track } from '../security/budget';
import { ControlError, BrowserFailureError } from '../errors';
import { ExtractionError } from '../../mcp/errors';
import type { ExtractionResult } from './types/extraction';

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
  const extraction = await extractContent(html, url, { render });
  let bytes = textBytes(extraction);
  requireLimit(bytes <= maxText);
  const metadata = extractMetadata(extraction.renderedHtml ?? html, { url, extraction });
  bytes += textBytes(metadata) + textBytes(metadata.title);
  requireLimit(bytes <= maxText);
  const chunks = job.find
    ? []
    : semanticChunker.chunk(extraction, { maxTokens, overlapPercentage: 15, maxChunks }, url);
  for (const chunk of chunks) {
    bytes += textBytes(chunk.text) + textBytes(chunk.sectionPath.join(' > '));
    requireLimit(bytes <= maxText);
  }
  return { extraction, metadata, chunks, bytes };
}

type Processed = Awaited<ReturnType<typeof processPage>>;
type SpaJob = { html: string; url: string; spa: true };
type Reply =
  | { kind: 'render'; visible: number }
  | { kind: 'limit' | 'failed' }
  | { kind: 'result'; value: Processed | ExtractionResult };

// DOM parsers and synchronous regular expressions can't observe AbortSignal.
// Use a disposable worker for large or structurally dense inputs. It has no
// endpoint credentials, shared page state or browser authority.
async function isolated(job: Job, token?: PageToken): Promise<Processed>;
async function isolated(job: SpaJob, token?: PageToken): Promise<ExtractionResult>;
async function isolated(
  job: Job | SpaJob,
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
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await new Promise<Processed | ExtractionResult>((resolve, reject) => {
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
                  'spa' in job ||
                  (error instanceof ControlError && error.reason === 'limit_exceeded')
                )
                  reject(error);
                else worker.postMessage(null);
              }
            )
            .catch(fail);
        } else if (message.kind === 'result') resolve(message.value);
        else if (message.kind === 'limit') reject(new ControlError('limit_exceeded'));
        else if ('spa' in job) reject(new BrowserFailureError());
        else fail();
      });
    });
  } finally {
    signal.removeEventListener('abort', stop);
    await stop();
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
  (workerData.job.spa ? render() : processPage(workerData.job, render)).then(
    value => port.postMessage({ kind: 'result', value }),
    error => port.postMessage({ kind: error instanceof ControlError ? 'limit' : 'failed' })
  );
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
  // Only tiny fragments with ample slack can amortize parser startup inline.
  // Browser output has independent size and complexity, so always isolate it.
  const inline =
    Buffer.byteLength(html) <= 256 &&
    (html.match(/</g)?.length ?? 0) <= 8 &&
    scope().end - performance.now() > 250 &&
    !capabilityState().capabilities.browserExtraction;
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
  budget.charge('textBytes', result.bytes);
  budget.charge('chunks', result.chunks.length);
  return result;
}
