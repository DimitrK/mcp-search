import { inspectOutbound } from '../security/outbound/inspector';
import {
  withCall,
  withRequest,
  scope,
  delay,
  settleQueryBatch,
  type QueryRate,
  type Budget,
} from '../security/budget';
import type pino from 'pino';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { withTiming, logger } from '../../utils/logger';
import { toToolError, type ToolError } from '../errors';

export type SearchProviderName = 'google' | 'brave' | 'duckduckgo' | 'tavily';
export type SearchTopic = 'general' | 'news' | 'finance';
export type SearchDepth = 'basic' | 'advanced' | 'fast' | 'ultra-fast';
export type SearchTimeRange = 'day' | 'week' | 'month' | 'year';

export interface SearchProviderOptions {
  resultsPerQuery?: number;
  topic?: SearchTopic;
  searchDepth?: SearchDepth;
  timeRange?: SearchTimeRange;
}

export interface SearchResultItem {
  title: string;
  link: string;
  displayLink: string;
  snippet: string;
  formattedUrl: string;
  raw?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SearchProviderResult {
  provider: SearchProviderName;
  items?: SearchResultItem[];
  raw?: unknown;
  [key: string]: unknown;
}

export interface SearchQueryResult {
  query: string;
  result?: SearchProviderResult;
  error?: ToolError;
}

export interface SearchProviderResponse {
  queries: SearchQueryResult[];
}

export interface SearchProvider {
  readonly rate?: QueryRate;
  readonly name: SearchProviderName;
  readonly displayName: string;
  search(
    query: string | string[],
    options?: SearchProviderOptions
  ): Promise<SearchProviderResponse>;
}

export abstract class BatchedSearchProvider implements SearchProvider {
  abstract readonly name: SearchProviderName;
  abstract readonly displayName: string;

  readonly rate: QueryRate;
  private readonly reserved = new WeakSet<Budget>();
  private readonly limiter: RateLimiterMemory;

  protected constructor(
    protected readonly concurrency: number,
    protected readonly logger?: pino.Logger
  ) {
    this.limiter = new RateLimiterMemory({ points: concurrency, duration: 1 });
    this.rate = {
      points: concurrency,
      intervalMs: 1000,
      current: () => this.limiter.get(this.name),
      reserve: async child => {
        await this.acquireRateLimit();
        if (child) this.reserved.add(child);
      },
    };
  }

  async search(
    query: string | string[],
    options?: SearchProviderOptions
  ): Promise<SearchProviderResponse> {
    return withCall(async () => {
      const { budget } = scope();
      if (Array.isArray(query) && query.length > 1) budget.validateQueryShape(query);
      else budget.validateQueries(query);
      const concurrency = Math.min(this.concurrency, budget.limits.concurrency);
      const queries = Array.isArray(query) ? [...query] : [query];
      if (queries.length > 1) inspectOutbound(queries, this.logger ?? logger);
      this.logger?.debug(
        { provider: this.name, queriesCount: queries.length },
        'Starting batched search provider requests'
      );

      const run = (q: string) => this.searchSingleWithRateLimit(q, options);
      const settled = await withTiming(
        this.logger ?? (console as unknown as pino.Logger),
        `${this.name}.search.batch`,
        () =>
          queries.length > 1
            ? settleQueryBatch(queries, run, concurrency, this.rate).then(batch => batch.settled)
            : Promise.allSettled(queries.map(run))
      );
      const results = settled.map((result, index) => {
        if (result.status === 'fulfilled') return result.value;
        const error = toToolError(result.reason);
        this.logger?.error(
          { provider: this.name, reason: error.code },
          'Search provider request failed'
        );
        return { query: queries[index], error };
      });
      return { queries: results };
    });
  }

  protected abstract searchSingle(
    query: string,
    options?: SearchProviderOptions
  ): Promise<SearchQueryResult>;

  private async searchSingleWithRateLimit(
    query: string,
    options?: SearchProviderOptions
  ): Promise<SearchQueryResult> {
    // One point admits one logical query. Transport retries stay inside
    // searchSingle and debit their actual submissions at the service boundary.
    if (!this.reserved.delete(scope().budget)) await this.rate.reserve();
    return withRequest(async () => {
      const result = await this.searchSingle(query, options);
      // Completed batches and extracted pages share the retained text pool.
      scope().budget.charge('textBytes', Buffer.byteLength(JSON.stringify(result)));
      return result;
    });
  }

  private async acquireRateLimit(): Promise<void> {
    for (;;) {
      try {
        await this.limiter.consume(this.name);
        this.logger?.debug({ provider: this.name }, 'Rate limit token acquired');
        return;
      } catch (error) {
        const res = error as RateLimiterRes;
        const delayMs = Math.max(50, res.msBeforeNext ?? 100);
        this.logger?.debug(
          { provider: this.name, delayMs, remainingPoints: res.remainingPoints },
          'Rate limited; waiting'
        );
        await delay(delayMs);
      }
    }
  }
}

export function displayLinkFromUrl(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function boundedResultsPerQuery(
  requested: number | undefined,
  maxResults: number,
  defaultResults = 5
): number {
  const normalized = requested ?? defaultResults;
  return Math.min(Math.max(normalized, 1), maxResults);
}
