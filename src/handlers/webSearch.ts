import { withCall, scope, checkDeadline, settleQueryBatch } from '../core/security/budget';
import { flows, snapshotAdmissions } from '../core/security/policy';
import { textBytes } from '../core/content/textBytes';
import { deliverEvidence } from '../core/similarity/evidence';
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
  includeMetadata: boolean,
  atStart?: (key: string) => boolean
): Promise<PageSearch> {
  try {
    const response = await handleReadFromPage(
      {
        url,
        query,
        maxResults: 30,
        includeMetadata,
        ...(atStart && !atStart('index:' + url) && { forceRefresh: true }),
      },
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

function minimizeProviderResult(result: NonNullable<SearchResultWithSimilarityType['result']>) {
  const { raw: _raw, items, ...rest } = result;
  return {
    ...rest,
    ...(Array.isArray(items) && {
      items: items.map(item => {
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
    // Validate request shape up front. A partially spent call can still
    // settle the funded occurrences and report the rest individually.
    scope().budget.validateQueryShape(input.query);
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
    const accepted = new Map<
      number,
      {
        result: SearchProviderResult;
        warnings: Set<WarningCode>;
        links: number[];
        next: number;
      }
    >();
    const serial = flows().retain && input.enableSimilaritySearch !== false;
    const atStart = serial && queries.length > 1 ? snapshotAdmissions() : undefined;
    const searchQuery = async (query: string, position: number) => {
      const response = await provider.search(query, {
        resultsPerQuery: input.resultsPerQuery,
        topic: input.topic,
        searchDepth: input.searchDepth,
        timeRange: input.timeRange,
      });
      const entry = response.queries.find(item => item.query === query);
      checkDeadline();
      if (entry?.error || !entry?.result) {
        return entry?.error ?? toToolError(undefined);
      }

      const result = { ...entry.result };
      const items = Array.isArray(entry.result.items)
        ? entry.result.items.map(item => {
            const { metadata: _metadata, ...providerItem } = item;
            return providerItem;
          })
        : undefined;

      if (items) result.items = items;
      // Publish before the first crawl. A child timer can reject the whole
      // callback at any await, including while a later page drains.
      // Choose crawl order independently from provider presentation order.
      const links = (items ?? [])
        .map((_, i) => i)
        .sort((a, b) => {
          const left = String(items![a].link),
            right = String(items![b].link);
          return left < right ? -1 : left > right ? 1 : a - b;
        })
        .slice(0, 3);
      const state = { result, warnings: new Set<WarningCode>(), links, next: 0 };
      accepted.set(position, state);
      if (items && input.enableSimilaritySearch !== false) {
        for (; state.next < links.length; state.next++) {
          const index = links[state.next];
          const item = items[index];
          const link = item.link;
          if (typeof link !== 'string') continue;
          let normalizedUrl: string;
          try {
            normalizedUrl = normalizeUrl(link);
          } catch {
            items[index] = {
              ...item,
              error: minimalError(toToolError(inputUrlError(link)), input.minimal),
            };
            continue;
          }
          await context?.sendProgress(20 + Math.round((state.next / 3) * 70), 100, 'page_fetch');
          checkDeadline();
          const page = await fetchAndSearchUrl(
            normalizedUrl,
            entry.query,
            childLogger,
            input.includeMetadata && !input.minimal,
            atStart
          );
          checkDeadline();
          if (page.error) {
            items[index] = { ...item, error: minimalError(page.error, input.minimal) };
            continue;
          }
          for (const warning of page.warnings ?? []) state.warnings.add(warning);
          const consolidatedChunks = page.chunks.map(chunk => ({
            id: chunk.id,
            text: chunk.text,
            score: chunk.score,
            scoreKind: chunk.scoreKind,
            sourceScores: chunk.sourceScores,
            section_path: chunk.sectionPath?.join('|'),
          }));
          items[index] = {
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
      }
      return undefined;
    };

    // Retained pages serialize by URL. Start each query's clock after the
    // preceding read releases its lock, even if both providers return one URL.
    const { settled, budgets } = await settleQueryBatch(
      queries,
      searchQuery,
      serial ? 1 : undefined,
      provider.rate
    );
    checkDeadline();
    const warnings = new Set<WarningCode>();
    const enhancedResults: SearchResultWithSimilarityType[] = settled.map((attempt, index) => {
      const query = queries[index];
      const state = accepted.get(index);
      const error = attempt.status === 'rejected' ? toToolError(attempt.reason) : attempt.value;
      if (!state)
        return { query, error: minimalError(error ?? toToolError(undefined), input.minimal) };
      const { result, next, links } = state;
      if (error && result.items) {
        for (const i of links.slice(next)) {
          result.items[i] = { ...result.items[i], error: minimalError(error, input.minimal) };
        }
      }
      for (const warning of state.warnings) warnings.add(warning);
      return {
        query,
        result: input.minimal ? minimizeProviderResult(result) : result,
      };
    });

    // Completion is advisory. Neither a stalled sink nor a rejected
    // notification can revoke an accepted result.
    const notify = async () => context?.sendProgress(100, 100, 'completed');
    if (accepted.size) void notify().catch(() => {});
    else await notify();
    if (enhancedResults.length > 0 && enhancedResults.every(entry => entry.error)) {
      return toolErrorResult(undefined, { code: 'all_queries_failed' }, enhancedResults);
    }
    const payload: SearchOutputType = {
      queries: enhancedResults,
      ...(warnings.size && { warnings: [...warnings].sort() }),
    };
    deliverEvidence(
      enhancedResults.flatMap(({ query, result }, occurrence) =>
        (result?.items ?? []).flatMap(item => {
          const refs = item.inPageMatchingReferences;
          if (!refs) return [];
          return [
            {
              query,
              occurrence,
              source: normalizeUrl(item.link),
              chunks: refs.relevantChunks,
              truncate: () => {
                item.truncated = true;
              },
            },
          ];
        })
      ),
      payload,
      budgets,
      (occurrence, omitEvidence) => {
        const entry = enhancedResults[occurrence];
        if (!entry.result) return entry;
        const result = omitEvidence
          ? { provider: entry.result.provider, items: [] }
          : minimizeProviderResult(entry.result);
        return { ...entry, result: { ...result, truncated: true } };
      }
    );
    enhancedResults.forEach(({ result }, occurrence) => {
      const owner = budgets[occurrence];
      if (!owner) return;
      for (const item of result?.items ?? []) {
        const refs = item.inPageMatchingReferences;
        if (!refs) continue;
        const bytes = refs.relevantChunks.reduce(
          (sum, c) => sum + textBytes(c.text) + textBytes(c.sectionPath),
          0
        );
        if (bytes > owner.remaining('textBytes')) {
          refs.relevantChunks = [];
          item.truncated = true;
        } else owner.charge('textBytes', bytes);
      }
    });
    return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }] };
  }).catch(cause => toolErrorResult(cause));
}
