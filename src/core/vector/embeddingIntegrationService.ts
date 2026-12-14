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
  onCommitted?: (count: number) => Promise<void>;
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
        const total = unique.size;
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
          await onCommitted?.(total - unique.size);
        };
        await withTiming(
          log,
          'embedding-integration.embed',
          () =>
            withEmbeddingSource(url, chunkTexts, () =>
              embedBatches(this.embeddingProvider, chunkTexts, commit)
            ),
          { chunkCount: chunkTexts.length, provider: modelName }
        );
      });
    });
  }

  // A slow document can still advance after the query POST. Reuse its
  // validated vector only for this read and this document identity.
  async prepareQuery(
    url: string,
    queryText: string,
    limit: number
  ): Promise<() => Promise<SimilarChunkRow[]>> {
    scope().budget.validateQueries(queryText);
    requireIndex();
    const key = 'index:' + url;
    inspectOutbound([queryText], this.log);
    if (!hasDecision(key)) return async () => [];
    const document = await getDocument(url, { includeDimension: true });
    requireIndex();
    const identity = document?.content_hash;
    if (!eligibleRecord(key, identity)) return async () => [];
    if (document?.provenance) requireDecision(identity!, document.provenance, true);
    if (admittedIndexDimension(url) === 0) throw new EmbeddingError('embedding_unavailable');
    const dimension = document?.embeddingDimension;
    const [vector] = await withEmbeddingSource(url, [queryText], () =>
      dimension === undefined
        ? this.embeddingProvider.embed([queryText], 1)
        : this.embeddingProvider.embed([queryText], 1, dimension)
    );
    validateVector(vector, dimension);
    return async () => {
      requireIndex();
      if (!eligibleRecord(key, identity)) return [];
      return similaritySearch(url, vector, limit, vector.length);
    };
  }

  async searchSimilar(
    url: string,
    queryText: string,
    limit: number,
    opts?: { correlationId?: string }
  ): Promise<SimilarChunkRow[]> {
    const log = createChildLogger(opts?.correlationId || generateCorrelationId());
    return withCall(async () => {
      return await withTiming(log, 'embedding-integration.searchSimilar', async () => {
        const rank = await this.prepareQuery(url, queryText, limit);
        try {
          const results = await rank();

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
