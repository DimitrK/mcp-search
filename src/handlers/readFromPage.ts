import { textBytes } from '../core/content/textBytes';
import { withPage, scope, checkDeadline } from '../core/security/budget';
import { flows, admitRecord, eligibleRecord, hasDecision } from '../core/security/policy';
import { createEmbeddingProvider } from '../core/vector/embeddingProvider';
import { assertPublicHttpUrl } from '../core/security/publicHttpUrl';
import type pino from 'pino';
import { getPageText, rememberPageText, type PageText } from '../core/content/pageTextCache';
import { findOnPage } from '../core/content/findOnPage';
import {
  ContinuationInput,
  ReadFromPageInput,
  type FindInputType,
  type ReadFromPageInputType,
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
import {
  beginRead,
  invalidateContinuations,
  resume,
  type PageState,
} from '../core/security/continuations';
import type { FindPayload, RetrievalInfo } from '../mcp/results/contract';
import { readPage, findPage } from '../mcp/results/pages';
import { runTool, failure } from '../mcp/results/publish';
import { classification } from '../mcp/results/envelope';
import { ControlError, toToolError, UrlInputError, type WarningCode } from '../core/errors';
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

const rawNote = 'Content extraction severely degraded - raw text only, no HTML structure preserved';

async function findResponse(
  input: Pick<ReadFromPageInputType, 'url' | 'includeMetadata'>,
  find: FindInputType,
  page: PageText,
  context?: HandlerContext
) {
  const result = findOnPage(page, find);
  scope().budget.charge('textBytes', textBytes(result.matches));
  const response: FindPayload = {
    sourceId: 's1',
    url: input.url,
    title: page.metadata.title,
    ...(page.raw && { warnings: ['raw_fallback'], note: rawNote }),
    ...result,
    matches: result.matches.map(m => ({ ...m, sourceId: 's1' })),
  };
  if (context?.progressToken !== undefined) await context.sendProgress(100, 100, 'completed');
  return response;
}

export async function handleReadFromPage(
  args: unknown,
  logger: pino.Logger,
  context?: HandlerContext
) {
  const session = context?.session ?? 'direct';
  if (args && typeof args === 'object' && 'cursor' in args) {
    const parsed = ContinuationInput.safeParse(args);
    return runTool(async () => {
      if (!parsed.success) return failure(null, { code: 'invalid_cursor' });
      return withPage(async () => {
        const { state, position } = resume(parsed.data.cursor, session);
        assertPublicHttpUrl(normalizeUrl(state.input.url));
        return readPage(state, session, position, parsed.data.cursor);
      });
    });
  }
  const input = ReadFromPageInput.parse(args);
  return runTool(async () => {
    const page = await loadPage(input, logger, context);
    return 'matches' in page ? findPage(page) : readPage(page, session);
  });
}

// Enrichment consumes typed, eligible evidence under the enclosing call's budget.
export async function loadPage(
  input: ReadFromPageInputType,
  logger: pino.Logger,
  context?: HandlerContext
): Promise<PageState | FindPayload> {
  return withPage(async () => {
    if (classification() === 'confidential') throw new ControlError('disclosure_denied');
    const { budget } = scope();
    budget.queries(input.query);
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
    const generation = flows().retain && !input.find ? beginRead(url) : undefined;
    const release = flows().retain ? await acquirePageRead(url, log) : undefined;
    try {
      checkDeadline();
      return await retrieve(input, url, log, correlationId, generation, context);
    } finally {
      release?.();
    }
  });
}

type Matches = { query: string; results: RelevantChunkType[] }[];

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
    const vectors = await provider.embed([...queries, ...chunks.map(c => c.text)]);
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

// DuckDB returns TIMESTAMP as a microsecond value object, including over IPC.
function crawlTime(value: unknown) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'micros' in value && typeof value.micros === 'bigint')
    return new Date(Number(value.micros / 1000n)).toISOString();
  if (value instanceof Date) return value.toISOString();
  if (value == null) return new Date().toISOString();
  throw new DatabaseError('invalid_timestamp');
}
async function retrieve(
  input: ReadFromPageInputType,
  url: string,
  log: pino.Logger,
  correlationId: string,
  generation: number | undefined,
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
  const response = await fetchUrl(url, existing?.etag ? { etag: existing.etag } : {}, true);
  checkDeadline();
  let document: DocumentRow;
  let cachedChunks: Awaited<ReturnType<typeof getAllChunksByUrl>> | undefined;
  let results: Matches | undefined;
  let manager: SimilaritySearchManager | null = null;
  let partial: RetrievalInfo | undefined;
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
        env.EMBEDDING_TOKENS_SIZE
      );
      if (extraction.extractionMethod === 'raw') {
        warnings.push('raw_fallback');
        note = rawNote;
      }
      const hash = sha256Hex(JSON.stringify([extraction.markdownContent, metadata.title]));
      generation = invalidateContinuations(url, hash, generation);
      const page = rememberPageText(url, extraction, metadata);
      if (input.find) return findResponse(input, input.find, page, context);
      const fields = {
        title: metadata.title ?? undefined,
        metadata,
        etag: response.etag,
        last_modified: response.lastModified,
        content_hash: hash,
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
          if (policy.embed && chunks.length) {
            // Score over the entire eligible document before choosing the
            // subset to embed. Never persist an incomplete index.
            const capacity = Math.max(0, budget.remaining('embeddingInputs') - queries.length);
            const exact = lexical(local, queries, input.maxResults);
            partial = {
              method: 'lexical',
              semanticCoverage: 'partial',
              lexicalCoverage: 'complete',
              totalChunks: chunks.length,
              embeddedChunks: 0,
            };
            results = exact;
            if (capacity) {
              const relevant = new Set(exact.flatMap(q => q.results.map(c => c.id)));
              const candidates = [...local]
                .sort((a, b) => Number(relevant.has(b.id)) - Number(relevant.has(a.id)))
                .slice(0, capacity);
              try {
                const semantic = await rankTransient(candidates, queries, input.maxResults);
                partial.method = 'hybrid';
                partial.embeddedChunks = candidates.length;
                results = exact.map(({ query, results }, i) => {
                  const linked = new Map(semantic[i].results.map(c => [c.id, c]));
                  const matches = results.map(c => linked.get(c.id) ?? c);
                  const known = new Set(matches.map(c => c.id));
                  return {
                    query,
                    results: matches
                      .concat(semantic[i].results.filter(c => !known.has(c.id)))
                      .slice(0, input.maxResults),
                  };
                });
              } catch {
                checkDeadline();
                degraded();
              }
            } else degraded();
          } else degraded();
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
    const degradedSearch = warnings.includes('embedding_unavailable');
    const retrieval: RetrievalInfo = !queries.length
      ? { method: 'document', semanticCoverage: 'not_run', lexicalCoverage: 'not_run' }
      : partial?.method === 'hybrid'
        ? partial
        : degradedSearch
          ? {
              ...partial,
              method: 'lexical',
              lexicalCoverage: 'complete',
              semanticCoverage: partial ? 'partial' : policy.embed ? 'failed' : 'not_run',
              error: toToolError(null, { code: 'embedding_unavailable' }),
            }
          : { method: 'semantic', semanticCoverage: 'complete', lexicalCoverage: 'not_run' };
    const state: PageState = {
      generation: generation ?? 0,
      input,
      hash: document.content_hash!,
      retrieval,
      payload: {
        sourceId: 's1',
        url: input.url,
        title: document.metadata ? document.metadata.title : document.title ?? null,
        lastCrawled: crawlTime(document.last_crawled),
        queries: results.map(({ query, results }) => ({
          query,
          ...(query && !results.length && { outcome: 'no_relevant_content' as const }),
          results: results.map(({ id, text, score, sectionPath }) => ({
            sourceId: 's1',
            id,
            text,
            ...(score !== undefined && { score }),
            ...(sectionPath && { sectionPath }),
          })),
        })),
        ...(note && { note }),
        ...(warnings.length && { warnings }),
      },
    };
    await context?.sendProgress(100, 100, 'completed');
    return state;
  } finally {
    await manager?.close();
  }
}
