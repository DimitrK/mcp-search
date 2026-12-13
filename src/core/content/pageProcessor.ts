import { Worker, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { extractContent } from './htmlContentExtractor';
import { extractWithSpa } from './extractors/spaExtractor';
import { extractMetadata } from './metadata';
import { semanticChunker } from './chunker';
import { checkDeadline, requireLimit, scope } from '../security/budget';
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
  let bytes =
    Buffer.byteLength(extraction.textContent) + Buffer.byteLength(extraction.markdownContent);
  requireLimit(bytes <= maxText);
  const metadata = extractMetadata(extraction.renderedHtml ?? html, { url, extraction });
  const chunks = job.find
    ? []
    : semanticChunker.chunk(extraction, { maxTokens, overlapPercentage: 15, maxChunks }, url);
  for (const chunk of chunks) {
    bytes +=
      Buffer.byteLength(chunk.text) +
      chunk.sectionPath.reduce((total, part) => total + Buffer.byteLength(part), 0);
    requireLimit(bytes <= maxText);
  }
  return { extraction, metadata, chunks, bytes };
}

type Processed = Awaited<ReturnType<typeof processPage>>;
type Reply =
  | { kind: 'render' }
  | { kind: 'limit' | 'failed' }
  | { kind: 'result'; value: Processed };

// DOM parsers and synchronous regular expressions can't observe AbortSignal.
// Use a disposable worker for large or structurally dense inputs. It has no
// endpoint credentials, shared page state or browser authority.
async function isolated(job: Job, render: () => Promise<ExtractionResult>): Promise<Processed> {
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
  const stop = () => {
    void worker.terminate();
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await new Promise<Processed>((resolve, reject) => {
      const fail = () => reject(new ExtractionError('processing_failed'));
      worker.once('exit', fail);
      worker.once('error', fail);
      worker.on('message', (message: Reply) => {
        if (signal.aborted) return;
        if (message.kind === 'render') {
          render()
            .then(
              result => worker.postMessage(result),
              error => {
                if (error instanceof ControlError && error.reason === 'limit_exceeded')
                  reject(error);
                else worker.postMessage(null);
              }
            )
            .catch(fail);
        } else if (message.kind === 'result') resolve(message.value);
        else if (message.kind === 'limit') reject(new ControlError('limit_exceeded'));
        else fail();
      });
    });
  } finally {
    signal.removeEventListener('abort', stop);
    await worker.terminate();
  }
}

if (parentPort && workerData?.type === 'process_page') {
  const port = parentPort;
  const render = () =>
    new Promise<ExtractionResult>((resolve, reject) => {
      port.once('message', result =>
        result ? resolve(result) : reject(new BrowserFailureError())
      );
      port.postMessage({ kind: 'render' });
    });
  processPage(workerData.job, render).then(
    value => port.postMessage({ kind: 'result', value }),
    error => port.postMessage({ kind: error instanceof ControlError ? 'limit' : 'failed' })
  );
}

export async function preparePage(html: string, url: string, find: boolean, maxTokens: number) {
  checkDeadline();
  const { budget } = scope();
  const job = {
    html,
    url,
    find,
    maxTokens,
    maxChunks: budget.limits.chunks - budget.used.chunks,
    maxText: budget.limits.textBytes - budget.used.textBytes,
  };
  const render = () => extractWithSpa(html, { url });
  const run = html.length > 32768 || (html.match(/</g)?.length ?? 0) > 512 ? isolated : processPage;
  requireLimit(job.maxText > 0 && (find || job.maxChunks > 0));
  const result = await run(job, render).catch(error => {
    // A worker that hits a cap cannot report exact partial work. Don't spend
    // the same allowance again on subsequent enrichment pages.
    if (error instanceof ControlError && error.reason === 'limit_exceeded') {
      budget.used.textBytes = budget.limits.textBytes;
      budget.used.chunks = budget.limits.chunks;
    }
    throw error;
  });
  budget.charge('textBytes', result.bytes);
  budget.charge('chunks', result.chunks.length);
  return result;
}
