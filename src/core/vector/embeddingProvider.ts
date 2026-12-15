/**
 * Abstract base class for embedding providers
 */
export abstract class EmbeddingProvider {
  readonly batchSize?: number;

  /**
   * Generate embeddings for an array of texts
   * @param texts Array of text strings to embed
   * @param queryCount Leading query inputs to debit on each submission
   * @param consume Receives paid batches in order before the next submission
   * @returns Vectors not delivered to the consumer, in input order
   */
  abstract embed(
    texts: string[],
    queryCount?: number,
    indexDimension?: number,
    consume?: (batch: number[][], offset: number) => Promise<void>
  ): Promise<number[][]>;

  /**
   * Get the dimension of embeddings produced by this provider
   */
  abstract getDimension(): number;

  /**
   * Get the model name/identifier used by this provider
   */
  abstract getModelName(): string;

  /**
   * Optional cleanup method for providers that need resource cleanup
   * Default implementation does nothing
   */
  async close(): Promise<void> {
    // Default implementation - no cleanup needed
  }
}

/**
 * Configuration for embedding providers
 */
export interface EmbeddingProviderConfig {
  type: 'http' | 'local';
  serverUrl?: string;
  apiKey?: string;
  modelName?: string;
  batchSize?: number;
  timeoutMs?: number;
}

/**
 * Factory function to create embedding providers
 * @param config Provider configuration
 * @returns Promise resolving to configured embedding provider instance
 */
export async function createEmbeddingProvider(
  config: EmbeddingProviderConfig
): Promise<EmbeddingProvider> {
  switch (config.type) {
    case 'http': {
      const { HttpEmbeddingProvider } = await import('./providers/httpEmbeddingProvider');
      return new HttpEmbeddingProvider(config);
    }

    case 'local':
      throw new Error('Local embedding provider not yet implemented');

    default:
      throw new Error(`Unknown embedding provider type: ${config.type}`);
  }
}
