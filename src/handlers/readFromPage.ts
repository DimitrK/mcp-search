import {
  settleQueries,
  resolveQuery,
  allPathsMissed,
  type SemanticAttempts,
} from '../core/similarity/retrieval';
import { boundedCosine, unitVector } from '../core/vector/validateVector';
import { deliverEvidence } from '../core/similarity/evidence';
import { textBytes } from '../core/content/textBytes';
import {
  Settlement,
  withCall,
  type PageToken,
  withPage,
  scope,
  checkDeadline,
} from '../core/security/budget';
import {
  flows,
  admitRecord,
  eligibleRecord,
  hasDecision,
  admittedIndexDimension,
} from '../core/security/policy';
import { createEmbeddingProvider } from '../core/vector/embeddingProvider';
import { assertPublicHttpUrl } from '../core/security/publicHttpUrl';
import type pino from 'pino';
import { getPageText, rememberPageText, type PageText } from '../core/content/pageTextCache';
import { findOnPage } from '../core/content/findOnPage';
import {
  ReadFromPageInput,
  type FindInputType,
  ContinuationInput,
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
import type { FindPayload, RetrievalInfo, QueryResult } from '../mcp/results/contract';
import { readPage, findPage } from '../mcp/results/pages';
import { runTool, failure } from '../mcp/results/publish';
import { classification } from '../mcp/results/envelope';
import { ControlError, toToolError, UrlInputError, type WarningCode } from '../core/errors';
import { sha256Hex } from '../utils/contentHash';
import { SimilaritySearchManager } from '../core/similarity/similaritySearchManager';
import { RelevantChunkMapper } from '../core/similarity/mappers/relevantChunkMapper';
import type { HandlerContext } from '../mcp/mcpServer';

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
  const { signal } = scope();
  const finish = () => {
    signal.removeEventListener('abort', finish);
    if (pendingReadsByUrl.get(url) === pending) pendingReadsByUrl.delete(url);
    release();
  };
  if (signal.aborted) finish();
  else signal.addEventListener('abort', finish, { once: true });
  return finish;
}

const rawNote = 'Content extraction severely degraded - raw text only, no HTML structure preserved';

function findResponse(
  input: Pick<ReadFromPageInputType, 'url' | 'includeMetadata'>,
  find: FindInputType,
  page: PageText
) {
  const result = findOnPage(page, find);

  const response: FindPayload = {
    sourceId: 's1',
    url: input.url,
    title: page.metadata.title,
    ...(page.raw && { warnings: ['raw_fallback'], note: rawNote }),
    ...result,
    matches: result.matches.map(m => ({ ...m, sourceId: 's1' })),
  };
  scope().budget.charge('textBytes', textBytes(response));
  return response;
}

export async function handleReadFromPage(
  args: unknown,
  logger: pino.Logger,
  context?: HandlerContext,
  signal?: AbortSignal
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

  return readWith(
    input,
    logger,
    page => ('matches' in page ? findPage(page) : readPage(page, session)),
    context,
    signal
  ).catch(cause => withCall(async () => failure(cause)));
}

// Enrichment consumes typed, eligible evidence under the enclosing call's budget.
export function loadPage(
  input: ReadFromPageInputType,
  logger: pino.Logger,
  context?: HandlerContext
) {
  return readWith(input, logger, page => page, context);
}

function readWith<T>(
  input: ReadFromPageInputType,
  logger: pino.Logger,
  project: (page: PageState | FindPayload) => T,
  context?: HandlerContext,
  signal?: AbortSignal
) {
  const started = performance.now();
  const validateUrl = () => {
    if (classification() === 'confidential') throw new ControlError('disclosure_denied');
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
          return project(findResponse(input, find, page));
        }
      : undefined;
  return withPage(
    async token => {
      const admission = Settlement.forPage(input.query);
      const url = checkedUrl ?? validateUrl();
      const correlationId = generateCorrelationId();
      const log = logger.child({ correlationId });
      // No shared promise, URL key or cached extraction for transient reads.
      const generation = flows().retain && !input.find ? beginRead(url) : undefined;
      const release = flows().retain ? await acquirePageRead(url, log) : undefined;
      try {
        checkDeadline();
        return project(
          await retrieve(input, url, log, correlationId, token, admission, generation, context)
        );
      } finally {
        release?.();
      }
    },
    { cached, signal, started }
  );
}

type Matches = QueryResult[];
function outputBytes(chunks: RelevantChunkType[]) {
  return chunks.reduce(
    (sum, chunk) => sum + textBytes(chunk.text) + textBytes(chunk.sectionPath),
    0
  );
}

// Share document vectors, never query failures. Preserve the single-query
// mixed POST (and its retry accounting) when no sibling can be affected.
async function rankTransient(chunks: RelevantChunkType[], settlement: Settlement, max: number) {
  const { queries } = settlement;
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
      return { docs: units, dimension, squaredNorms: units.map(v => dot(v, v)) };
    };
    const shared =
      queries.length > 1
        ? prepare(await settlement.embedDocuments(() => provider.embed(texts)))
        : undefined;
    return await settleQueries(settlement, async query => {
      const [queryVector, ...mixed] = shared
        ? await provider.embed([query], 1, shared.dimension)
        : await provider.embed([query, ...texts], 1);
      const { docs, dimension, squaredNorms } = shared ?? prepare(mixed);
      const q = unitVector(queryVector, dimension);
      const squaredNorm = dot(q, q);
      return chunks
        .map((chunk, j) => ({
          ...chunk,
          score: boundedCosine(dot(q, docs[j]) / Math.sqrt(squaredNorm * squaredNorms[j])),
        }))
        .filter(c => c.score >= env.SIMILARITY_THRESHOLD)
        .sort((a, b) => b.score - a.score)
        .slice(0, max);
    });
  } finally {
    await provider.close();
  }
}

// DuckDB returns TIMESTAMP as a microsecond value object, including over IPC.
function crawlTime(value: unknown) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'micros' in value) {
    const { micros } = value;
    if (typeof micros === 'bigint' || (typeof micros === 'string' && /^-?\d+$/.test(micros)))
      return new Date(Number(BigInt(micros) / 1000n)).toISOString();
  }
  if (value instanceof Date) return value.toISOString();
  if (value == null) return new Date().toISOString();
  throw new DatabaseError('invalid_timestamp');
}
async function retrieve(
  input: ReadFromPageInputType,
  url: string,
  log: pino.Logger,
  correlationId: string,
  token: PageToken,
  settlement: Settlement,
  generation: number | undefined,
  context?: HandlerContext
): Promise<PageState | FindPayload> {
  const env = getEnvironment();
  const { budget } = scope();
  const policy = flows(env);
  const { queries, requested } = settlement;
  // The lexical preview and final delivery must leave the same space for
  // the response fields, including when JSON escapes limit the text prefix.
  const responseFields = (document: DocumentRow) => ({
    url: input.url,
    title: document.metadata?.title ?? document.title ?? null,
    sourceId: 's1',
    lastCrawled: crawlTime(document.last_crawled),
  });
  const allocate = (payload: { queries: Matches }) => {
    const results = payload.queries;
    deliverEvidence(
      results.map((entry, occurrence) => ({
        query: entry.query,
        source: url,
        occurrence,
        chunks: entry.results,
        truncate: () => {
          entry.note = 'truncated';
        },
      })),
      payload,
      settlement.owners,
      (occurrence, omitEvidence) => {
        const entry = results[occurrence];
        return omitEvidence ? { ...entry, results: [], note: 'limit_exceeded' } : entry;
      }
    );
  };
  const reserveLexical = (chunks: RelevantChunkType[]) => {
    const lexical = queries.map(query => resolveQuery(query, undefined, chunks, input.maxResults));
    const bytes = lexical.map(entry => outputBytes(entry.results));
    // On revalidation the document work is already paid. If a whole match
    // exceeds its share, measure the lexical fallback with the same allocator
    // before reserving. An entry that would still be dropped must not prevent
    // ranking. The preview owns its own result objects and spends nothing.
    if (cachedChunks && !budget.allowance && requested.length > 1) {
      const slots = settlement.slots;
      if (slots.some(({ index, child }) => bytes[index] > child.remaining('textBytes'))) {
        const preview = requested.map(({ query, index }) =>
          index < 0 ? resolveQuery(query, undefined, undefined, input.maxResults) : lexical[index]
        );
        allocate({ ...responseFields(document), queries: preview });
        requested.forEach(({ index }, position) => {
          if (index >= 0) bytes[index] = outputBytes(preview[position].results);
        });
      }
      for (const { index, child } of slots)
        if (bytes[index] <= child.remaining('textBytes')) child.reserveOutput(bytes[index]);
      return;
    }
    settlement.reserveLexical(bytes);
  };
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
  let partial: RetrievalInfo | undefined;
  let unconfigured = false;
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
      reserveLexical(
        cachedChunks.map(c => ({ id: c.id, text: c.text, sectionPath: c.section_path?.split('|') }))
      );
      unconfigured = admittedIndexDimension(url) === 0;
      if (queries.length && !unconfigured) {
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
        note = rawNote;
      }
      const hash = sha256Hex(
        JSON.stringify([extraction.markdownContent ?? extraction.textContent, metadata.title])
      );
      generation = invalidateContinuations(url, hash, generation);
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
        content_hash: hash,
      };
      document = { ...fields, url, last_crawled: new Date().toISOString() };
      const local = chunks.map(({ id, text, sectionPath }) => ({
        id,
        text,
        sectionPath: sectionPath.length ? [sectionPath.join(' > ')] : undefined,
      }));
      reserveLexical(local);
      const canEmbed =
        policy.embed &&
        chunks.length + Number(queries.length > 0) <= budget.remaining('embeddingInputs');
      if (canEmbed && policy.retain) {
        try {
          await context?.sendProgress(50, 100, 'embed');
          checkDeadline();
          manager = await SimilaritySearchManager.create(log, { correlationId });
          if (!manager) throw new EmbeddingError('unavailable');
          const store = () =>
            manager!.storeWithEmbeddings(url, chunks, { correlationId, document: fields });
          if (queries.length) await settlement.embedDocuments(store);
          else await store();
          admitRecord(key, fields.content_hash);
        } catch {
          checkDeadline();
          if (!queries.length) degraded();
          eligible = local;
        }
      } else {
        eligible = local;
        // Rank a bounded subset transiently. Lexical matching always sees the full page.
        let candidates = local;
        if (!canEmbed && policy.embed && queries.length && local.length) {
          const capacity = Math.max(0, budget.remaining('embeddingInputs') - queries.length);
          partial = {
            method: 'lexical',
            semanticCoverage: 'partial',
            lexicalCoverage: 'complete',
            totalChunks: local.length,
            embeddedChunks: 0,
          };
          const hits = new Set(
            queries.flatMap(q =>
              resolveQuery(q, undefined, local, input.maxResults).results.map(c => c.id)
            )
          );
          candidates = [...local]
            .sort((a, b) => Number(hits.has(b.id)) - Number(hits.has(a.id)))
            .slice(0, capacity);
        }
        if (policy.embed && candidates.length && queries.length) {
          try {
            const ranked = await rankTransient(candidates, settlement, input.maxResults);
            semantic = ranked.attempts;
            if (partial && semantic.some(Boolean)) {
              partial.method = 'hybrid';
              partial.embeddedChunks = candidates.length;
            }
          } catch {
            checkDeadline();
          }
        }
      }
    }
    if (!eligible) {
      await context?.sendProgress(70, 100, 'retrieve');
      if (!eligibleRecord(key, document.content_hash)) throw new DatabaseError('unverified_record');
      if (manager && queries.length) {
        try {
          const matches = await manager.searchMultiple(
            queries,
            url,
            input.maxResults,
            {
              correlationId,
            },
            settlement
          );
          semantic = matches.attempts.map(
            chunks => chunks && RelevantChunkMapper.mapChunksToRelevant(chunks)
          );
        } catch {
          checkDeadline();
        }
      }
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

    settlement.chargeLexical();
    const results: Matches = requested.length
      ? requested.map(({ query, index }) =>
          resolveQuery(
            query,
            semantic[index],
            index < 0 ? undefined : eligible,
            input.maxResults,
            unconfigured
          )
        )
      : [{ query: '', results: eligible }];
    if (results.some(entry => entry.warnings?.includes('embedding_unavailable'))) degraded();

    if (!partial && allPathsMissed(results))
      note = [note, 'no_relevant_content'].filter(Boolean).join('. ');
    const payload = {
      ...responseFields(document),
      queries: results,
      note,
      ...(warnings.length && { warnings }),
    };
    // Settlement may shorten a ranked chunk before delivery. Retain the original
    // order and text for a continuation without changing the first page's debit.
    const originals =
      policy.retain && requested.length && !budget.allowance
        ? results.map(q => q.results.map(c => ({ ...c, sourceId: 's1' })))
        : undefined;
    if (requested.length && !budget.allowance) allocate(payload);
    // Web enrichment is intermediate. Its final allocation and debit happen
    // together after the provider's other links have settled.
    if (!budget.allowance) {
      const owners = settlement.owners;
      results.forEach((entry, i) => {
        const bytes = outputBytes(entry.results);
        const owner = owners[i] ?? budget;
        if (requested.length > 1 && bytes > owner.remaining('textBytes')) {
          entry.results = [];
          entry.note = 'limit_exceeded';
        } else owner.charge('textBytes', bytes);
      });
    }

    const degradedSearch = warnings.includes('embedding_unavailable');
    const retrieval: RetrievalInfo = !requested.length
      ? { method: 'document', semanticCoverage: 'not_run', lexicalCoverage: 'not_run' }
      : partial?.method === 'hybrid'
        ? partial
        : degradedSearch
          ? {
              ...partial,
              method: semantic.some(Boolean) ? 'hybrid' : 'lexical',
              lexicalCoverage: 'complete',
              semanticCoverage: partial ? 'partial' : policy.embed ? 'failed' : 'not_run',
              error: toToolError(null, { code: 'embedding_unavailable' }),
            }
          : { method: 'hybrid', semanticCoverage: 'complete', lexicalCoverage: 'complete' };
    const state: PageState = {
      generation: generation ?? 0,
      ...(requested.length > 1 &&
        !budget.allowance && {
          ownerRanks: settlement.owners.map(owner => owner.allowance?.rank),
        }),
      input,
      hash: document.content_hash!,
      retrieval,
      payload: {
        ...payload,
        queries: results.map(entry => ({
          ...entry,
          results: entry.results.map(
            ({ id, text, score, sectionPath, scoreKind, sourceScores }) => ({
              sourceId: 's1',
              id,
              text,
              score,
              sectionPath,
              scoreKind,
              sourceScores,
            })
          ),
        })),
      },
    };
    if (originals && results.some(q => q.note === 'truncated')) {
      state.continuation = state.payload.queries.map((q, i) =>
        q.note === 'truncated' ? { ...q, note: undefined, results: originals[i] } : q
      );
    }
    const notify = async () => context?.sendProgress(100, 100, 'completed');
    void notify().catch(() => {});
    return state;
  } finally {
    await manager?.close();
  }
}
