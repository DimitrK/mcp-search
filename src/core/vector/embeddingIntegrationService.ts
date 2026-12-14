import { inspectOutbound } from '../security/outbound/inspector';
import { checkDocument, withEmbeddingSource } from '../security/persistence';
import { requireDecision } from '../security/provenance';
import { validateVector } from './validateVector';
import {
  admittedIndexDimension,
  flows,
  hasDecision,
  eligibleRecord,
  indexGeneration,
} from '../security/policy';
import { checkDeadline, withCall, scope } from '../security/budget';
import { ControlError } from '../errors';
import { fillChunkEmbeddings } from './store/chunks';
import { EmbeddingProvider } from './embeddingProvider';
import { embedBatches } from './embeddingBatches';
import {
  getAllChunksByUrl,
  getDocument,
  replaceChunksForUrl,
  similaritySearch,
  type DocumentRow,
} from './store';
import { EmbeddingError } from '../../mcp/errors';
import { textBytes } from '../content/textBytes';
import { prepareEmbeddingRows } from '../content/chunkBudget';
import type { ContentChunk } from '../content/chunker';
import type { SimilarChunkRow } from './store/chunks';
import { createChildLogger, withTiming, generateCorrelationId } from '../../utils/logger';

function requireIndex() {
  checkDeadline();
  if (!flows().embed || !flows().retain) throw new ControlError('disclosure_denied');
}

// Only load shared lexical rows for an admitted index with missing vectors
// or no verified model. A fully configured batch keeps its ranking-only cost.
export async function unconfiguredChunks(url: string, opts?: { correlationId?: string }) {
  if (!flows().embed || !hasDecision('index:' + url)) return;
  const generation = indexGeneration(url);
  if (!generation || (generation.dimension && !generation.incomplete)) return;
  const rows = await getAllChunksByUrl(url, opts);
  requireIndex();
  const { budget } = scope();
  budget.charge('chunks', rows.length);
  const unembedded = new Set<string>();
  const eligible = rows.map(({ id, text, section_path, embedded }) => {
    if (!generation.dimension || !embedded) unembedded.add(id);
    budget.charge('textBytes', textBytes(text) + textBytes(section_path));
    return { id, text, sectionPath: section_path?.split('|') };
  });
  return { eligible, unembedded, embeddedChunks: rows.length - unembedded.size };
}

export interface StoreWithEmbeddingsOptions {
  maxEmbeddedChunks?: number;
  onCommitted?: (generation: ReturnType<typeof indexGeneration>) => void;
  correlationId?: string;
  document?: Omit<DocumentRow, 'url' | 'last_crawled'>;
}

/**
 * Integration service that connects the embedding provider with vector storage.
 * Handles the end-to-end flow of generating embeddings and storing them in DuckDB.
 */
export class EmbeddingIntegrationService {
  private readonly embeddingProvider: EmbeddingProvider;
  private readonly log = createChildLogger('embedding-integration');

  constructor(embeddingProvider: EmbeddingProvider) {
    this.embeddingProvider = embeddingProvider;
  }

  /**
   * Generate embeddings for content chunks and store them in the vector database.
   * This method handles the complete pipeline from text to stored embeddings.
   */
  async storeWithEmbeddings(
    url: string,
    chunks: ContentChunk[],
    opts?: StoreWithEmbeddingsOptions
  ): Promise<void> {
    return withCall(async () => {
      requireIndex();
      checkDocument(url);
      const hash = opts?.document?.content_hash ?? chunks[0]?.provenance?.contentHash ?? '';
      requireDecision(hash, opts?.document?.provenance, true);
      for (const chunk of chunks)
        if (chunk.provenance) requireDecision(hash, chunk.provenance, true);
      if (chunks.length === 0) {
        this.log.debug({}, 'No chunks to process, skipping embedding generation');
        await replaceChunksForUrl(url, [], opts);
        return;
      }

      const correlationId = opts?.correlationId || generateCorrelationId();
      const log = createChildLogger(correlationId);

      await withTiming(log, 'embedding-integration.storeWithEmbeddings', async () => {
        log.info(
          {
            chunkCount: chunks.length,
            totalTokens: chunks.reduce((sum, chunk) => sum + chunk.tokens, 0),
          },
          'Starting embedding generation and storage'
        );

        // A bounded prefix gets vectors. The paid lexical rows stay in document order.
        // Snapshot the paid representation before handing control to the provider.
        let chunkRows = prepareEmbeddingRows(chunks);
        const selected = chunkRows
          .slice(0, opts?.maxEmbeddedChunks)
          .map(({ id, text }) => ({ id, text }));
        const chunkTexts = selected.map(chunk => chunk.text);
        const { onCommitted, ...storage } = opts ?? {};
        const modelName = this.embeddingProvider.getModelName();
        const unique = new Set(chunkRows.map(row => row.id));
        let generation: ReturnType<typeof indexGeneration>;
        const commit = async (batch: number[][], offset: number): Promise<void> => {
          requireIndex();
          const dimension = batch[0]?.length;
          if (!dimension) throw new EmbeddingError('embedding_unavailable');
          const updates = batch.flatMap((embedding, i) => {
            validateVector(embedding, dimension);
            const { id } = selected[offset + i];
            // Replacement keeps the first occurrence of each row ID.
            return unique.delete(id) ? [{ id, embedding }] : [];
          });
          if (!offset) {
            batch.forEach((vector, i) => {
              chunkRows[i].embedding = vector;
            });
            await replaceChunksForUrl(url, chunkRows, {
              ...storage,
              correlationId,
              embeddingConfig: { modelName, dimension },
            });
            chunkRows = [];
          } else if (updates.length) {
            await fillChunkEmbeddings(url, generation, updates, { isIncomplete: unique.size > 0 });
          }
          generation = indexGeneration(url);
          onCommitted?.(generation);
        };
        // Install the lexical rows before requesting more vectors. After that
        // one update can run alongside the next document POST. Join it before
        // starting another write and before returning even on provider failure.
        let pending: Promise<void> | undefined;
        const consume = async (batch: number[][], offset: number): Promise<void> => {
          if (!offset) return commit(batch, offset);
          await pending;
          pending = commit(batch, offset);
          // The POST may still be in flight when the transaction rejects.
          void pending.catch(() => {});
        };
        try {
          await withTiming(
            log,
            'embedding-integration.embed',
            () =>
              withEmbeddingSource(url, chunkTexts, () =>
                embedBatches(this.embeddingProvider, chunkTexts, consume)
              ),
            { chunkCount: chunkTexts.length, provider: modelName }
          );
        } finally {
          await pending;
        }
      });
    });
  }

  /**
   * Search for similar chunks using semantic similarity.
   * Generates an embedding for the query text and finds the most similar stored chunks.
   */
  async searchSimilar(
    url: string,
    queryText: string,
    limit: number,
    opts?: { correlationId?: string }
  ): Promise<SimilarChunkRow[]> {
    const correlationId = opts?.correlationId || generateCorrelationId();
    const log = createChildLogger(correlationId);

    return withCall(async () => {
      scope().budget.validateQueries(queryText);
      requireIndex();
      const key = 'index:' + url;
      inspectOutbound([queryText], log);
      if (!hasDecision(key)) return [];
      return await withTiming(log, 'embedding-integration.searchSimilar', async () => {
        log.debug({ limit }, 'Starting similarity search');

        // Step 1: Generate embedding for query text
        let queryEmbedding: number[];
        try {
          const document = await getDocument(url, { includeDimension: true });
          requireIndex();
          if (!eligibleRecord(key, document?.content_hash)) return [];
          if (document?.provenance)
            requireDecision(document.content_hash!, document.provenance, true);
          if (admittedIndexDimension(url) === 0) throw new EmbeddingError('embedding_unavailable');
          const dimension = document?.embeddingDimension;
          const queryEmbeddings = await withEmbeddingSource(url, [queryText], () =>
            dimension === undefined
              ? this.embeddingProvider.embed([queryText], 1)
              : this.embeddingProvider.embed([queryText], 1, dimension)
          );
          validateVector(queryEmbeddings[0], dimension);
          if (!eligibleRecord(key, document?.content_hash)) return [];
          queryEmbedding = queryEmbeddings[0];

          log.debug(
            {
              dimension: queryEmbedding.length,
              model: this.embeddingProvider.getModelName(),
            },
            'Generated query embedding'
          );
        } catch (error) {
          log.error({ reason: 'query_embedding_failed' }, 'Failed to generate query embedding');
          throw error;
        }

        // Step 2: Perform similarity search in vector database
        try {
          requireIndex();
          const results = await similaritySearch(url, queryEmbedding, limit, queryEmbedding.length);

          log.info(
            {
              resultsCount: results.length,
              limit,
              averageScore:
                results.length > 0
                  ? results.reduce((sum, r) => sum + r.score, 0) / results.length
                  : 0,
            },
            'Similarity search completed'
          );

          return results;
        } catch (error) {
          log.error({ reason: 'failed' }, 'Failed to perform similarity search');
          throw error;
        }
      });
    });
  }

  /**
   * Close the embedding provider and clean up resources.
   */
  async close(): Promise<void> {
    try {
      await this.embeddingProvider.close();
      this.log.debug({}, 'Embedding integration service closed');
    } catch {
      this.log.warn({ reason: 'failed' }, 'Error closing embedding provider - continuing anyway');
      // Don't throw - cleanup failures shouldn't crash the application
    }
  }
}
