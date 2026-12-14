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
import { checkDeadline, withCall, scope, type Settlement } from '../security/budget';
import { ControlError, CredentialDetectedError } from '../errors';
import { EmbeddingProvider } from './embeddingProvider';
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
  settlement?: Settlement;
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
        const chunkRows = prepareEmbeddingRows(chunks);
        const selected = chunkRows.slice(0, opts?.maxEmbeddedChunks);
        const chunkTexts = selected.map(chunk => chunk.text);
        const { settlement, ...storage } = opts ?? {};
        const embed = async (onBatch?: (batch: number[][]) => void) => {
          try {
            return await withTiming(
              log,
              'embedding-integration.embed',
              () =>
                withEmbeddingSource(url, chunkTexts, () =>
                  onBatch
                    ? this.embeddingProvider.embed(chunkTexts, 0, undefined, onBatch)
                    : this.embeddingProvider.embed(chunkTexts)
                ),
              { chunkCount: chunkTexts.length, provider: this.embeddingProvider.getModelName() }
            );
          } catch (error) {
            if (error instanceof CredentialDetectedError) throw error;
            log.error({ reason: 'embedding_unavailable' }, 'Failed to generate embeddings');
            throw error;
          }
        };
        const store = async (embeddings: number[][]) => {
          if (selected.length && !embeddings.length)
            throw new EmbeddingError('embedding_unavailable');
          const modelName = this.embeddingProvider.getModelName();
          const dimension = embeddings[0]?.length || this.embeddingProvider.getDimension();

          embeddings.forEach((vector, index) => {
            validateVector(vector, dimension);
            selected[index].embedding = vector;
          });

          try {
            requireIndex();
            await replaceChunksForUrl(url, chunkRows, {
              ...storage,
              correlationId,
              embeddingConfig: { modelName, dimension },
            });
            log.info(
              {
                storedChunks: chunkRows.length,
                dimension,
                modelName,
              },
              'Successfully stored chunks with embeddings'
            );
          } catch (error) {
            log.error({ reason: 'failed' }, 'Failed to store chunks in database');
            throw error;
          }
        };
        if (settlement) await settlement.embedDocuments(embed, store);
        else await store(await embed());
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
