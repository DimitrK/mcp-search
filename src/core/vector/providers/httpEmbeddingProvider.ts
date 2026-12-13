import { EmbeddingProvider, EmbeddingProviderConfig } from '../embeddingProvider';
import { EmbeddingError } from '../../../mcp/errors';
import { withTiming, createChildLogger, generateCorrelationId } from '../../../utils/logger';
import { serviceRequest } from '../../security/fetchGuard';
import { embeddingUrl } from '../../security/policy';
import { withCall, delay, scope, requireLimit } from '../../security/budget';
import { ceilings } from '../../security/limits';
import { ControlError } from '../../errors';

interface EmbeddingRequest {
  model: string;
  input: string[];
}

interface EmbeddingResponseData {
  embedding: number[];
  index: number;
}

interface EmbeddingResponse {
  data: EmbeddingResponseData[];
  model: string;
  usage: {
    total_tokens: number;
  };
}

/**
 * HTTP-based embedding provider supporting OpenAI-compatible APIs
 */
export class HttpEmbeddingProvider extends EmbeddingProvider {
  private readonly serverUrl: string;
  private readonly apiKey: string;
  private readonly modelName: string;
  private dimension: number | null = null; // Auto-detected on first request
  private readonly batchSize: number;
  private readonly timeoutMs: number;

  constructor(config: EmbeddingProviderConfig) {
    super();

    if (!config.serverUrl) {
      throw new EmbeddingError('serverUrl is required for HTTP embedding provider');
    }
    if (!config.apiKey) {
      throw new EmbeddingError('apiKey is required for HTTP embedding provider');
    }
    if (!config.modelName) {
      throw new EmbeddingError('modelName is required for HTTP embedding provider');
    }

    this.serverUrl = config.serverUrl.replace(/\/$/, ''); // Remove trailing slash
    this.apiKey = config.apiKey;
    this.modelName = config.modelName;
    // dimension will be auto-detected on first request
    this.batchSize = config.batchSize || 8; // Conservative default
    this.timeoutMs = config.timeoutMs ?? ceilings.pageMs;
  }

  getDimension(): number {
    if (this.dimension === null) {
      throw new EmbeddingError(
        'Dimension not yet determined - call embed() first to auto-detect',
        'http'
      );
    }
    return this.dimension;
  }

  getModelName(): string {
    return this.modelName;
  }

  /**
   * Generate embeddings for an array of texts using batching
   */
  async embed(texts: string[], queryCount = 0): Promise<number[][]> {
    requireLimit(Number.isSafeInteger(queryCount) && queryCount >= 0 && queryCount <= texts.length);
    if (texts.length === 0) {
      return [];
    }

    return withCall(async () => {
      const { budget } = scope();
      requireLimit(texts.length <= budget.remaining('embeddingInputs'));
      const log = createChildLogger(generateCorrelationId());
      const results: number[][] = [];
      for (const batch of this.createBatches(texts)) {
        const batchResult = await withTiming(log, 'embedding.batch', () =>
          this.embedBatch(batch, Math.min(batch.length, Math.max(0, queryCount - results.length)))
        );
        // Retained vector arrays share the text reservation with other payloads.
        // Subsequent batches replace the two adjoining brackets with one comma.
        const bytes = Buffer.byteLength(JSON.stringify(batchResult)) - (results.length ? 1 : 0);
        budget.charge('textBytes', bytes);
        results.push(...batchResult);
      }
      return results;
    });
  }

  /**
   * Create batches from input texts
   */
  private createBatches(texts: string[]): string[][] {
    const batches: string[][] = [];

    for (let i = 0; i < texts.length; i += this.batchSize) {
      batches.push(texts.slice(i, i + this.batchSize));
    }

    return batches;
  }

  /**
   * Process a single batch of texts
   */
  private async embedBatch(texts: string[], queries: number): Promise<number[][]> {
    const requestBody: EmbeddingRequest = {
      model: this.modelName,
      input: texts,
    };

    const response = await this.makeRequest(requestBody, queries);
    return this.processResponse(response, texts.length);
  }

  /**
   * Make HTTP request to embedding API with retry logic
   */
  private async makeRequest(
    body: EmbeddingRequest,
    queries: number,
    isRetry = false
  ): Promise<EmbeddingResponse> {
    try {
      // Preserve time for lexical fallback even if the embedding service stalls.
      const { end, page, budget } = scope();
      const reserve = page ? Math.min(500, Math.ceil(budget.limits.pageMs / 4)) : 0;
      const available = Math.floor(end - performance.now()) - reserve;
      if (available <= 0) throw new EmbeddingError('timeout');
      // Every submission, including a retry, spends its own query prefix.
      requireLimit(body.input.length <= budget.remaining('embeddingInputs'));
      budget.queries(body.input.slice(0, queries));
      const response = await serviceRequest(
        embeddingUrl(this.serverUrl),
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        'embedding',
        Math.min(this.timeoutMs, available)
      );
      if (response.statusCode >= 500 && !isRetry) {
        const backoff = 500 + Math.random() * 1000;
        if (performance.now() + backoff >= end - reserve) throw new EmbeddingError('timeout');
        await delay(backoff);
        return this.makeRequest(body, queries, true);
      }
      if (response.statusCode < 200 || response.statusCode >= 300)
        throw new EmbeddingError('HTTP ' + response.statusCode, 'http');
      return (await response.body.json()) as EmbeddingResponse;
    } catch (error) {
      if (error instanceof ControlError || error instanceof EmbeddingError) throw error;
      throw new EmbeddingError('Request failed', 'http');
    }
  }

  /**
   * Process and validate API response
   */
  private processResponse(response: EmbeddingResponse, expectedCount: number): number[][] {
    if (!response.data || !Array.isArray(response.data)) {
      throw new EmbeddingError('Invalid response format: missing data array', 'http');
    }

    if (response.data.length !== expectedCount) {
      throw new EmbeddingError(
        `Response count mismatch: expected ${expectedCount}, got ${response.data.length}`,
        'http'
      );
    }

    // Sort by index to ensure correct order
    const sortedData = response.data.sort((a, b) => a.index - b.index);

    const embeddings: number[][] = [];

    for (const item of sortedData) {
      if (
        !Array.isArray(item.embedding) ||
        !item.embedding.length ||
        !item.embedding.every(Number.isFinite)
      ) {
        throw new EmbeddingError('Invalid embedding format: expected number array', 'http');
      }

      // Auto-detect dimension from first embedding
      if (this.dimension === null) {
        this.dimension = item.embedding.length;
      } else if (item.embedding.length !== this.dimension) {
        throw new EmbeddingError(
          `Embedding dimension mismatch: expected ${this.dimension}, got ${item.embedding.length}`,
          'http'
        );
      }

      embeddings.push(item.embedding);
    }

    return embeddings;
  }
}
