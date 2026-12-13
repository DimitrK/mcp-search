import { z } from 'zod';
import { urlString } from '../utils/urlString';

// web.search tool schemas
export const SearchInput = z.object({
  query: z
    .union([z.string(), z.array(z.string())])
    .describe(
      'Search query or array of queries to execute. Use specific, domain-relevant terms for better results. Single query as string, multiple queries as array for parallel batch processing to capture different perspectives (e.g., ["ZK rollup advantages", "zero-knowledge scaling benefits", "layer 2 blockchain pros"])'
    ),
  resultsPerQuery: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(5)
    .describe('Number of search results to return per query (1-50, default: 5)'),
  // Zod 4 applies nested defaults even inside .optional(). Keep these defaults in the schema metadata.
  minimal: z
    .boolean()
    .optional()
    .meta({ default: true })
    .describe(
      'Return minimal result data structure (default: true). It is recommended to leave this option to true.'
    ),
  includeMetadata: z
    .boolean()
    .default(false)
    .describe(
      'Attach structured metadata to crawled results when minimal is false (default: false). minimal: true always omits metadata.'
    ),
  enableSimilaritySearch: z
    .boolean()
    .optional()
    .meta({ default: true })
    .describe(
      'Enable semantic similarity search on discovered pages to return relevant content chunks (default: true). When disabled, returns only provider search results without content extraction.'
    ),
  topic: z
    .enum(['general', 'news', 'finance'])
    .optional()
    .meta({ default: 'general' })
    .describe(
      'Provider topic hint. Tavily supports general, news, and finance; Brave supports news filtering; unsupported providers ignore it.'
    ),
  searchDepth: z
    .enum(['basic', 'advanced', 'fast', 'ultra-fast'])
    .optional()
    .meta({ default: 'basic' })
    .describe(
      'Provider search depth hint. Used by Tavily; ignored by providers that do not support it.'
    ),
  timeRange: z
    .enum(['day', 'week', 'month', 'year'])
    .optional()
    .describe(
      'Provider time range hint. Supported by Google, Brave, and Tavily; ignored by providers that do not support it.'
    ),
});

export const RelevantChunk = z.object({
  id: z.string().describe('Unique identifier for this content chunk'),
  text: z.string().describe('The actual text content of the chunk'),
  score: z
    .number()
    .optional()
    .describe(
      'Selected cosine, maximum source cosine for a merge, or 0.5 for a lexical result. Omitted without a query.'
    ),
  scoreKind: z
    .literal('merged_max')
    .optional()
    .describe('Merged score is the largest source cosine.'),
  sourceScores: z
    .array(z.object({ id: z.string(), score: z.number() }))
    .optional()
    .describe('Original chunk IDs and selected cosine scores in rank order for a merged result.'),
  sectionPath: z
    .array(z.string())
    .optional()
    .describe(
      'Hierarchical path showing where this content appears in the page structure (e.g., ["Introduction", "Getting Started"])'
    ),
});

export const InPageMatchingReferences = z.object({
  lastCrawled: z.string().describe('ISO timestamp when the page was last crawled'),
  relevantChunks: z.array(RelevantChunk).describe('Array of relevant content chunks from the page'),
});

const SearchProviderName = z.enum(['google', 'brave', 'duckduckgo', 'tavily']);

// Search Result Schemas. The item shape is normalized across provider adapters.
export const SearchProviderItemMinimal = z
  .object({
    title: z.string().describe('Title of the search result'),
    link: urlString().describe('URL of the search result'),
    displayLink: z.string().describe('Display domain of the search result'),
    snippet: z.string().describe('Text snippet from the search result'),
    formattedUrl: z.string().describe('Formatted URL of the search result'),
    inPageMatchingReferences: InPageMatchingReferences.optional().describe(
      'Semantic similarity search results from this page'
    ),
  })
  .passthrough();

export const SearchProviderItemFull = SearchProviderItemMinimal.extend({
  kind: z.string().optional(),
  htmlTitle: z.string().optional(),
  htmlSnippet: z.string().optional(),
  pagemap: z.record(z.string(), z.unknown()).optional(),
  raw: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export const SearchProviderResultMinimal = z
  .object({
    provider: SearchProviderName.describe('Search provider that produced the result'),
    items: z.array(SearchProviderItemMinimal).optional(),
  })
  .passthrough();

export const SearchProviderResultFull = SearchProviderResultMinimal.extend({
  kind: z.string().optional(),
  url: z
    .object({
      type: z.string().optional(),
      template: z.string().optional(),
    })
    .optional(),
  queries: z
    .object({
      request: z
        .array(
          z.object({
            title: z.string().optional(),
            totalResults: z.string().optional(),
            searchTerms: z.string().optional(),
            count: z.number().optional(),
            startIndex: z.number().optional(),
            inputEncoding: z.string().optional(),
            outputEncoding: z.string().optional(),
            safe: z.string().optional(),
            cx: z.string().optional(),
          })
        )
        .optional(),
      nextPage: z
        .array(
          z.object({
            title: z.string().optional(),
            totalResults: z.string().optional(),
            searchTerms: z.string().optional(),
            count: z.number().optional(),
            startIndex: z.number().optional(),
            inputEncoding: z.string().optional(),
            outputEncoding: z.string().optional(),
            safe: z.string().optional(),
            cx: z.string().optional(),
          })
        )
        .optional(),
    })
    .optional(),
  context: z
    .object({
      title: z.string().optional(),
    })
    .optional(),
  searchInformation: z
    .object({
      searchTime: z.number().optional(),
      formattedSearchTime: z.string().optional(),
      totalResults: z.string().optional(),
      formattedTotalResults: z.string().optional(),
    })
    .optional(),
  items: z.array(SearchProviderItemFull).optional(),
  raw: z.unknown().optional(),
}).passthrough();

export const GoogleSearchItemMinimal = SearchProviderItemMinimal;
export const GoogleSearchItemFull = SearchProviderItemFull;
export const GoogleSearchResultMinimal = SearchProviderResultMinimal;
export const GoogleSearchResultFull = SearchProviderResultFull;

export const SearchResultWithSimilarity = z.object({
  query: z.string(),
  result: z
    .union([SearchProviderResultMinimal, SearchProviderResultFull])
    .optional()
    .describe('Normalized provider result with optional inPageMatchingReferences added to items'),
  error: z.unknown().optional(),
});

const retrievalWarnings = z.array(z.enum(['embedding_unavailable', 'raw_fallback'])).optional();

export const SearchOutput = z.object({
  warnings: retrievalWarnings,
  queries: z.array(SearchResultWithSimilarity),
});

// web.readFromPage tool schemas
export const ScreenshotInput = z.object({
  url: z.string().describe('HTTP(S) URL to navigate to; URL fragments are preserved'),
  capture: z.enum(['viewport', 'content', 'fullPage']).default('viewport'),
  width: z.number().int().min(320).max(1920).default(1280),
  height: z.number().int().min(240).max(1200).default(800),
  quality: z.number().int().min(40).max(90).default(80),
  dismissOverlays: z.boolean().default(true),
});

export type ScreenshotInputType = z.infer<typeof ScreenshotInput>;

const maxPatternUnits = 1024;
const patternLimitMessage = `Pattern must be at most ${maxPatternUnits} UTF-16 code units`;

const FindInput = z.object({
  pattern: z
    .string()
    // Keep maxLength in the published schema. Zod counts code points, unlike string.length.
    .max(maxPatternUnits, { error: patternLimitMessage, abort: true })
    .refine(pattern => pattern.length <= maxPatternUnits, patternLimitMessage)
    .regex(/\S/)
    .describe(`Literal text, up to ${maxPatternUnits} UTF-16 code units`),
  caseSensitive: z.boolean().default(false),
  wholeWord: z.boolean().default(false),
  contextChars: z.number().int().min(0).max(400).default(120).describe('Context on each side'),
  maxResults: z.number().int().min(1).max(100).default(20),
});

const PageInput = z.object({
  url: z.string().describe('The HTTP(S) URL of the web page to extract and search content from'),
  query: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe(
      'Optional query/queries for semantic search. With query: returns relevant chunks by similarity score (use specific terms, e.g. "ZK rollup advantages"; array of 2-4 variations improves results). Omit both query and find to return all chunks in document order.'
    ),
  forceRefresh: z
    .boolean()
    .default(false)
    .describe('Force re-fetch and re-process the page content, bypassing cache (default: false)'),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(8)
    .describe('Maximum number of relevant content chunks to return per query (1-50, default: 8)'),
  includeMetadata: z
    .boolean()
    .default(true)
    .describe(
      'Include structured page metadata and per-field sources (default: true). Set false to omit metadata.'
    ),
  find: FindInput.optional().describe('Find literal matches in page order. Omit query.'),
});

export const ReadFromPageInput = PageInput.refine(
  input => !input.find || input.query === undefined,
  {
    path: ['query'],
    message: 'Omit query when using find',
  }
);

export const ReadFromPageOutput = z.object({
  url: urlString().describe('The URL that was processed'),
  title: z
    .string()
    .nullable()
    .describe('Title of the web page, equal to metadata.title when metadata is present'),
  metadata: z
    .unknown()
    .nullable()
    .optional()
    .describe(
      'Structured page metadata, or null for old documents; omitted only when includeMetadata is false'
    ),
  lastCrawled: z
    .string()
    .describe('ISO timestamp when the page was last successfully crawled and processed'),
  queries: z
    .array(
      z.object({
        query: z.string().describe('The search query that was executed'),
        outcome: z
          .enum(['semantic_match', 'hybrid_match', 'lexical_match', 'no_match', 'not_attempted'])
          .optional(),
        method: z.enum(['semantic', 'lexical', 'hybrid']).optional(),
        warnings: retrievalWarnings,
        note: z.string().optional(),
        results: z
          .array(RelevantChunk)
          .describe(
            'Array of relevant content chunks matching the query, ordered by relevance score'
          ),
      })
    )
    .describe('Array of query results, one per input query'),
  warnings: retrievalWarnings,
  note: z
    .string()
    .optional()
    .describe('Optional note about any issues or limitations encountered during processing'),
});

export const FindPageOutput = ReadFromPageOutput.pick({
  url: true,
  title: true,
  metadata: true,
  warnings: true,
  note: true,
}).extend({
  matches: z.array(
    z.object({
      text: z.string(),
      offset: z
        .number()
        .int()
        .nonnegative()
        .describe('Zero-based offset in extracted page text, in UTF-16 code units'),
      context: z.string(),
      sectionPath: z.array(z.string()),
    })
  ),
  totalMatches: z.number().int().nonnegative().describe('Number of merged matches before limiting'),
  truncated: z.boolean(),
});

export type FindInputType = z.infer<typeof FindInput>;
export type FindPageOutputType = z.infer<typeof FindPageOutput>;

// Type exports
export type SearchInputType = z.infer<typeof SearchInput>;
export type SearchOutputType = z.infer<typeof SearchOutput>;
export type SearchResultWithSimilarityType = z.infer<typeof SearchResultWithSimilarity>;
export type SearchProviderResultMinimalType = z.infer<typeof SearchProviderResultMinimal>;
export type SearchProviderResultFullType = z.infer<typeof SearchProviderResultFull>;
export type SearchProviderItemMinimalType = z.infer<typeof SearchProviderItemMinimal>;
export type SearchProviderItemFullType = z.infer<typeof SearchProviderItemFull>;
export type GoogleSearchResultMinimalType = SearchProviderResultMinimalType;
export type GoogleSearchResultFullType = SearchProviderResultFullType;
export type GoogleSearchItemMinimalType = SearchProviderItemMinimalType;
export type GoogleSearchItemFullType = SearchProviderItemFullType;
export type InPageMatchingReferencesType = z.infer<typeof InPageMatchingReferences>;
export type ReadFromPageInputType = z.infer<typeof ReadFromPageInput>;
export type ReadFromPageOutputType = z.infer<typeof ReadFromPageOutput>;
export type RelevantChunkType = z.infer<typeof RelevantChunk>;
