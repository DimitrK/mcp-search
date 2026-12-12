import type pino from 'pino';
import {
  SearchInput,
  SearchOutputType,
  SearchResultWithSimilarityType,
  SearchProviderResultMinimalType,
  SearchProviderResultFullType,
  SearchProviderItemMinimalType,
} from '../mcp/schemas';
import { getEnvironment } from '../config/environment';
import { normalizeUrl } from '../utils/urlValidator';
import { generateCorrelationId } from '../utils/logger';
import { InPageMatchingReferencesMapper } from '../core/similarity/mappers/inPageMatchingReferencesMapper';
import { handleReadFromPage } from './readFromPage';
import type { PageMetadata } from '../core/content/metadata';
import type { HandlerContext } from '../mcp/mcpServer';
import { createSearchProviderFromEnvironment } from '../core/search/searchProviderFactory';

/**
 * Fetches and indexes a URL using readFromPage, returning similarity search results
 * Reuses the readFromPage handler to avoid code duplication
 * Note: Does not pass context to readFromPage since webSearch manages its own progress
 */
async function fetchAndSearchUrl(
  url: string,
  query: string,
  logger: pino.Logger,
  correlationId: string,
  includeMetadata: boolean
): Promise<{
  url: string;
  chunks: Array<{ id: string; text: string; score: number; sectionPath?: string[] }>;
  lastCrawled?: string;
  metadata?: PageMetadata | null;
}> {
  const childLogger = logger.child({ correlationId, url });

  try {
    // Reuse readFromPage handler which handles crawling, indexing, and similarity search
    // Don't pass context here - webSearch manages its own progress reporting
    // Use higher maxResults (30) to capture all relevant chunks above threshold
    // These will be consolidated by the similarity search pipeline
    const result = await handleReadFromPage(
      {
        url,
        query, // Use the actual search query for context
        maxResults: 30, // Higher limit to get all relevant chunks above threshold
        includeMetadata,
      },
      logger,
      undefined // No progress context - parent handles it
    );

    // Parse the response to extract relevant chunks
    const parsedResponse = JSON.parse(result.content[0].text);
    const relevantChunks = parsedResponse.queries?.[0]?.results || [];

    childLogger.debug(
      { chunkCount: relevantChunks.length },
      'Successfully fetched and searched URL'
    );

    return {
      url,
      chunks: relevantChunks,
      lastCrawled: parsedResponse.lastCrawled,
      metadata: parsedResponse.metadata,
    };
  } catch (error) {
    childLogger.warn({ error }, 'Failed to fetch and search URL - returning empty results');
    return { url, chunks: [], lastCrawled: undefined };
  }
}

export async function handleWebSearch(
  args: unknown,
  logger: pino.Logger,
  context?: HandlerContext
): Promise<{ content: { type: 'text'; text: string }[] }> {
  const input = SearchInput.parse(args);
  const correlationId = generateCorrelationId();
  const childLogger = logger.child({ correlationId });

  childLogger.info({ input }, 'Processing web search request');

  const env = getEnvironment();
  const searchProvider = createSearchProviderFromEnvironment(env, childLogger);

  // Phase 1: Execute provider search
  await context?.sendProgress(0, 100, `Starting ${searchProvider.displayName} search...`);
  const rawResult = await searchProvider.search(input.query, {
    resultsPerQuery: input.resultsPerQuery,
    topic: input.topic,
    searchDepth: input.searchDepth,
    timeRange: input.timeRange,
  });

  const enhancedResults: SearchResultWithSimilarityType[] = [];

  // Phase 2: Process each query result
  for (const queryResult of rawResult.queries) {
    let enhancedProviderResult: SearchProviderResultMinimalType | SearchProviderResultFullType;

    // Phase 3: Fetch and search URLs if similarity search is enabled
    if (
      input.enableSimilaritySearch !== false &&
      queryResult.result &&
      typeof queryResult.result === 'object'
    ) {
      const googleResult = { ...(queryResult.result as Record<string, unknown>) };
      const originalItems = googleResult.items as Array<Record<string, unknown>> | undefined;
      const items = originalItems?.map(item => {
        const { metadata: _metadata, ...rest } = item;
        return rest;
      });
      if (items) googleResult.items = items;

      if (items && Array.isArray(items)) {
        // Extract URLs from top 3 results for performance
        const urls = items
          .slice(0, 3)
          .map(item => item.link as string)
          .filter((url): url is string => typeof url === 'string')
          .map(url => normalizeUrl(url));

        if (urls.length > 0) {
          // Phase 3: Fetch and search URLs using readFromPage (handles crawling, indexing, and similarity search)
          // Progress calculation: 1 step for provider search + 3 steps per URL
          // Each URL has 3 sub-steps: crawl, embeddings, similarity search
          const totalSteps = 1 + urls.length * 3;
          let currentStep = 1; // Provider search completed

          childLogger.debug({ urlCount: urls.length, totalSteps }, 'Fetching and searching URLs');
          await context?.sendProgress(
            Math.round((currentStep / totalSteps) * 100),
            100,
            `${searchProvider.displayName} search completed. Processing ${urls.length} URL${urls.length > 1 ? 's' : ''}...`
          );

          // Process URLs with granular progress updates
          const searchResults: Array<
            PromiseSettledResult<{
              url: string;
              chunks: Array<{ id: string; text: string; score: number; sectionPath?: string[] }>;
              lastCrawled?: string;
              metadata?: PageMetadata | null;
            }>
          > = [];

          for (let i = 0; i < urls.length; i++) {
            const url = urls[i];
            const urlNum = i + 1;

            // Step 1 for this URL: Crawling
            currentStep++;
            await context?.sendProgress(
              Math.round((currentStep / totalSteps) * 100),
              100,
              `[${urlNum}/${urls.length}] Crawling page: ${new URL(url).hostname}...`
            );

            // Small delay to allow progress to be visible
            await new Promise(resolve => setTimeout(resolve, 10));

            // Step 2 for this URL: Creating embeddings (happens during fetchAndSearchUrl)
            currentStep++;
            await context?.sendProgress(
              Math.round((currentStep / totalSteps) * 100),
              100,
              `[${urlNum}/${urls.length}] Creating embeddings...`
            );

            // Execute the actual work
            const result = await fetchAndSearchUrl(
              url,
              queryResult.query,
              childLogger,
              correlationId,
              input.includeMetadata && !input.minimal
            ).catch(_error => ({ url, chunks: [], lastCrawled: undefined }));

            // Step 3 for this URL: Similarity search completed
            currentStep++;
            await context?.sendProgress(
              Math.round((currentStep / totalSteps) * 100),
              100,
              `[${urlNum}/${urls.length}] Similarity search completed`
            );

            searchResults.push({
              status: 'fulfilled' as const,
              value: result,
            });
          }

          // Build a map of URL -> search results
          const resultsMap = new Map<
            string,
            {
              chunks: Array<{ id: string; text: string; score: number; sectionPath?: string[] }>;
              lastCrawled?: string;
              metadata?: PageMetadata | null;
            }
          >();
          for (const result of searchResults) {
            if (
              result.status === 'fulfilled' &&
              (result.value.chunks.length > 0 ||
                result.value.lastCrawled ||
                result.value.metadata !== undefined)
            ) {
              resultsMap.set(result.value.url, {
                chunks: result.value.chunks,
                lastCrawled: result.value.lastCrawled,
                metadata: result.value.metadata,
              });
            }
          }

          // Integrate semantic matches into provider search items
          if (resultsMap.size > 0) {
            const enhancedItems = items.map(item => {
              const url = item.link as string;
              if (!url || typeof url !== 'string') return item;

              const normalizedUrl = normalizeUrl(url);
              const searchResult = resultsMap.get(normalizedUrl);

              if (searchResult) {
                // Map the chunks to the expected format
                const consolidatedChunks = searchResult.chunks.map(chunk => ({
                  id: chunk.id,
                  text: chunk.text,
                  score: chunk.score,
                  section_path: chunk.sectionPath?.join('|'),
                }));

                return {
                  ...item,
                  ...(input.includeMetadata &&
                    !input.minimal && { metadata: searchResult.metadata ?? null }),
                  ...(searchResult.chunks.length > 0 && {
                    inPageMatchingReferences:
                      InPageMatchingReferencesMapper.mapChunksToInPageMatching(
                        consolidatedChunks,
                        searchResult.lastCrawled
                      ),
                  }),
                };
              }

              return item;
            });

            // Update the provider result with enhanced items
            googleResult.items = enhancedItems;
          }
        }
      }

      // Apply minimal filtering
      enhancedProviderResult = input.minimal
        ? minimizeProviderResult(googleResult)
        : (googleResult as SearchProviderResultFullType);
    } else {
      // No embedding service or invalid result, just apply minimal filtering
      const result = { ...(queryResult.result as Record<string, unknown>) };
      if (Array.isArray(result.items))
        result.items = result.items.map((item: Record<string, unknown>) => {
          const { metadata: _metadata, ...rest } = item;
          return rest;
        });
      enhancedProviderResult = input.minimal
        ? minimizeProviderResult(result)
        : (result as SearchProviderResultFullType);
    }

    const enhancedResult: SearchResultWithSimilarityType = {
      query: queryResult.query,
      result: enhancedProviderResult,
    };

    enhancedResults.push(enhancedResult);
  }

  const searchResult: SearchOutputType = {
    queries: enhancedResults,
  };

  await context?.sendProgress(100, 100, 'All searches completed');

  childLogger.info(
    {
      totalQueries: enhancedResults.length,
      queriesWithSimilarity: enhancedResults.filter(r => {
        const result = r.result as Record<string, unknown>;
        const items = result.items as Array<Record<string, unknown>> | undefined;
        return items?.some(item => item.inPageMatchingReferences) || false;
      }).length,
    },
    'Web search with similarity matching completed successfully'
  );

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(searchResult satisfies SearchOutputType, null, 2),
      },
    ],
  };
}

function minimizeProviderResult(result: Record<string, unknown>): SearchProviderResultMinimalType {
  const { items, raw: _raw, provider, ...resultMetadata } = result;
  const minimized: SearchProviderResultMinimalType = {
    ...(resultMetadata as Record<string, unknown>),
    provider: provider as SearchProviderResultMinimalType['provider'],
  };

  if (Array.isArray(items)) {
    minimized.items = items.map(item => {
      const {
        title,
        link,
        displayLink,
        snippet,
        formattedUrl,
        raw: _itemRaw,
        metadata: _metadata,
        ...itemMetadata
      } = item as Record<string, unknown>;

      const minimalItem: SearchProviderItemMinimalType = {
        ...(itemMetadata as Record<string, unknown>),
        title: title as string,
        link: link as string,
        displayLink: displayLink as string,
        snippet: snippet as string,
        formattedUrl: formattedUrl as string,
      };

      return minimalItem;
    });
  }

  return minimized;
}
