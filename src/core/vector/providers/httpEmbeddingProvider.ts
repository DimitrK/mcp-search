import { inspectOutbound } from '../../security/outbound/inspector';
import { validateVector } from '../validateVector';
import { chargeEmbeddingBatch } from '../../content/chunkBudget';
import { EmbeddingProvider, EmbeddingProviderConfig } from '../embeddingProvider';
import { EmbeddingError, TimeoutError } from '../../../mcp/errors';
import { withTiming, createChildLogger, generateCorrelationId } from '../../../utils/logger';
import { serviceRequest } from '../../security/fetchGuard';
import { embeddingUrl } from '../../security/policy';
import { withCall, delay, scope, requireLimit, lexicalReserveMs } from '../../security/budget';
import { ceilings } from '../../security/limits';
import { ControlError, ServiceRedirectError } from '../../errors';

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
  readonly batchSize: number;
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

  async embed(
    texts: string[],
    queryCount = 0,
    indexDimension?: number,
    consume?: (batch: number[][], offset: number) => Promise<void>
  ): Promise<number[][]> {
    requireLimit(Number.isSafeInteger(queryCount) && queryCount >= 0 && queryCount <= texts.length);
    if (!texts.length) return [];

    return withCall(async () => {
      const { budget } = scope();
      requireLimit(texts.length <= budget.remaining('embeddingInputs'));
      const log = createChildLogger(generateCorrelationId());
      // Direct provider calls may not have a document source. Check the
      // complete operation before the first of multiple HTTP submissions.
      if (texts.length > this.batchSize) inspectOutbound(texts, log);
      const results: number[][] = [];
      let offset = 0;
      for (const batch of this.createBatches(texts)) {
        let batchResult: number[][];
        try {
          batchResult = await withTiming(log, 'embedding.batch', () =>
            this.embedBatch(
              batch,
              Math.min(batch.length, Math.max(0, queryCount - offset)),
              indexDimension
            )
          );
          chargeEmbeddingBatch(batchResult, offset === 0);
        } catch (error) {
          // A refused redirect leaves a gap. The next batch goes through
          // normal admission at the original endpoint, with its own offset.
          if (!consume || !offset || offset < queryCount) throw error;
          if (error instanceof ServiceRedirectError) {
            offset += batch.length;
            continue;
          }
          if (
            offset === queryCount ||
            error instanceof TimeoutError ||
            (error instanceof ControlError && error.reason !== 'limit_exceeded')
          )
            throw error;
          break;
        }
        if (consume) await consume(batchResult, offset);
        else results.push(...batchResult);
        offset += batchResult.length;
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
  private async embedBatch(
    texts: string[],
    queries: number,
    indexDimension?: number
  ): Promise<number[][]> {
    const requestBody: EmbeddingRequest = {
      model: this.modelName,
      input: texts,
    };

    const response = await this.makeRequest(requestBody, queries);
    return this.processResponse(response, texts.length, indexDimension);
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
      const { end } = scope();
      const reserve = lexicalReserveMs();
      const available = Math.floor(end - performance.now()) - reserve;
      if (available <= 0) throw new EmbeddingError('timeout');
      const response = await serviceRequest(
        embeddingUrl(this.serverUrl),
        {
          method: 'POST',
          queryCount: queries,
          headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        'embedding',
        Math.min(this.timeoutMs, available)
      );
      if (response.statusCode >= 500 && !isRetry) {
        // Don't spend a sibling's time backing off for a retry that cannot fit.
        // Admission still checks and charges the actual submission.
        const { budget } = scope();
        requireLimit(
          queries <= budget.remaining('queries') &&
            body.input.length <= budget.remaining('embeddingInputs')
        );
        const backoff = 500 + Math.random() * 1000;
        if (performance.now() + backoff >= end - reserve) throw new EmbeddingError('timeout');
        await delay(backoff);
        return this.makeRequest(body, queries, true);
      }
      if (response.statusCode < 200 || response.statusCode >= 300)
        throw new EmbeddingError('HTTP ' + response.statusCode, 'http');
      return (await response.body.json()) as EmbeddingResponse;
    } catch (error) {
      if (
        error instanceof ControlError ||
        error instanceof EmbeddingError ||
        (error instanceof TimeoutError && scope().documentEmbedding)
      )
        throw error;
      throw new EmbeddingError('Request failed', 'http');
    }
  }

  /**
   * Process and validate API response
   */
  private processResponse(
    response: EmbeddingResponse,
    expectedCount: number,
    indexDimension?: number
  ): number[][] {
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
      validateVector(item.embedding, indexDimension ?? this.dimension ?? undefined);
      // A rejected first query must never set a cached index's dimension.
      this.dimension ??= item.embedding.length;
      embeddings.push(item.embedding);
    }

    return embeddings;
  }
}
