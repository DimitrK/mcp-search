import { withCall, scope, checkDeadline, settleQueryBatch } from '../core/security/budget';
import { flows } from '../core/security/policy';
import type pino from 'pino';
import {
  SearchInput,
  type SearchOutputType,
  type ReadFromPageOutputType,
  type RelevantChunkType,
  type SearchResultWithSimilarityType,
} from '../mcp/schemas';
import { getEnvironment } from '../config/environment';
import { normalizeUrl } from '../utils/urlValidator';
import { generateCorrelationId } from '../utils/logger';
import { InPageMatchingReferencesMapper } from '../core/similarity/mappers/inPageMatchingReferencesMapper';
import { handleReadFromPage } from './readFromPage';
import type { HandlerContext } from '../mcp/mcpServer';
import { createSearchProviderFromEnvironment } from '../core/search/searchProviderFactory';
import {
  minimalToolError,
  toToolError,
  toolErrorResult,
  UrlInputError,
  type ToolError,
  type WarningCode,
  type ToolResult,
} from '../core/errors';
import type { SearchProvider, SearchProviderResult } from '../core/search/searchProvider';

interface PageSearch {
  warnings?: WarningCode[];
  retrieval?: Omit<ReadFromPageOutputType['queries'][number], 'results' | 'query'>;
  chunks: Array<RelevantChunkType & { score: number }>;
  lastCrawled?: string;
  metadata?: unknown;
  error?: ToolError;
}

async function fetchAndSearchUrl(
  url: string,
  query: string,
  logger: pino.Logger,
  includeMetadata: boolean
): Promise<PageSearch> {
  try {
    const response = await handleReadFromPage(
      { url, query, maxResults: 30, includeMetadata },
      logger
    );
    // A read error is a normal MCP result, so check it before interpreting page data.
    if ('isError' in response && response.isError) {
      return { chunks: [], error: response.structuredContent.error };
    }
    const page = JSON.parse(response.content[0].text) as ReadFromPageOutputType;
    const entry = page.queries?.[0];
    return {
      chunks: (entry?.results ?? []) as PageSearch['chunks'],
      warnings: page.warnings,
      retrieval: entry?.outcome && {
        outcome: entry.outcome,
        method: entry.method,
        note: entry.note,
      },
      lastCrawled: page.lastCrawled,
      metadata: page.metadata,
    };
  } catch (cause) {
    return { chunks: [], error: toToolError(cause) };
  }
}

function inputUrlError(url: string): UrlInputError {
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(url)?.[0].toLowerCase();
  return new UrlInputError(
    scheme && ['file:', 'data:', 'javascript:', 'ftp:'].includes(scheme)
      ? 'unsupported_scheme'
      : 'invalid_url'
  );
}

function minimalError(error: ToolError, minimal?: boolean): ToolError | Omit<ToolError, 'message'> {
  return minimal ? minimalToolError(error) : error;
}

function minimizeProviderResult(result: Record<string, unknown>): Record<string, unknown> {
  const { raw: _raw, items, ...rest } = result;
  return {
    ...rest,
    ...(Array.isArray(items) && {
      items: items.map((item: Record<string, unknown>) => {
        const { raw: _itemRaw, metadata: _metadata, ...minimal } = item;
        return minimal;
      }),
    }),
  };
}

export async function handleWebSearch(
  args: unknown,
  logger: pino.Logger,
  context?: HandlerContext
): Promise<{ content: { type: 'text'; text: string }[] } | ToolResult> {
  const input = SearchInput.parse(args);
  return withCall(async () => {
    scope().budget.validateQueries(input.query);
    if (!flows().search) return toolErrorResult(undefined, { code: 'disclosure_denied' });
    const queries = Array.isArray(input.query) ? input.query : [input.query];
    const childLogger = logger.child({ correlationId: generateCorrelationId() });
    let provider: SearchProvider;
    try {
      provider = createSearchProviderFromEnvironment(getEnvironment(), childLogger);
    } catch (cause) {
      return toolErrorResult(cause);
    }

    await context?.sendProgress(0, 100, 'search_started');
    // Keep the provider submission, retries and every enriched item under the
    // same query's allowance, even when a page read embeds a mixed batch.
    const searchQuery = async (query: string) => {
      const response = await provider.search(query, {
        resultsPerQuery: input.resultsPerQuery,
        topic: input.topic,
        searchDepth: input.searchDepth,
        timeRange: input.timeRange,
      });
      const entry = response.queries.find(item => item.query === query);
      const warnings = new Set<WarningCode>();
      checkDeadline();
      if (entry?.error || !entry?.result) {
        const error = minimalError(entry?.error ?? toToolError(undefined), input.minimal);
        return { entry: { query, error }, warnings };
      }

      const result: Record<string, unknown> = { ...entry.result };
      const items = Array.isArray(entry.result.items)
        ? entry.result.items.map(item => {
            const { metadata: _metadata, ...providerItem } = item;
            return providerItem;
          })
        : undefined;

      if (items && input.enableSimilaritySearch !== false) {
        const enhancedItems = [...items];
        for (let index = 0; index < Math.min(items.length, 3); index++) {
          const item = items[index];
          const link = item.link;
          if (typeof link !== 'string') continue;
          let normalizedUrl: string;
          try {
            normalizedUrl = normalizeUrl(link);
          } catch {
            enhancedItems[index] = {
              ...item,
              error: minimalError(toToolError(inputUrlError(link)), input.minimal),
            };
            continue;
          }
          await context?.sendProgress(20 + Math.round((index / 3) * 70), 100, 'page_fetch');
          const page = await fetchAndSearchUrl(
            normalizedUrl,
            entry.query,
            childLogger,
            input.includeMetadata && !input.minimal
          );
          if (page.error) {
            enhancedItems[index] = { ...item, error: minimalError(page.error, input.minimal) };
            continue;
          }
          for (const warning of page.warnings ?? []) warnings.add(warning);
          const consolidatedChunks = page.chunks.map(chunk => ({
            id: chunk.id,
            text: chunk.text,
            score: chunk.score,
            scoreKind: chunk.scoreKind,
            sourceScores: chunk.sourceScores,
            section_path: chunk.sectionPath?.join('|'),
          }));
          enhancedItems[index] = {
            ...item,
            ...(page.warnings?.length && { warnings: page.warnings }),
            ...(page.retrieval && { retrieval: page.retrieval }),
            ...(input.includeMetadata && !input.minimal && { metadata: page.metadata ?? null }),
            ...(page.chunks.length > 0 && {
              inPageMatchingReferences: InPageMatchingReferencesMapper.mapChunksToInPageMatching(
                consolidatedChunks,
                page.lastCrawled
              ),
            }),
          };
        }
        result.items = enhancedItems;
      } else if (items) {
        result.items = items;
      }
      const output = (
        input.minimal ? minimizeProviderResult(result) : result
      ) as SearchProviderResult;
      return { entry: { query, result: output }, warnings };
    };

    // Retained pages serialize by URL. Start each query's clock after the
    // preceding read releases its lock, even if both providers return one URL.
    const serial = flows().retain && input.enableSimilaritySearch !== false;
    const settled = await settleQueryBatch(queries, searchQuery, serial ? 1 : undefined);
    checkDeadline();
    const warnings = new Set<WarningCode>();
    const enhancedResults: SearchResultWithSimilarityType[] = settled.map((attempt, index) => {
      if (attempt.status === 'rejected') {
        return {
          query: queries[index],
          error: minimalError(toToolError(attempt.reason), input.minimal),
        };
      }
      for (const warning of attempt.value.warnings) warnings.add(warning);
      return attempt.value.entry;
    });

    await context?.sendProgress(100, 100, 'completed');
    if (enhancedResults.length > 0 && enhancedResults.every(entry => entry.error)) {
      return toolErrorResult(undefined, { code: 'all_queries_failed' }, enhancedResults);
    }
    const payload: SearchOutputType = {
      queries: enhancedResults,
      ...(warnings.size && { warnings: [...warnings] }),
    };
    return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }] };
  }).catch(cause => toolErrorResult(cause));
}
