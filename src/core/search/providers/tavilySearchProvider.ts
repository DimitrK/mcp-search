import { HttpStatusError } from '../../errors';
import { parseRetryAfter } from '../../content/retryAfter';
import { serviceRequest } from '../../security/fetchGuard';
import type pino from 'pino';
import { z } from 'zod';
import { urlString } from '../../../utils/urlString';
import {
  BatchedSearchProvider,
  boundedResultsPerQuery,
  displayLinkFromUrl,
  SearchProviderOptions,
  SearchQueryResult,
} from '../searchProvider';

const TAVILY_API_URL = 'https://api.tavily.com/search';
// Both fields map Infinity and -Infinity to null and reject explicit null and NaN.
// response_time converts strings with Number first, so string infinities also become null.
// score rejects strings, and "NaN" is invalid for either field.
const TavilyNumberSchema = z.preprocess((value, ctx) => {
  if (value === null) {
    ctx.addIssue({ code: 'invalid_type', expected: 'number', input: value });
    return z.NEVER;
  }
  return value === Infinity || value === -Infinity ? null : value;
}, z.number().nullable());

const TavilyResponseTimeSchema = z.preprocess(
  value => (typeof value === 'string' ? Number(value) : value),
  TavilyNumberSchema
);

const TavilyResultSchema = z
  .object({
    title: z.string().optional(),
    url: urlString().optional(),
    content: z.string().optional(),
    score: TavilyNumberSchema.optional(),
    raw_content: z.string().nullable().optional(),
    favicon: urlString().optional(),
    published_date: z.string().optional(),
  })
  .passthrough();

const TavilySearchResponseSchema = z
  .object({
    query: z.string().optional(),
    answer: z.string().nullable().optional(),
    follow_up_questions: z.array(z.string()).nullable().optional(),
    images: z.array(z.unknown()).optional(),
    results: z.array(TavilyResultSchema).optional(),
    response_time: TavilyResponseTimeSchema.optional(),
    request_id: z.string().optional(),
  })
  .passthrough();

export class TavilySearchProvider extends BatchedSearchProvider {
  readonly name = 'tavily' as const;
  readonly displayName = 'Tavily Search';

  constructor(
    private readonly apiKey: string,
    concurrency: number,
    logger?: pino.Logger
  ) {
    super(concurrency, logger);

    if (!apiKey) {
      throw new Error('Tavily Search API key is required');
    }
  }

  protected async searchSingle(
    query: string,
    options?: SearchProviderOptions
  ): Promise<SearchQueryResult> {
    const requestBody = {
      query,
      topic: options?.topic ?? 'general',
      search_depth: options?.searchDepth ?? 'basic',
      max_results: boundedResultsPerQuery(options?.resultsPerQuery, 20),
      ...(options?.timeRange ? { time_range: options.timeRange } : {}),
    };

    const { statusCode, body, headers } = await serviceRequest(
      TAVILY_API_URL,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      },
      this.name
    );
    const responseBody = await body.json();

    if (statusCode < 200 || statusCode >= 300) {
      throw new HttpStatusError(
        statusCode,
        false,
        statusCode === 429 || statusCode === 503
          ? parseRetryAfter(headers?.['retry-after'] as string | string[] | undefined)
          : undefined
      );
    }

    const parsed = TavilySearchResponseSchema.parse(responseBody);
    const items = (parsed.results ?? [])
      .filter(result => result.url && result.title)
      .map(result => ({
        title: result.title!,
        link: result.url!,
        displayLink: displayLinkFromUrl(result.url!),
        snippet: result.content || '',
        formattedUrl: result.url!,
        score: result.score,
        publishedDate: result.published_date,
        favicon: result.favicon,
        rawContent: result.raw_content,
        raw: result,
      }));

    return {
      query,
      result: {
        provider: this.name,
        items,
        answer: parsed.answer,
        followUpQuestions: parsed.follow_up_questions,
        responseTime: parsed.response_time,
        requestId: parsed.request_id,
        raw: parsed,
      },
    };
  }
}
