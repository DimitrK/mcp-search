import { PACKAGE_VERSION } from '../utils/version';

export const APP_NAME = 'mcp-search';
export const APP_VERSION = PACKAGE_VERSION;

export const USER_AGENT = `${APP_NAME}/${APP_VERSION}`;

export const DEFAULT_EMBEDDING_DIMENSION = 1536;

export const CHUNK_OVERLAP_PERCENTAGE = 0.15;

export const TOKEN_ESTIMATION_RATIO = 4; // ~4 chars per token

export const DEDUPLICATION_SIMILARITY_THRESHOLD = 0.98;

export const SKELETON_DOM_THRESHOLDS = {
  TEXT_DENSITY: 0.01,
  MIN_PARAGRAPHS: 5,
  MIN_READABILITY_LENGTH: 500,
} as const;

export const PLAYWRIGHT_WORKER_POOL = {
  MAX_INSTANCES: 2,
  RECYCLE_AFTER_REQUESTS: 50,
} as const;

export const EMBEDDING_BATCH_SIZE = 32;

const ERROR_DESCRIPTION =
  'Tool failures return isError: true with the same {error} JSON object in text content and structuredContent. Error codes: invalid_url, unsupported_scheme, blocked_address, invalid_input, auth_required, forbidden, not_found, rate_limited, http_error, timeout, network_error, extraction_failed, browser_failed, all_queries_failed, limit_exceeded, endpoint_denied, disclosure_denied, capability_unavailable, internal_error. status and retryAfterMs appear only when supplied. Degraded successes retain note and add warnings: embedding_unavailable or raw_fallback.';

export const MCP_TOOL_DESCRIPTIONS = {
  WEB_SEARCH:
    'Search using a provider authorized for query disclosure. Enrichment uses lexical matching when semantic search is unavailable. Supports single or multiple queries with configurable results per query. For better results, use specific, domain-relevant terms and combine multiple related queries to capture different perspectives on the same topic. Returns provider search results enhanced with relevant content chunks from discovered pages when available. Set includeMetadata: true to attach structured metadata with per-field sources to crawled results, including pages with no matching chunks; the default is false. minimal: true always omits metadata, even when includeMetadata is true. Failed provider queries retain ordered {query, error} entries; failed crawls retain provider items with error. minimal: true removes error.message from item and query errors. ' +
    ERROR_DESCRIPTION,
  READ_FROM_PAGE:
    'Extract and retrieve web page content. Use query for lexical matching or semantic ranking when enabled. Use find instead for literal matches in document order with UTF-16 offsets, context, section paths and total count. Omit both or supply only an empty query for all chunks in document order. Caching requires retention permission. Use forceRefresh to request fresh content. Structured metadata is included by default, with title, siteName, byline, publishedAt, modifiedAt, lang, canonicalUrl, wordCount, truncated, and per-field sources for the seven declared fields. Set includeMetadata: false to omit it. ' +
    ERROR_DESCRIPTION,
  SCREENSHOT:
    'With verified browser isolation, capture a public HTTP(S) page as a JPEG image without indexing it. Choose viewport (default), content, or fullPage. Full-page capture stops at 4000 CSS pixels. Width, height, quality and image payload are bounded. Consent overlays are dismissed only by reject or close controls when dismissOverlays is true. Returns text metadata followed by an image block; success has no structuredContent. Private addresses are blocked.',
} as const;
