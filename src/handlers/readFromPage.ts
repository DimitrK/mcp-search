import { inspectOutbound } from '../core/security/outbound/inspector';
import { holdClaim } from '../transport/deliveryGuard';
import { withProvenance, type Provenance } from '../core/security/provenance';
import { checkDocument, withEmbeddingSource } from '../core/security/persistence';
import { extractions, type Fields } from '../core/security/inbound/coverage';
import {
  settleQueries,
  resolveQuery,
  allPathsMissed,
  retrievalCoverage,
  retrievalMethod,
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
  lexicalReserveMs,
} from '../core/security/budget';
import {
  flows,
  admitRecord,
  eligibleRecord,
  hasDecision,
  indexGeneration,
  indexCommitPending,
  admittedIndexDimension,
} from '../core/security/policy';
import { embedBatches } from '../core/vector/embeddingBatches';
import { createEmbeddingProvider } from '../core/vector/embeddingProvider';
import { assertPublicHttpUrl } from '../core/security/publicHttpUrl';
import type pino from 'pino';
import {
  discardFallbackPageText,
  getPageText,
  preparePageText,
  type PageText,
} from '../core/content/pageTextCache';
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
import { DatabaseError, EmbeddingError, TimeoutError } from '../mcp/errors';
import {
  beginRead,
  invalidateContinuations,
  resume,
  type PageState,
} from '../core/security/continuations';
import { read, type FindPayload, type RetrievalInfo } from '../mcp/results/contract';
import { readPage, findPage } from '../mcp/results/pages';
import { runTool, failure } from '../mcp/results/publish';
import { classification } from '../mcp/results/envelope';
import {
  ControlError,
  CredentialDetectedError,
  toToolError,
  UrlInputError,
  type WarningCode,
} from '../core/errors';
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

function extracted(page: PageText, url: string): Fields {
  return {
    text: page.text ? [page.text] : [],
    metadata: [page.metadata.title ?? '', url, ...page.headings.map(h => h.text)].filter(Boolean),
  };
}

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
  extractions.set(response, extracted(page, input.url));
  scope().budget.charge('textBytes', textBytes(response));
  return withProvenance(response, page.provenance);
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
    page =>
      withProvenance('matches' in page ? findPage(page) : readPage(page, session), page.provenance),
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

type Retrieved = (PageState | FindPayload) & { readonly provenance?: Provenance };

function readWith<T extends object>(
  input: ReadFromPageInputType,
  logger: pino.Logger,
  project: (page: Retrieved) => T,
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
          return {
            result: project(findResponse(input, find, page)),
            url: checkedUrl,
            generation: undefined,
          };
        }
      : undefined;
  return withPage(
    async token => {
      const admission = Settlement.forPage(input.query);
      const url = checkedUrl ?? validateUrl();
      const queries = Array.isArray(input.query) ? input.query : input.query ? [input.query] : [];
      inspectOutbound([input.url, ...(input.url === url ? [] : [url]), ...queries], logger);
      checkDocument(url);
      const correlationId = generateCorrelationId();
      const log = logger.child({ correlationId });
      // No shared promise, URL key or cached extraction for transient reads.
      const generation = flows().retain && !input.find ? beginRead(url) : undefined;
      const release = flows().retain ? await acquirePageRead(url, log) : undefined;
      try {
        checkDeadline();
        const response = await retrieve(
          input,
          url,
          log,
          correlationId,
          token,
          admission,
          generation,
          context
        );
        checkDocument(url);
        return { ...response, result: project(response.result) };
      } finally {
        release?.();
      }
    },
    { cached, signal, started }
  ).then(({ result, url, generation }) => {
    if (generation) {
      holdClaim(result, () => {
        if (generation !== indexGeneration(url)) throw new DatabaseError('index_invalidated');
      });
    }
    return result;
  });
}

type Matches = ReturnType<typeof resolveQuery>[];
function outputBytes(chunks: RelevantChunkType[]) {
  return chunks.reduce(
    (sum, chunk) => sum + textBytes(chunk.text) + textBytes(chunk.sectionPath),
    0
  );
}

// A document timeout leaves only the tail of the page. Use that page
// duration for the normal settlement, with the original owners and shares.
function rankAfterDocuments<T>(
  rank: () => Promise<T>,
  { shouldRecover }: { shouldRecover: boolean }
): Promise<T> {
  if (!shouldRecover) return rank();
  checkDeadline();
  const pageMs = Math.max(1, Math.floor(scope().end - performance.now()));
  if (pageMs > lexicalReserveMs()) return rank();
  return withCall(rank, undefined, { pageMs });
}

// Share document vectors, never query failures. Preserve the single-query
// mixed POST (and its retry accounting) when no sibling can be affected.
async function rankTransient(
  chunks: RelevantChunkType[],
  settlement: Settlement,
  max: number,
  totalChunks: number
): Promise<{ attempts: SemanticAttempts; embeddedChunks: number }> {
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
    const prepareVector = (vector: number[]) => {
      const unit = unitVector(vector);
      return { unit, norm: dot(unit, unit) };
    };
    type Vector = ReturnType<typeof prepareVector>;
    const docs: Vector[] = [];
    const rank = (q: Vector): RelevantChunkType[] =>
      docs
        .map((doc, j) => ({
          ...chunks[j],
          score: boundedCosine(dot(q.unit, doc.unit) / Math.sqrt(q.norm * doc.norm)),
        }))
        .filter(c => c.score >= env.SIMILARITY_THRESHOLD)
        .sort((a, b) => b.score - a.score)
        .slice(0, max);
    if (queries.length === 1) {
      // The mixed request already pays for its query. Keep the paid vectors
      // until the operation settles, even if a subsequent POST times out.
      let vector: Vector | undefined;
      await settleQueries(settlement, async query => {
        await embedBatches(
          provider,
          [query, ...texts],
          async (batch, offset) => {
            checkDeadline();
            if (!offset) vector = prepareVector(batch[0]);
            docs.push(...(offset ? batch : batch.slice(1)).map(prepareVector));
          },
          1
        );
      });
      const attempt = vector && docs.length ? rank(vector) : undefined;
      return { attempts: [attempt], embeddedChunks: docs.length };
    }
    let didExpire = false;
    try {
      await settlement.embedDocuments(() =>
        embedBatches(provider, texts, async batch => {
          checkDeadline();
          docs.push(...batch.map(prepareVector));
        })
      );
    } catch (error) {
      checkDeadline();
      if (!docs.length || !(error instanceof TimeoutError)) throw error;
      didExpire = true;
    }
    const { attempts } = await rankAfterDocuments(
      () =>
        settleQueries(settlement, async query => {
          const [vector] = await provider.embed([query], 1, docs[0]?.unit.length);
          return rank(prepareVector(vector));
        }),
      { shouldRecover: didExpire }
    );
    return {
      attempts,
      embeddedChunks: attempts.some(Boolean) || docs.length < totalChunks ? docs.length : 0,
    };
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
  cursorGeneration: number | undefined,
  context?: HandlerContext
): Promise<{ result: Retrieved; url: string; generation?: ReturnType<typeof indexGeneration> }> {
  const env = getEnvironment();
  const { budget } = scope();
  const policy = flows(env);
  const { queries, requested } = settlement;
  // Keep the original lexical reservation before ranking. A shorter preview
  // could give a query vector bytes already owed to a lexical hit. Charge
  // coverage with the final frame, once the retrieval method is known.
  const responseFields = (document: DocumentRow) => ({
    url: input.url,
    title: document.metadata?.title ?? document.title ?? null,
    sourceId: 's1',
    lastCrawled: crawlTime(document.last_crawled),
  });
  const allocate = (payload: {
    queries: Matches;
    retrieval?: ReturnType<typeof retrievalCoverage>;
  }) => {
    const results = payload.queries;
    deliverEvidence(
      results.map((entry, occurrence) => ({
        query: entry.query,
        source: url,
        occurrence,
        chunks: entry.results,
        preferFirst: unembedded?.has(entry.results[0]?.id),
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
  let denial: RetrievalInfo['error'];
  const embeddingFailed = (cause: unknown) => {
    checkDeadline();
    if (cause instanceof CredentialDetectedError) denial = toToolError(cause);
  };
  const degraded = () => {
    warnings.push('embedding_unavailable');
    // Keep the lexical fallback warning without reporting a provider outage.
    if (denial) return;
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
      return { result, url, generation: undefined };
    }
  }
  // Only an eligible snapshot can satisfy a literal search without a fetch.
  if (input.find) inspectOutbound([input.find.pattern], log);
  const key = 'index:' + url;
  let generation = policy.retain && policy.embed ? indexGeneration(url) : undefined;
  const stored =
    !input.find && !input.forceRefresh && policy.embed && hasDecision(key)
      ? await getDocument(url)
      : null;
  const existing = eligibleRecord(key, stored?.content_hash) ? stored : null;
  await context?.sendProgress(10, 100, 'page_fetch');
  const response = await fetchUrl(url, existing?.etag ? { etag: existing.etag } : {}, token);
  checkDocument(url);
  let document: DocumentRow;
  let extractionFields: Fields | undefined;
  let cachedChunks: Awaited<ReturnType<typeof getAllChunksByUrl>> | undefined;
  let eligible: RelevantChunkType[] | undefined;
  let semantic: SemanticAttempts = [];
  let shouldRecover = false;
  let capacityLimited = false;
  let unconfigured = false;
  let embeddedChunks = 0;
  let unembedded: Set<string> | undefined;
  let manager: SimilaritySearchManager | null = null;
  try {
    if (response.notModified) {
      if (
        !existing?.etag ||
        generation !== indexGeneration(url) ||
        !eligibleRecord(key, existing.content_hash)
      )
        throw new DatabaseError('unverified_record');
      discardFallbackPageText(url);
      document = existing;
      budget.charge('textBytes', textBytes(existing.title) + textBytes(existing.metadata));
      cachedChunks = await getAllChunksByUrl(url, { correlationId });
      budget.charge('chunks', cachedChunks.length);
      for (const chunk of cachedChunks)
        budget.charge('textBytes', textBytes(chunk.text) + textBytes(chunk.section_path));
      unconfigured = admittedIndexDimension(url) === 0;
      reserveLexical(
        cachedChunks.map(c => ({ id: c.id, text: c.text, sectionPath: c.section_path?.split('|') }))
      );
      if (queries.length && !unconfigured && cachedChunks.some(row => row.embedded)) {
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
      checkDocument(url);
      const { page, publish } = preparePageText(url, extraction, metadata);
      // A link or title change can supersede a cursor without changing the indexed text.
      const cursorHash = sha256Hex(
        JSON.stringify([extraction.markdownContent ?? extraction.textContent, metadata.title])
      );
      cursorGeneration = invalidateContinuations(url, cursorHash, cursorGeneration);
      if (input.find) {
        publish();
        const result = findResponse(input, input.find, page);
        await context?.sendProgress(100, 100, 'completed');
        return { result, url, generation: undefined };
      }
      extractionFields = extracted(page, input.url);
      const fields = {
        title: metadata.title ?? undefined,
        metadata,
        etag: response.etag,
        last_modified: response.lastModified,
        cursorHash,
        content_hash: page.provenance?.contentHash ?? sha256Hex(extraction.textContent),
        provenance: page.provenance,
      };
      document = { ...fields, url, last_crawled: new Date().toISOString() };
      const local = chunks.map(({ id, text, sectionPath }) => ({
        id,
        text,
        sectionPath: sectionPath.length ? [sectionPath.join(' > ')] : undefined,
      }));
      reserveLexical(local);
      const available = budget.remaining('embeddingInputs');
      const maxEmbeddedChunks =
        chunks.length + Number(queries.length > 0) <= available
          ? chunks.length
          : Math.max(0, available - queries.length);
      const canEmbed = page.provenance?.embed && (maxEmbeddedChunks > 0 || !chunks.length);
      if (canEmbed && policy.retain) {
        try {
          await context?.sendProgress(50, 100, 'embed');
          checkDeadline();
          manager = await SimilaritySearchManager.create(log, { correlationId });
          if (!manager) throw new EmbeddingError('unavailable');
          let committed: ReturnType<typeof indexGeneration>;
          let storing: Promise<void> | undefined;
          const store = (): Promise<void> => {
            storing = manager!.storeWithEmbeddings(url, chunks, {
              correlationId,
              document: fields,
              maxEmbeddedChunks,
              onCommitted: current => {
                committed = current;
              },
            });
            return storing;
          };
          try {
            if (queries.length) await settlement.embedDocuments(store);
            else await store();
          } catch (error) {
            checkDeadline();
            if (!committed || (error instanceof ControlError && error.reason !== 'limit_exceeded'))
              throw error;
            // A cancellation can win the timer race before DuckDB finishes
            // rollback. The previous admission is hidden until it settles.
            if (indexCommitPending(url)) await storing?.catch(() => {});
            shouldRecover = error instanceof TimeoutError;
          }
          if (
            committed &&
            (committed !== indexGeneration(url) || !eligibleRecord(key, fields.content_hash))
          )
            throw new DatabaseError('index_invalidated');
          admitRecord(key, fields.content_hash);
          generation = indexGeneration(url);
        } catch (cause) {
          embeddingFailed(cause);
          if (!queries.length && !denial) degraded();
          eligible = local;
        }
      } else {
        eligible = local;
        capacityLimited = !!page.provenance?.embed && maxEmbeddedChunks < local.length;
        if (canEmbed && queries.length) {
          try {
            const selected = local.slice(0, maxEmbeddedChunks);
            const ranked = await withEmbeddingSource(
              url,
              [...queries, ...selected.map(row => row.text)],
              () => rankTransient(selected, settlement, input.maxResults, local.length)
            );
            semantic = ranked.attempts;
            embeddedChunks = ranked.embeddedChunks;
            if (embeddedChunks)
              unembedded = new Set(local.slice(embeddedChunks).map(row => row.id));
          } catch (cause) {
            embeddingFailed(cause);
          }
        }
      }
      // The extraction is authoritative for find even when embedding fails.
      // Keep the previous validator attached only to its committed index.
      publish(!!eligible && !!hasDecision(key));
    }
    const indexed = !eligible;
    if (!eligible) {
      await context?.sendProgress(70, 100, 'retrieve');
      if (!eligibleRecord(key, document.content_hash)) throw new DatabaseError('unverified_record');
      if (manager && queries.length) {
        try {
          if (shouldRecover) {
            cachedChunks = await getAllChunksByUrl(url, { correlationId });
            // Unembedded literal hits take precedence over ranked hits. Keep
            // the normal cutoff when they already fill every result slot.
            const tail = cachedChunks.filter(row => !row.embedded);
            shouldRecover = queries.some(
              query =>
                resolveQuery(query, undefined, tail, input.maxResults).results.length <
                input.maxResults
            );
          }
          const matches = await rankAfterDocuments(
            () =>
              manager!.searchMultiple(
                queries,
                url,
                input.maxResults,
                { correlationId },
                settlement
              ),
            { shouldRecover }
          );
          semantic = matches.attempts.map(
            chunks => chunks && RelevantChunkMapper.mapChunksToRelevant(chunks)
          );
        } catch (cause) {
          embeddingFailed(cause);
        }
      }
      if (!eligibleRecord(key, document.content_hash)) throw new DatabaseError('unverified_record');
      const all = cachedChunks ?? (await getAllChunksByUrl(url, { correlationId }));
      const current = await getDocument(url, { correlationId });
      if (
        !generation ||
        !current ||
        generation !== indexGeneration(url) ||
        current.content_hash !== document.content_hash ||
        !eligibleRecord(key, current.content_hash)
      )
        throw new DatabaseError('index_invalidated');
      // The admission spans the conditional read, ranking and lexical rows.
      // Only count vectors once that generation has been verified.
      if (!unconfigured) {
        embeddedChunks = all.filter(row => row.embedded).length;
        if (embeddedChunks && embeddedChunks < all.length)
          unembedded = new Set(all.filter(row => !row.embedded).map(row => row.id));
      }
      eligible = all.map(c => ({
        id: c.id,
        text: c.text,
        sectionPath: c.section_path?.split('|'),
      }));
    }

    checkDocument(url);
    // A validated 304 supplies the complete retained chunks, before ranking.
    extractionFields ??= {
      text: eligible.map(c => c.text).filter(Boolean),
      metadata: [
        responseFields(document).title ?? '',
        input.url,
        ...eligible.flatMap(c => c.sectionPath ?? []),
      ].filter(Boolean),
    };
    settlement.chargeLexical();
    const results: Matches = requested.length
      ? requested.map(({ query, index }) =>
          resolveQuery(query, semantic[index], index < 0 ? undefined : eligible, input.maxResults, {
            isUnconfigured:
              !!denial || (policy.embed && (indexed || capacityLimited) && embeddedChunks === 0),
            unembedded,
          })
        )
      : [{ query: '', results: eligible }];
    if (results.some(entry => entry.warnings?.includes('embedding_unavailable'))) degraded();
    const coverage = requested.length
      ? retrievalCoverage(retrievalMethod(results), eligible.length, embeddedChunks)
      : undefined;
    const partial = !denial && coverage?.semanticCoverage === 'partial';
    if (partial) note = [note, 'semantic_coverage_partial'].filter(Boolean).join('. ');
    else if (coverage?.semanticCoverage === 'full' && allPathsMissed(results))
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
    if (requested.length && !budget.allowance)
      allocate(partial ? { ...payload, retrieval: coverage } : payload);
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

    const degradedSearch = !denial && warnings.includes('embedding_unavailable');
    const retrieval: RetrievalInfo = !coverage
      ? { method: 'document', semanticCoverage: 'not_run', lexicalCoverage: 'not_run' }
      : {
          method: semantic.some(Boolean) ? 'hybrid' : 'lexical',
          lexicalCoverage: 'complete',
          semanticCoverage: denial
            ? 'failed'
            : partial
              ? 'partial'
              : !policy.embed
                ? 'not_run'
                : !embeddedChunks
                  ? 'failed'
                  : 'complete',
          ...(policy.embed &&
            (coverage.semanticCoverage !== 'full' || allPathsMissed(results)) && {
              totalChunks: eligible.length,
              embeddedChunks,
            }),
          ...(degradedSearch && { error: toToolError(null, { code: 'embedding_unavailable' }) }),
        };
    if (denial) retrieval.error = denial;
    const state: PageState = {
      generation: cursorGeneration ?? 0,
      ...(requested.length > 1 &&
        !budget.allowance && {
          ownerRanks: settlement.owners.map(owner => owner.allowance?.rank),
        }),
      input,
      hash: document.cursorHash ?? generation?.cursorHash ?? document.content_hash!,
      retrieval,
      payload: {
        ...payload,
        queries: results.map(entry => ({
          ...entry,
          note: read.shape.queries.element.shape.note.parse(entry.note),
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
    extractions.set(state.payload, extractionFields);
    if (originals && results.some(q => q.note === 'truncated')) {
      state.continuation = state.payload.queries.map((q, i) =>
        q.note === 'truncated' ? { ...q, note: undefined, results: originals[i] } : q
      );
    }
    const notify = async () => context?.sendProgress(100, 100, 'completed');
    void notify().catch(() => {});
    return {
      result: withProvenance(state, document.provenance),
      url,
      generation: indexed ? generation : undefined,
    };
  } finally {
    await manager?.close();
  }
}
