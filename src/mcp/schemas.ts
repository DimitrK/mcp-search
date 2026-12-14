import { z } from 'zod';
export {
  read as ReadFromPageOutput,
  item as SearchProviderItemMinimal,
  type ReadPayload as ReadFromPageOutputType,
} from './results/contract';

// web.search tool schemas
export const SearchInput = z.strictObject({
  query: z
    .union([z.string(), z.array(z.string()).min(1)])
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
    .meta({ default: false })
    .describe('Omit optional provider display fields and nested error messages.'),
  includeMetadata: z
    .boolean()
    .default(false)
    .describe('Deprecated. Raw page metadata is never delivered.'),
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

export const RelevantChunk = z.strictObject({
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
    .array(z.strictObject({ id: z.string(), score: z.number() }))
    .optional()
    .describe('Original chunk IDs and selected cosine scores in rank order for a merged result.'),
  sectionPath: z
    .array(z.string())
    .optional()
    .describe(
      'Hierarchical path showing where this content appears in the page structure (e.g., ["Introduction", "Getting Started"])'
    ),
});

export const InPageMatchingReferences = z.strictObject({
  lastCrawled: z.string().describe('ISO timestamp when the page was last crawled'),
  relevantChunks: z.array(RelevantChunk).describe('Array of relevant content chunks from the page'),
});

export const ScreenshotInput = z.strictObject({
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

const FindInput = z.strictObject({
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

const PageInput = z.strictObject({
  url: z.string().describe('The HTTP(S) URL of the web page to extract and search content from'),
  query: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe(
      'Optional query/queries for semantic search. With query: returns relevant chunks by similarity score (use specific terms, e.g. "ZK rollup advantages"; array of 2-4 variations improves results). Omit both query and find to read a bounded page in document order.'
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
    .describe('Deprecated. Raw page metadata is never delivered.'),
  find: FindInput.optional().describe('Find literal matches in page order. Omit query.'),
});

export const ContinuationInput = z.strictObject({
  cursor: z.string().describe('Pass only the cursor from delivery to continue a bounded read.'),
});
export const ReadFromPageInput = PageInput.refine(
  input => !input.find || input.query === undefined,
  {
    path: ['query'],
    message: 'Omit query when using find',
  }
);

export type FindInputType = z.infer<typeof FindInput>;
export type SearchInputType = z.infer<typeof SearchInput>;
export type InPageMatchingReferencesType = z.infer<typeof InPageMatchingReferences>;
export type ReadFromPageInputType = z.infer<typeof ReadFromPageInput>;
export type RelevantChunkType = z.infer<typeof RelevantChunk>;
