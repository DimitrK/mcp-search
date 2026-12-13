import { textBytes } from '../core/content/textBytes';
import { type PageToken, withPage, scope, checkDeadline } from '../core/security/budget';
import { flows, admitRecord, eligibleRecord, hasDecision } from '../core/security/policy';
import { createEmbeddingProvider } from '../core/vector/embeddingProvider';
import { assertPublicHttpUrl } from '../core/security/publicHttpUrl';
import type pino from 'pino';
import { getPageText, rememberPageText, type PageText } from '../core/content/pageTextCache';
import { findOnPage } from '../core/content/findOnPage';
import {
  ReadFromPageInput,
  type FindInputType,
  type FindPageOutputType,
  type ReadFromPageInputType,
  type ReadFromPageOutputType,
  type RelevantChunkType,
} from '../mcp/schemas';
import { fetchUrl } from '../core/content/httpContentFetcher';
import { preparePage } from '../core/content/pageProcessor';
import { getDocument, type DocumentRow } from '../core/vector/store/documents';
import { getAllChunksByUrl } from '../core/vector/store/chunks';
import { normalizeUrl } from '../utils/urlValidator';
import { generateCorrelationId } from '../utils/logger';
import { getEnvironment } from '../config/environment';
import { DatabaseError, EmbeddingError } from '../mcp/errors';
import { toolErrorResult, UrlInputError, type WarningCode, type ToolResult } from '../core/errors';
import { sha256Hex } from '../utils/contentHash';
import { SimilaritySearchManager } from '../core/similarity/similaritySearchManager';
import { RelevantChunkMapper } from '../core/similarity/mappers/relevantChunkMapper';
import type { HandlerContext } from '../mcp/mcpServer';

/**
 * Determines if a query parameter is effectively empty
 * Handles: undefined, null, empty string, empty array, arrays with empty/null elements
 */
function isQueryEmpty(query: string | string[] | undefined): boolean {
  if (query === undefined || query === null) return true;
  if (typeof query === 'string') return query.trim() === '';
  if (Array.isArray(query)) {
    return query.length === 0 || query.every(q => !q || (typeof q === 'string' && q.trim() === ''));
  }
  return false;
}

function filterChunksByQuery<T extends { text: string }>(chunks: T[], query: string): T[] {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter(term => term.length > 0);

  return chunks.filter(chunk => {
    const text = chunk.text.toLowerCase();
    return terms.some(term => text.includes(term));
  });
}

const pendingReadsByUrl = new Map<string, Promise<void>>();

async function acquirePageRead(url: string, log: pino.Logger): Promise<() => void> {
  const previous = pendingReadsByUrl.get(url);
  let release!: () => void;
  const pending = new Promise<void>(resolve => {
    release = resolve;
  });
  pendingReadsByUrl.set(url, pending);
  if (previous) log.debug({ reason: 'page_wait' });
  await previous;
  return () => {
    if (pendingReadsByUrl.get(url) === pending) pendingReadsByUrl.delete(url);
    release();
  };
}

async function findResponse(
  input: Pick<ReadFromPageInputType, 'url' | 'includeMetadata'>,
  find: FindInputType,
  page: PageText,
  context?: HandlerContext
) {
  const result = findOnPage(page, find);
  const response: FindPageOutputType = {
    url: input.url,
    title: page.metadata.title,
    ...(input.includeMetadata && { metadata: page.metadata }),
    ...(page.raw && { warnings: ['raw_fallback'], note: page.note }),
    ...result,
  };
  scope().budget.charge('textBytes', textBytes(response));
  await context?.sendProgress(100, 100, 'completed');
  return { content: [{ type: 'text' as const, text: JSON.stringify(response) }] };
}

export async function handleReadFromPage(
  args: unknown,
  logger: pino.Logger,
  context?: HandlerContext
): Promise<{ content: { type: 'text'; text: string }[] } | ToolResult> {
  const input = ReadFromPageInput.parse(args);
  return withPage(async token => {
    const { budget } = scope();
    budget.validateQueries(input.query);
    let url: string;
    try {
      url = normalizeUrl(input.url);
    } catch {
      const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(input.url)?.[0].toLowerCase();
      throw new UrlInputError(
        scheme && ['file:', 'data:', 'javascript:', 'ftp:'].includes(scheme)
          ? 'unsupported_scheme'
          : 'invalid_url'
      );
    }
    assertPublicHttpUrl(url);
    // An eligible snapshot is immutable. Capture it synchronously only when
    // there's no refresh ahead of this read. Recheck after waiting otherwise.
    if (input.find && !input.forceRefresh && !pendingReadsByUrl.has(url)) {
      const page = getPageText(url);
      if (page) {
        budget.charge('textBytes', page.bytes);
        return findResponse(input, input.find, page, context);
      }
    }
    const correlationId = generateCorrelationId();
    const log = logger.child({ correlationId });
    // No shared promise, URL key or cached extraction for transient reads.
    const release = flows().retain ? await acquirePageRead(url, log) : undefined;
    try {
      checkDeadline();
      return await retrieve(input, url, log, correlationId, token, context);
    } finally {
      release?.();
    }
  }).catch(error => toolErrorResult(error));
}

type Matches = ReadFromPageOutputType['queries'];

function lexical(chunks: RelevantChunkType[], queries: string[], max: number): Matches {
  if (!queries.length) return [{ query: '', results: chunks }];
  return queries.map(query => ({
    query,
    results: filterChunksByQuery(chunks, query)
      .slice(0, max)
      .map(chunk => ({ ...chunk, score: 0.5 })),
  }));
}

// Disclosure and retention are independent. If only disclosure is permitted,
// compare vectors within this invocation without opening an index.
async function rankTransient(
  chunks: RelevantChunkType[],
  queries: string[],
  max: number
): Promise<Matches> {
  const env = getEnvironment();
  const provider = await createEmbeddingProvider({
    type: 'http',
    serverUrl: env.EMBEDDING_SERVER_URL,
    apiKey: env.EMBEDDING_SERVER_API_KEY,
    modelName: env.EMBEDDING_MODEL_NAME,
    batchSize: env.EMBEDDING_BATCH_SIZE,
  });
  try {
    const vectors = await provider.embed([...queries, ...chunks.map(c => c.text)], queries.length);
    const dot = (a: number[], b: number[]) => a.reduce((sum, n, i) => sum + n * b[i], 0);
    return queries.map((query, i) => {
      const q = vectors[i];
      const results = chunks
        .map((chunk, j) => {
          const v = vectors[queries.length + j];
          return { ...chunk, score: dot(q, v) / Math.sqrt(dot(q, q) * dot(v, v)) };
        })
        .filter(c => c.score >= env.SIMILARITY_THRESHOLD)
        .sort((a, b) => b.score - a.score)
        .slice(0, max);
      return { query, results };
    });
  } finally {
    await provider.close();
  }
}

async function retrieve(
  input: ReadFromPageInputType,
  url: string,
  log: pino.Logger,
  correlationId: string,
  token: PageToken,
  context?: HandlerContext
) {
  const env = getEnvironment();
  const { budget } = scope();
  const policy = flows(env);
  const warnings: WarningCode[] = [];
  let note: string | undefined;
  const degraded = () => {
    warnings.push('embedding_unavailable');
    note = [note, 'Embedding service unavailable; returning content without semantic search']
      .filter(Boolean)
      .join('. ');
    log.warn({ reason: 'embedding_unavailable' });
  };
  const queries = isQueryEmpty(input.query)
    ? []
    : (Array.isArray(input.query) ? input.query : [input.query!]).filter(q => q.trim());
  await context?.sendProgress(0, 100, 'cache_check');
  if (input.find && !input.forceRefresh && policy.retain) {
    const page = getPageText(url);
    if (page) {
      budget.charge('textBytes', page.bytes);
      return findResponse(input, input.find, page, context);
    }
  }
  const key = 'index:' + url;
  const stored =
    !input.find && !input.forceRefresh && policy.embed && hasDecision(key)
      ? await getDocument(url)
      : null;
  const existing = eligibleRecord(key, stored?.content_hash) ? stored : null;
  await context?.sendProgress(10, 100, 'page_fetch');
  const response = await fetchUrl(url, existing?.etag ? { etag: existing.etag } : {}, token);
  checkDeadline();
  let document: DocumentRow;
  let cachedChunks: Awaited<ReturnType<typeof getAllChunksByUrl>> | undefined;
  let results: Matches | undefined;
  let manager: SimilaritySearchManager | null = null;
  try {
    if (response.notModified) {
      if (!existing?.etag || !eligibleRecord(key, existing.content_hash))
        throw new DatabaseError('unverified_record');
      document = existing;
      budget.charge('textBytes', textBytes(existing.title) + textBytes(existing.metadata));
      cachedChunks = await getAllChunksByUrl(url, { correlationId });
      budget.charge('chunks', cachedChunks.length);
      for (const chunk of cachedChunks)
        budget.charge('textBytes', textBytes(chunk.text) + textBytes(chunk.section_path));
      if (queries.length) {
        manager = await SimilaritySearchManager.create(log, { correlationId });
        if (!manager) degraded();
      }
    } else {
      await context?.sendProgress(30, 100, 'extract');
      const { extraction, metadata, chunks } = await preparePage(
        response.bodyText,
        url,
        !!input.find,
        env.EMBEDDING_TOKENS_SIZE,
        token
      );
      if (extraction.extractionMethod === 'raw') {
        warnings.push('raw_fallback');
        note = extraction.note;
      }
      const page = rememberPageText(url, extraction, metadata);
      if (input.find) return findResponse(input, input.find, page, context);
      const fields = {
        title: metadata.title ?? undefined,
        metadata,
        etag: response.etag,
        last_modified: response.lastModified,
        content_hash: sha256Hex(extraction.textContent),
      };
      document = { ...fields, url, last_crawled: new Date().toISOString() };
      const local = chunks.map(({ id, text, sectionPath }) => ({
        id,
        text,
        sectionPath: sectionPath.length ? [sectionPath.join(' > ')] : undefined,
      }));
      const canEmbed =
        policy.embed && chunks.length + queries.length <= budget.remaining('embeddingInputs');
      if (canEmbed && policy.retain) {
        try {
          await context?.sendProgress(50, 100, 'embed');
          checkDeadline();
          manager = await SimilaritySearchManager.create(log, { correlationId });
          if (!manager) throw new EmbeddingError('unavailable');
          await manager.storeWithEmbeddings(url, chunks, { correlationId, document: fields });
          admitRecord(key, fields.content_hash);
        } catch {
          checkDeadline();
          degraded();
          budget.queries(queries);
          results = lexical(local, queries, input.maxResults);
        }
      } else {
        if (canEmbed && queries.length) {
          try {
            results = await rankTransient(local, queries, input.maxResults);
          } catch {
            checkDeadline();
            degraded();
          }
        } else if (queries.length) {
          budget.queries(queries);
          degraded();
        }
        results ??= lexical(local, queries, input.maxResults);
      }
    }
    if (!results) {
      await context?.sendProgress(70, 100, 'retrieve');
      if (!eligibleRecord(key, document.content_hash)) throw new DatabaseError('unverified_record');
      if (manager && queries.length) {
        try {
          const matches = await manager.searchMultiple(queries, url, input.maxResults, {
            correlationId,
          });
          if (manager.queryFailed) throw new EmbeddingError('unavailable');
          results = queries.map(query => ({
            query,
            results: RelevantChunkMapper.mapChunksToRelevant(matches.get(query) ?? []),
          }));
        } catch {
          checkDeadline();
          degraded();
        }
      }
      if (!results) {
        if (!manager) budget.queries(queries);
        if (!eligibleRecord(key, document.content_hash))
          throw new DatabaseError('unverified_record');
        const all = cachedChunks ?? (await getAllChunksByUrl(url, { correlationId }));
        results = lexical(
          all.map(c => ({ id: c.id, text: c.text, sectionPath: c.section_path?.split('|') })),
          queries,
          input.maxResults
        );
      }
      const current = await getDocument(url, { correlationId });
      if (
        !current ||
        current.content_hash !== document.content_hash ||
        !eligibleRecord(key, current.content_hash)
      )
        throw new DatabaseError('index_invalidated');
    }
    for (const entry of results)
      for (const chunk of entry.results)
        budget.charge('textBytes', textBytes(chunk.text) + textBytes(chunk.sectionPath));
    const payload: ReadFromPageOutputType = {
      url: input.url,
      title: document.metadata ? document.metadata.title : document.title ?? null,
      ...(input.includeMetadata && { metadata: document.metadata ?? null }),
      lastCrawled: document.last_crawled ?? new Date().toISOString(),
      queries: results,
      note,
      ...(warnings.length && { warnings }),
    };
    await context?.sendProgress(100, 100, 'completed');
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(payload, (_key, value) =>
            typeof value === 'bigint' ? value.toString() : value
          ),
        },
      ],
    };
  } finally {
    await manager?.close();
  }
}
