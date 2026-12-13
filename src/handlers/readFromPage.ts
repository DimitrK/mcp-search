import {
  settleQueries,
  resolveQuery,
  allPathsMissed,
  type SemanticAttempts,
} from '../core/similarity/retrieval';
import { boundedCosine, unitVector } from '../core/vector/validateVector';
import { ceilings } from '../core/security/limits';
import { partitionQueries, requireLimit, type Budget } from '../core/security/budget';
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

function admitQueries(input: ReadFromPageInputType['query'], budget: Budget) {
  const list = Array.isArray(input) ? input : input === undefined ? [] : [input];
  requireLimit(list.length <= ceilings.queries);
  const queries: string[] = [];
  const requested = list
    .filter(q => q.trim())
    .map(query => {
      const fits = Buffer.byteLength(query) <= budget.limits.queryBytes;
      const index =
        fits && queries.length < budget.remaining('queries') ? queries.push(query) - 1 : -1;
      return { query: fits ? query : '', index };
    });
  return { queries, requested };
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

function findResponse(
  input: Pick<ReadFromPageInputType, 'url' | 'includeMetadata'>,
  find: FindInputType,
  page: PageText
) {
  const result = findOnPage(page, find);
  const response: FindPageOutputType = {
    url: input.url,
    title: page.metadata.title,
    ...(input.includeMetadata && { metadata: page.metadata }),
    ...(page.raw && { warnings: ['raw_fallback'], note: page.note }),
    ...result,
  };
  const costs = page.responseBytes;
  const bytes = costs
    ? Buffer.byteLength(input.url) +
      costs.title +
      (input.includeMetadata ? costs.metadata : 0) +
      textBytes(response.matches) +
      textBytes(response.note) +
      textBytes(response.warnings)
    : textBytes(response);
  scope().budget.charge('textBytes', bytes);
  return { content: [{ type: 'text' as const, text: JSON.stringify(response) }] };
}

export async function handleReadFromPage(
  args: unknown,
  logger: pino.Logger,
  context?: HandlerContext,
  signal?: AbortSignal
): Promise<{ content: { type: 'text'; text: string }[] } | ToolResult> {
  const started = performance.now();
  const input = ReadFromPageInput.parse(args);
  const validateUrl = () => {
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
    return url;
  };
  const find = input.find;
  let checkedUrl: string | undefined;
  const cached =
    find && !input.forceRefresh && !context
      ? () => {
          checkedUrl = validateUrl();
          if (pendingReadsByUrl.has(checkedUrl)) return;
          const page = getPageText(checkedUrl);
          if (!page) return;
          scope().budget.charge('textBytes', page.bytes);
          return findResponse(input, find, page);
        }
      : undefined;
  return withPage(
    async token => {
      const admission = admitQueries(input.query, scope().budget);
      const url = checkedUrl ?? validateUrl();
      const correlationId = generateCorrelationId();
      const log = logger.child({ correlationId });
      // No shared promise, URL key or cached extraction for transient reads.
      const release = flows().retain ? await acquirePageRead(url, log) : undefined;
      try {
        checkDeadline();
        return await retrieve(input, url, log, correlationId, token, admission, context);
      } finally {
        release?.();
      }
    },
    { cached, signal, started }
  ).catch(error => toolErrorResult(error));
}

type Matches = ReadFromPageOutputType['queries'];

// Share document vectors, never query failures. Preserve the single-query
// mixed POST (and its retry accounting) when no sibling can be affected.
async function rankTransient(chunks: RelevantChunkType[], queries: string[], max: number) {
  const env = getEnvironment();
  const provider = await createEmbeddingProvider({
    type: 'http',
    serverUrl: env.EMBEDDING_SERVER_URL,
    apiKey: env.EMBEDDING_SERVER_API_KEY,
    modelName: env.EMBEDDING_MODEL_NAME,
    batchSize: env.EMBEDDING_BATCH_SIZE,
  });
  const dot = (a: number[], b: number[]) => a.reduce((sum, n, i) => sum + n * b[i], 0);
  try {
    const texts = chunks.map(c => c.text);
    const prepare = (docs: number[][]) => {
      const dimension = docs[0]?.length;
      const units = docs.map(v => unitVector(v, dimension));
      return { docs: units, dimension, norms: units.map(v => Math.sqrt(dot(v, v))) };
    };
    const shared = queries.length > 1 ? prepare(await provider.embed(texts)) : undefined;
    return await settleQueries(queries, async query => {
      const [queryVector, ...mixed] = shared
        ? await provider.embed([query], 1, shared.dimension)
        : await provider.embed([query, ...texts], 1);
      const { docs, dimension, norms } = shared ?? prepare(mixed);
      const q = unitVector(queryVector, dimension);
      const norm = Math.sqrt(dot(q, q));
      return chunks
        .map((chunk, j) => ({
          ...chunk,
          score: boundedCosine(dot(q, docs[j]) / (norm * norms[j])),
        }))
        .filter(c => c.score >= env.SIMILARITY_THRESHOLD)
        .sort((a, b) => b.score - a.score)
        .slice(0, max);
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
  { queries, requested }: ReturnType<typeof admitQueries>,
  context?: HandlerContext
) {
  const env = getEnvironment();
  const { budget } = scope();
  const policy = flows(env);
  const warnings: WarningCode[] = [];
  let note: string | undefined;
  const degraded = () => {
    warnings.push('embedding_unavailable');
    note = [
      note,
      semantic.some(Boolean)
        ? 'Semantic search unavailable for some queries'
        : 'Embedding service unavailable; returning content without semantic search',
    ]
      .filter(Boolean)
      .join('. ');
    log.warn({ reason: 'embedding_unavailable' });
  };
  await context?.sendProgress(0, 100, 'cache_check');
  if (input.find && !input.forceRefresh && policy.retain) {
    const page = getPageText(url);
    if (page) {
      budget.charge('textBytes', page.bytes);
      const result = findResponse(input, input.find, page);
      await context?.sendProgress(100, 100, 'completed');
      return result;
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
  let eligible: RelevantChunkType[] | undefined;
  let semantic: SemanticAttempts = [];
  let outputBudgets: Budget[] | undefined;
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
      if (input.find) {
        const result = findResponse(input, input.find, page);
        await context?.sendProgress(100, 100, 'completed');
        return result;
      }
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
        policy.embed &&
        chunks.length + Number(queries.length > 0) <= budget.remaining('embeddingInputs');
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
          if (!queries.length) degraded();
          budget.queries(queries);
          eligible = local;
        }
      } else {
        eligible = local;
        if (canEmbed && queries.length) {
          try {
            const ranked = await rankTransient(local, queries, input.maxResults);
            semantic = ranked.attempts;
            outputBudgets = ranked.budgets;
          } catch {
            checkDeadline();
          }
        } else budget.queries(queries);
      }
    }
    if (!eligible) {
      await context?.sendProgress(70, 100, 'retrieve');
      if (!eligibleRecord(key, document.content_hash)) throw new DatabaseError('unverified_record');
      if (manager && queries.length) {
        try {
          const matches = await manager.searchMultiple(queries, url, input.maxResults, {
            correlationId,
          });
          outputBudgets = matches.budgets;
          semantic = matches.attempts.map(
            chunks => chunks && RelevantChunkMapper.mapChunksToRelevant(chunks)
          );
        } catch {
          checkDeadline();
        }
      } else budget.queries(queries);
      if (!eligibleRecord(key, document.content_hash)) throw new DatabaseError('unverified_record');
      const all = cachedChunks ?? (await getAllChunksByUrl(url, { correlationId }));
      eligible = all.map(c => ({
        id: c.id,
        text: c.text,
        sectionPath: c.section_path?.split('|'),
      }));
      const current = await getDocument(url, { correlationId });
      if (
        !current ||
        current.content_hash !== document.content_hash ||
        !eligibleRecord(key, current.content_hash)
      )
        throw new DatabaseError('index_invalidated');
    }

    const results: Matches = requested.length
      ? requested.map(({ query, index }) =>
          resolveQuery(query, semantic[index], index < 0 ? undefined : eligible, input.maxResults)
        )
      : [{ query: '', results: eligible }];
    if (results.some(entry => entry.warnings?.includes('embedding_unavailable'))) degraded();
    if (allPathsMissed(results)) note = [note, 'no_relevant_content'].filter(Boolean).join('. ');
    // Shared page work is already paid for. Debit returned text against
    // the same occurrence that paid for its query vector, including retries.
    const owners = outputBudgets ?? partitionQueries(queries).map(slot => slot.child);
    results.forEach((entry, i) => {
      const bytes = entry.results.reduce(
        (sum, chunk) => sum + textBytes(chunk.text) + textBytes(chunk.sectionPath),
        0
      );
      const owner = owners[requested[i]?.index] ?? budget;
      if (queries.length > 1 && bytes > owner.remaining('textBytes')) {
        // Ranking completed. Preserve its method, outcome and warnings.
        entry.results = [];
        entry.note = 'limit_exceeded';
      } else owner.charge('textBytes', bytes);
    });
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
