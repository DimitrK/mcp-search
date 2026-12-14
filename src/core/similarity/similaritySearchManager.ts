import { inspectOutbound } from '../security/outbound/inspector';
import {
  rethrowCredentialDenial,
  resolveQuery,
  retrievalCoverage,
  retrievalMethod,
  settleQueries,
  type SemanticChunk,
} from './retrieval';
import { RelevantChunkMapper } from './mappers/relevantChunkMapper';
import { flows, indexGeneration } from '../security/policy';
import { textBytes } from '../content/textBytes';
import {
  withCall,
  scope,
  settleQueryBatch,
  checkDeadline,
  type Settlement,
  type Budget,
} from '../security/budget';
import { TimeoutError, NetworkError, DatabaseError } from '../../mcp/errors';
import { ControlError, CredentialDetectedError, HttpStatusError } from '../errors';
import type pino from 'pino';
import { getEnvironment } from '../../config/environment';
import {
  EmbeddingIntegrationService,
  unconfiguredChunks,
  type StoreWithEmbeddingsOptions,
} from '../vector/embeddingIntegrationService';
import { createEmbeddingProvider } from '../vector/embeddingProvider';
import {
  consolidateOverlappingChunks,
  type ConsolidatableChunk,
} from '../content/chunkConsolidator';
import { withTiming } from '../../utils/logger';
import type { ContentChunk } from '../content/chunker';
import {
  ConsolidatedChunk,
  SimilaritySearchOptions,
  SimilaritySearchError,
  NetworkTimeoutError,
  EmbeddingServiceError,
  DatabaseConnectionError,
  RateLimitError,
} from './types';

// Consolidation groups text. Only the original ranked rows supply retrieval
// scores, including for nested and complementary merges.
function consolidateRanked(rows: ConsolidatableChunk[]): ConsolidatedChunk[] {
  const selected = new Map(rows.map(({ id, score }, rank) => [id, { score, rank }]));
  const results = consolidateOverlappingChunks(rows).map(chunk => {
    const sources = chunk.sourceChunkIds
      .map(id => ({ id, ...selected.get(id)! }))
      .sort((a, b) => a.rank - b.rank);
    const { rank, score } = sources[0];
    return {
      rank,
      chunk: {
        ...chunk,
        score,
        ...(sources.length > 1 && {
          scoreKind: 'merged_max' as const,
          sourceScores: sources.map(({ id, score }) => ({ id, score })),
        }),
      },
    };
  });
  return results.sort((a, b) => a.rank - b.rank).map(result => result.chunk);
}

// Each query pays for its ranked hits independently, including the joined path.
function deliverLexical(entry: ReturnType<typeof resolveQuery>, owner: Budget) {
  const delivered: typeof entry.results = [];
  for (const chunk of entry.results) {
    const pathBytes = textBytes(chunk.sectionPath?.join('|'));
    let bytes = pathBytes + textBytes(chunk.text);
    if (bytes > owner.remaining('textBytes')) {
      entry.note = 'limit_exceeded';
      const available = owner.remaining('textBytes') - pathBytes;
      if (available <= 0) continue;
      // Buffer.write stops before an incomplete UTF-8 scalar.
      const prefix = Buffer.alloc(available);
      const written = prefix.write(chunk.text);
      if (!written) continue;
      chunk.text = prefix.toString('utf8', 0, written);
      bytes = pathBytes + written;
    }
    owner.charge('textBytes', bytes);
    delivered.push(chunk);
  }
  entry.results = delivered;
  return entry;
}

// Keep the direct Map API, while preserving duplicate queries and distinguishing
// a rejected search from a successful empty ranking for the page handler.
class SearchBatch extends Map<string, ConsolidatedChunk[]> {
  readonly warnings: string[];

  constructor(
    queries: string[],
    readonly attempts: (ConsolidatedChunk[] | undefined)[],
    readonly budgets: (Budget | undefined)[],
    readonly outcomes?: ReturnType<typeof resolveQuery>[],
    readonly retrieval?: ReturnType<typeof retrievalCoverage>
  ) {
    super();
    this.warnings = [...new Set(outcomes?.flatMap(entry => entry.warnings ?? []))];
    // Only the Map collapses duplicates. Compare delivered evidence on both
    // paths. A submitted query can spend its entire share without a hit.
    const payments = new Map<string, number>();
    queries.forEach((query, i) => {
      if (!budgets[i] && this.has(query)) return;
      const resolved = outcomes?.[i].results.map(({ sectionPath, score, ...chunk }) => ({
        ...chunk,
        section_path: sectionPath?.join('|'),
        score: score!,
      }));
      const delivered = resolved ?? attempts[i] ?? [];
      if (budgets[i]) {
        const payment = delivered.reduce(
          (sum, row) => sum + textBytes(row.text) + textBytes(row.section_path),
          0
        );
        if (payment < (payments.get(query) ?? 0)) return;
        payments.set(query, payment);
      }
      this.set(query, delivered);
    });
  }
}

/**
 * Unified manager for similarity search operations.
 *
 * Provides a simple, intuitive API for:
 * - Storing content with embeddings
 * - Searching similar content (single query)
 * - Batch/parallel query processing (multiple queries)
 * - Resource lifecycle management
 * - Graceful degradation
 *
 * This class replaces the previous SimilaritySearchFactory, SimilaritySearchPipeline,
 * and SimilaritySearchService to provide a simpler, more maintainable API.
 *
 * @example
 * ```typescript
 * const manager = await SimilaritySearchManager.create(logger, { correlationId });
 *
 * if (manager) {
 *   await manager.storeWithEmbeddings(url, chunks);
 *   const results = await manager.searchMultiple(queries, url, maxResults);
 *   await manager.close();
 * }
 * ```
 */
export class SimilaritySearchManager {
  private embeddingService: EmbeddingIntegrationService;
  private logger: pino.Logger;

  private constructor(embeddingService: EmbeddingIntegrationService, logger: pino.Logger) {
    this.embeddingService = embeddingService;
    this.logger = logger;
  }

  /**
   * Create a new SimilaritySearchManager instance.
   *
   * Returns null if embedding service is unavailable (graceful degradation).
   * This allows the application to continue without semantic search functionality.
   *
   * @param logger - Logger instance
   * @param options - Optional configuration including correlationId
   * @returns Manager instance or null if embedding service unavailable
   */
  static async create(
    logger: pino.Logger,
    options: { correlationId?: string } = {}
  ): Promise<SimilaritySearchManager | null> {
    const childLogger = logger.child({
      correlationId: options.correlationId,
      component: 'SimilaritySearchManager',
    });

    try {
      const env = getEnvironment();
      childLogger.debug('Initializing similarity search manager');

      // Initialize embedding provider
      const embeddingProvider = await createEmbeddingProvider({
        type: 'http',
        serverUrl: env.EMBEDDING_SERVER_URL,
        apiKey: env.EMBEDDING_SERVER_API_KEY,
        modelName: env.EMBEDDING_MODEL_NAME,
        batchSize: env.EMBEDDING_BATCH_SIZE,
      });

      const embeddingService = new EmbeddingIntegrationService(embeddingProvider);

      childLogger.debug('Similarity search manager initialized successfully');
      return new SimilaritySearchManager(embeddingService, childLogger);
    } catch {
      childLogger.warn(
        { reason: 'embedding_unavailable' },
        'Failed to initialize similarity search manager - graceful degradation'
      );
      return null;
    }
  }

  /**
   * Store content chunks with embeddings in vector database.
   *
   * @param url - Document URL
   * @param chunks - Content chunks to store
   * @param options - Optional correlation ID for logging
   */
  async storeWithEmbeddings(
    url: string,
    chunks: ContentChunk[],
    options: StoreWithEmbeddingsOptions = {}
  ): Promise<void> {
    const childLogger = this.logger.child({
      correlationId: options.correlationId,
      chunkCount: chunks.length,
    });

    await withTiming(childLogger, 'manager.storeWithEmbeddings', async () => {
      childLogger.debug('Storing content with embeddings');
      await this.embeddingService.storeWithEmbeddings(url, chunks, options);
    });
  }

  async prepareRanking(
    url: string,
    query: string,
    maxResults: number
  ): Promise<() => Promise<SemanticChunk[]>> {
    const rank = await this.embeddingService.prepareQuery(url, query, maxResults);
    const threshold = getEnvironment().SIMILARITY_THRESHOLD;
    return async () => {
      const rows = await rank();
      return RelevantChunkMapper.mapChunksToRelevant(
        consolidateRanked(rows.filter(row => row.score >= threshold))
      );
    };
  }

  /**
   * Search for similar content using a single query.
   *
   * Includes:
   * - Embedding generation for query
   * - Vector similarity search
   * - Result consolidation (merge overlapping chunks)
   * - Score filtering (above threshold)
   * - Error classification for graceful degradation
   *
   * @param url - Document URL to search within
   * @param query - Search query text
   * @param maxResults - Maximum number of results to return
   * @param options - Optional settings (correlationId, rate limiting, etc.)
   * @returns Array of consolidated, relevant chunks
   */
  async searchSimilar(
    url: string,
    query: string,
    maxResults: number,
    options: SimilaritySearchOptions = {},
    propagateFailure = false
  ): Promise<ConsolidatedChunk[]> {
    return withCall(async () => {
      scope().budget.validateQueries(query);
      const env = getEnvironment();
      const childLogger = this.logger.child({
        correlationId: options.correlationId,
        maxResults,
      });

      try {
        childLogger.debug('Performing similarity search');

        // Generate embeddings and search
        const searchResults = await this.embeddingService.searchSimilar(
          url,
          query,
          maxResults,
          options
        );

        // Filter by similarity threshold
        if (searchResults.some(row => !Number.isFinite(row.score)))
          throw new DatabaseError('invalid_score');
        const filteredResults = searchResults.filter(
          result => result.score >= env.SIMILARITY_THRESHOLD
        );

        // Consolidate overlapping chunks
        const consolidatedResults = consolidateRanked(filteredResults);

        childLogger.debug(
          {
            totalResults: searchResults.length,
            filteredResults: filteredResults.length,
            consolidatedResults: consolidatedResults.length,
            threshold: env.SIMILARITY_THRESHOLD,
          },
          'Similarity search completed with consolidation'
        );

        return consolidatedResults;
      } catch (error) {
        if (error instanceof CredentialDetectedError) throw error;
        const classifiedError = this.classifyError(error);

        childLogger.warn(
          {
            reason: 'query_failed',
            errorType: classifiedError.type,
            retryable: classifiedError.retryable,
          },
          'Similarity search failed - returning empty results'
        );

        if (propagateFailure) throw error;
        return [];
      }
    });
  }

  /**
   * Search multiple queries in parallel with concurrency control.
   *
   * This implements TRUE parallel processing using Promise.allSettled with batching.
   * Queries within each batch are processed in parallel, with batch size controlled
   * by the concurrency parameter.
   *
   * @param queries - Array of search queries
   * @param url - Document URL to search within
   * @param maxResults - Maximum results per query
   * @param options - Optional settings including concurrency control
   * @returns Map of query -> results
   */
  async searchMultiple(
    queries: string[],
    url: string,
    maxResults: number,
    options: SimilaritySearchOptions & { concurrency?: number } = {},
    settlement?: Settlement
  ): Promise<SearchBatch> {
    return withCall(async () => {
      const { budget } = scope();
      if (queries.length > 1) budget.validateQueryShape(queries);
      else budget.validateQueries(queries);
      queries = [...queries];
      inspectOutbound(queries, this.logger);
      const concurrency = Math.min(
        options.concurrency ?? budget.limits.concurrency,
        budget.limits.concurrency
      );
      const childLogger = this.logger.child({
        correlationId: options.correlationId,
        queryCount: queries.length,
        concurrency,
      });

      childLogger.debug('Starting parallel similarity searches');

      // The page handler resolves its own lexical fallback. Direct batches
      // share one eligible read and retain the semantic attempt positions.
      const generation = !settlement && flows().retain ? indexGeneration(url) : undefined;
      if (!settlement && queries.length && budget.remaining('queries')) {
        let chunks;
        try {
          chunks = await unconfiguredChunks(url, options);
        } catch (error) {
          if (!(error instanceof ControlError && error.reason === 'limit_exceeded')) throw error;
          // A failed shared read still settles each funded occurrence.
          // Undefined is reserved for the normal semantic path.
          chunks = null;
        }
        if (chunks !== undefined) {
          const shared = chunks;
          const attempts = queries.map((): ConsolidatedChunk[] | undefined => undefined);
          const { settled, budgets } = await settleQueryBatch(
            queries,
            async (query, i) => {
              const { budget: owner } = scope();
              if (shared?.embeddedChunks) {
                try {
                  attempts[i] = await this.searchSimilar(url, query, maxResults, options, true);
                } catch (error) {
                  if (error instanceof CredentialDetectedError) throw error;
                  checkDeadline();
                }
              }
              if (!owner.used.queries) owner.queries(query);
              const ranked = attempts[i];
              const entry = resolveQuery(
                query,
                ranked && RelevantChunkMapper.mapChunksToRelevant(ranked),
                shared?.eligible,
                maxResults,
                { isUnconfigured: !shared?.embeddedChunks, unembedded: shared?.unembedded }
              );
              return deliverLexical(entry, owner);
            },
            concurrency
          );
          rethrowCredentialDenial(settled);
          if (shared && generation !== indexGeneration(url))
            throw new DatabaseError('index_invalidated');
          const outcomes = settled.map((entry, i) =>
            entry.status === 'fulfilled'
              ? entry.value
              : resolveQuery(queries[i], undefined, undefined, maxResults)
          );
          const retrieval = shared
            ? retrievalCoverage(
                retrievalMethod(outcomes),
                shared.eligible.length,
                shared.embeddedChunks
              )
            : undefined;
          return new SearchBatch(queries, attempts, budgets, outcomes, retrieval);
        }
      }

      const { attempts, budgets } = await withTiming(childLogger, 'manager.searchMultiple', () =>
        settleQueries(
          settlement ?? queries,
          query => this.searchSimilar(url, query, maxResults, options, true),
          concurrency
        )
      );
      if (generation && generation !== indexGeneration(url))
        throw new DatabaseError('index_invalidated');
      const results = new SearchBatch(queries, attempts, budgets);

      childLogger.info(
        {
          totalQueries: queries.length,
          successfulQueries: Array.from(results.values()).filter(r => r.length > 0).length,
          successRate: `${((results.size / queries.length) * 100).toFixed(1)}%`,
        },
        'Parallel similarity searches completed'
      );

      return results;
    });
  }

  /**
   * Clean up resources and close embedding service.
   * Should be called when done with similarity search operations.
   */
  async close(): Promise<void> {
    try {
      await this.embeddingService.close();
      this.logger.debug('Similarity search manager closed');
    } catch {
      this.logger.warn({ reason: 'failed' }, 'Error closing embedding service - continuing anyway');
      // Don't throw - cleanup failures shouldn't crash the application
    }
  }

  /**
   * Classify errors for better handling and graceful degradation.
   *
   * @private
   */
  private classifyError(error: unknown): SimilaritySearchError {
    if (error instanceof TimeoutError || error instanceof NetworkError)
      return new NetworkTimeoutError('network_error', 30000);
    if (error instanceof HttpStatusError) {
      if (error.status === 429) return new RateLimitError('rate_limited', error.retryAfterMs ?? 0);
      return new EmbeddingServiceError('embedding_unavailable', error.status);
    }
    if (error instanceof DatabaseError) return new DatabaseConnectionError('database_failed');
    return new SimilaritySearchError('query_failed', 'embedding');
  }
}
