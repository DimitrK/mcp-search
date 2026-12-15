## MCP Server Specification: Web Search and Page Reading

### Overview

- **Purpose**: Provide three MCP tools for web search, page reading with local semantic caching, and rendered screenshots.
- **Tools**:
  - `web.search`: Configured search provider adapter, batched queries, normalized responses.
  - `web.readFromPage`: Search a page semantically with `query`, locate literal text with `find`, or omit both to read all chunks in document order.
  - `web.screenshot`: Navigate a real page in Chromium and return a bounded JPEG with text metadata, without indexing.
- **Key decisions**:
  - Embedded store: DuckDB + VSS extension.
  - Embeddings: HTTP provider (OpenAI-compatible) for MVP.
  - Robots policy: Ignored.
  - No raw HTML in outputs; return extracted plain text.
  - Optional dynamic Playwright fallback for JS-heavy pages.

### Technology Stack

- **Language/Runtime**: TypeScript, Node 22+ (ESM)
- **MCP SDK**: `@modelcontextprotocol/sdk` (latest version, best effort backward compatibility)
- **Validation**: `zod` with schema validation
- **HTTP**: `undici` with connection pooling
- **HTML extraction**: `@mozilla/readability`, `cheerio`, `jsdom`
- **Optional rendering**: `playwright` (dynamic import)
- **Rate limiting**: `rate-limiter-flexible`
- **In-memory cache**: Built-in (environment & logger caching)
- **Persistent store**: DuckDB (`@duckdb/node-api`) with VSS extension
- **Filesystem paths**: `env-paths`
- **Hashing**: Node.js built-in `crypto` (SHA-256)
- **Logging**: `pino` with structured logging
- **Build**: custom `build.mjs` using esbuild for JS plus `tsc` declarations
- **Testing**: Jest + `ts-jest`, `nock` (HTTP mocks), `msw` optional
- **Lint/format**: ESLint (`@typescript-eslint/recommended`, best practices rules), Prettier
- **Package**: NPM distribution with proper exports and optional CLI

### Environment Variables

Always required:

```
EMBEDDING_SERVER_URL
EMBEDDING_SERVER_API_KEY
EMBEDDING_MODEL_NAME
```

Provider-specific:

```
SEARCH_ENGINE_API_KEY         # required when SEARCH_PROVIDER=google, brave, or tavily
GOOGLE_SEARCH_ENGINE_ID        # required when SEARCH_PROVIDER=google
```

Optional (defaults in parentheses):

```
SEARCH_PROVIDER               # default google; one of google, brave, duckduckgo, tavily
DATA_DIR                      # default via env-paths (e.g., ~/Library/Application Support/mcp-search)
SIMILARITY_THRESHOLD          # default 0.6
EMBEDDING_TOKENS_SIZE         # default 512
EMBEDDING_BATCH_SIZE          # default 8, max 32
OUTBOUND_INSPECTION_MODE      # observe (default) or enforce, set by the operator
REQUEST_TIMEOUT_MS            # default 20000
CONCURRENCY                   # default 2
ENABLE_SIMILARITY_SEARCH      # default true
VECTOR_DB_MODE                # default inline; one of inline, thread, process
VECTOR_DB_RESTART_ON_CRASH    # default false
```

With Zod 4, `EMBEDDING_TOKENS_SIZE` and `REQUEST_TIMEOUT_MS` must be positive safe
integers. For example, `9007199254740992` is rejected for either setting. When
`CONCURRENCY` is fractional and Google credentials are missing, validation reports
the integer error first. The credential errors appear after the integer is corrected.

### Tool Contracts (Zod)

For optional search fields, `.meta({ default: ... })` advertises a default in
`tools/list` and leaves the parsed field absent when omitted. In particular,
omitting `minimal` returns full results. Pass `minimal: true` for minimal results.

```ts
// web.search
export const SearchInput = z.object({
  query: z.union([z.string(), z.array(z.string())]),
  resultsPerQuery: z.number().int().min(1).max(50).default(5),
  minimal: z.boolean().optional().meta({ default: true }),
  includeMetadata: z.boolean().default(false),
  enableSimilaritySearch: z.boolean().optional().meta({ default: true }),
  topic: z.enum(['general', 'news', 'finance']).optional().meta({ default: 'general' }),
  searchDepth: z.enum(['basic', 'advanced', 'fast', 'ultra-fast']).optional().meta({ default: 'basic' }),
  timeRange: z.enum(['day', 'week', 'month', 'year']).optional(),
});

export const SearchOutput = z.object({
  queries: z.array(
    z.object({
      query: z.string(),
      result: z.unknown().optional(), // normalized provider result for a successful query
      error: z.unknown().optional(), // typed query failure
    })
  ),
});

// web.readFromPage tool schemas
export const ReadFromPageInput = z.object({
  url: z.string(), // syntactically valid string; URL validation returns a tool error
  query: z.union([z.string(), z.array(z.string())]).optional(),
  find: z.object({
    pattern: z.string().max(1024).regex(/\S/),
    caseSensitive: z.boolean().default(false),
    wholeWord: z.boolean().default(false),
    contextChars: z.number().int().min(0).max(400).default(120),
    maxResults: z.number().int().min(1).max(100).default(20),
  }).optional(),
  forceRefresh: z.boolean().default(false),
  maxResults: z.number().int().min(1).max(50).default(8),
  includeMetadata: z.boolean().default(true),
}).refine(input => !input.find || input.query === undefined);

export const RelevantChunk = z.object({
  id: z.string(),
  text: z.string(),
  score: z.number().optional(), // Omitted when no query provided (full content retrieval)
  sectionPath: z.array(z.string()).optional(),
});

export const ReadFromPageOutput = z.object({
  url: urlString(),
  title: z.string().nullable(),
  metadata: z.unknown().nullable().optional(),
  lastCrawled: z.string(),
  queries: z.array(
    z.object({
      query: z.string(),
      results: z.array(RelevantChunk),
    })
  ),
  warnings: z.array(z.enum(['embedding_unavailable', 'raw_fallback'])).optional(),
  note: z.string().optional(),
});

export const FindPageOutput = ReadFromPageOutput.pick({
  url: true, title: true, metadata: true, warnings: true, note: true,
}).extend({
  matches: z.array(z.object({
    text: z.string(),
    offset: z.number().int().nonnegative().describe('Zero-based offset in extracted page text, in UTF-16 code units'),
    context: z.string(),
    sectionPath: z.array(z.string()),
  })),
  totalMatches: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
```

### DuckDB + VSS Schema

- Per-model DB file at `DATA_DIR/db/mcp-{sanitized-model-name}.duckdb`.
- The filename is derived from `EMBEDDING_MODEL_NAME` by lowercasing, replacing non-alphanumeric characters with hyphens, and trimming leading/trailing hyphens.

```sql
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS documents (
  url TEXT PRIMARY KEY,
  title TEXT,
  etag TEXT,
  last_modified TEXT,
  last_crawled TIMESTAMP,
  content_hash TEXT
);

-- embedding dimension fixed at init (example 1536)
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  section_path TEXT,
  text TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  embedding FLOAT[1536],
  created_at TIMESTAMP DEFAULT now(),
  updated_at TIMESTAMP DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chunks_url_idx ON chunks(url);
```

Notes:

- Store both `embedding_model` and `embedding_dim` in `meta` table on first embed. Model mismatches are treated as DB corruption because each model should have its own DB file.
- Dimension changes for the same model drop and recreate the `chunks` table for that model-specific database only.
- All similarity search operations are scoped by `url`.
- Upsert only changed/new chunks using stable content hashes.
- Connection pooling manages concurrent access to file-based DuckDB.

### Content Processing Pipeline

- **Fetch**: `undici` with timeout (`REQUEST_TIMEOUT_MS`), custom user agent, gzip/br compression. Use conditional GET via `If-None-Match` when `etag` stored. `forceRefresh` bypasses cache.
  - Plain HTTP(S) fetches previously checked only the scheme. They now check the initial URL, each of up to three redirect targets, and all DNS answers used to connect. The guard blocks loopback, private IPv4 ranges, link-local addresses, CGNAT, IPv6 ULA, and cloud metadata endpoints. Fetching an internal host fails with `blocked_address`.
- **Extract**: Primary `@mozilla/readability` on JSDOM-parsed, sanitized DOM. Fallback `cheerio` targeting `article|main|div[role=main]`; remove `nav|aside|footer` and class patterns `(nav|menu|breadcrumb|footer|sidebar|promo|subscribe|cookie|gdpr|container|section)`.
- **Skeleton DOM detection**: Trigger Playwright fallback when: text density < 1%, `<p>` count < 5, or readability output < 500 chars.
- **Optional JS render**: Dynamic `playwright` import only when skeleton DOM detected. Worker pool (max 2 instances) with auto-recycling after 50 requests to prevent memory leaks.
- **Semantic chunking**: Build blocks by headings (`h1–h6`) and semantic HTML elements (`section`, `article`). Check for semantic class names (`container`, `section`). Split by paragraphs/sentences, merge to `EMBEDDING_TOKENS_SIZE` with configurable overlap (default 15%). Structure designed for future content-type awareness (code blocks, tables, lists).
- **Deduplication**: Drop duplicates by content hash and near-duplicates by cosine similarity > 0.98 or min-hash comparison.
- **Token estimation**: Use ~4 chars/token heuristic for chunk sizing.
- **Hashing**: `content_hash = sha256(extracted_main_text)`. Stable chunk `id = sha256(url + '|' + sectionPath + '|' + text)`.

### Similarity Search

- Cosine metric with VSS.
- Per query string: embed → query by `url` scope → order by `<->` operator → filter by `SIMILARITY_THRESHOLD` → return top `maxResults`.

```sql
SELECT id, text, section_path,
       1 - (embedding <=> ?::FLOAT[1536]) AS score
FROM chunks
WHERE url = ?
ORDER BY embedding <-> ?::FLOAT[1536]
LIMIT ?;
```

### Embeddings Provider (HTTP)

- `EMBEDDING_SERVER_URL` is the base URL; the provider calls `POST {EMBEDDING_SERVER_URL}/v1/embeddings` with `model: EMBEDDING_MODEL_NAME`.
- Batch up to 32 texts per request (`EMBEDDING_BATCH_SIZE`, default 8). One retry for 5xx with jitter. No retry for 429.
- On failure, degrade by returning longest content blocks and set `note` in output.

### `web.search` Behavior

- Uses the configured search provider adapter from `SEARCH_PROVIDER`.
- Google, Brave, and Tavily receive `SEARCH_ENGINE_API_KEY`; Google also requires `GOOGLE_SEARCH_ENGINE_ID`.
- Brave normalizes both top-level `web.results` and `news.results` into the shared search item shape.
- Tavily normalizes top-level `results`, preserving `score`, `published_date`, `raw_content`, `favicon`, `response_time`, and `request_id` when present.
- Provider hints are adapter-specific: `timeRange` maps to Google `dateRestrict`, Brave `freshness`, and Tavily `time_range`; `topic=news` maps to Brave `result_filter=news`; Tavily supports `topic`, `searchDepth`, and `timeRange`.
- Adapters clamp `resultsPerQuery` to provider API limits before sending outbound requests.
- Accepts `string | string[]`; when array, executes batches up to `CONCURRENCY`. `resultsPerQuery` applies per item; total results = `x * n`.
- Adapters normalize provider-specific responses into shared `items` entries containing `title`, `link`, `displayLink`, `snippet`, and `formattedUrl`.
- Provider-specific payloads are retained under `raw` when available.
- `includeMetadata` defaults to `false` and attaches stored page metadata to crawled results, even without matching chunks. `minimal: true` omits metadata regardless of `includeMetadata`.

### `web.screenshot` Behavior

Input: `url` (required HTTP(S), fragments preserved), `capture` (`viewport` by default, `content`, or `fullPage`), `width` (320–1920, default 1280), `height` (240–1200, default 800, viewport only), `quality` (40–90, default 80), and `dismissOverlays` (default true). There is no `store` option. Browser context configuration is shared with SPA extraction; screenshot navigation does not use fetched HTML or run extractor cleanup.

A successful call has exactly two blocks: text JSON metadata first, JPEG image second. Metadata contains final `url`, `requestedUrl` only after a redirect, `capture`, encoded `width`, `height`, `bytes`, `truncated`, optional `downscaled`, and `warnings`. Success has no `structuredContent`. Failures have the standard error envelope and no image.

Full-page and content capture stop at 4,000 CSS px. Raster output fits 1.15 MP and a 1,568 px longest edge; JPEG base64 is at most 1,500,000 characters. Encoding starts at requested quality, retries at at most 65 if needed, then progressively reduces dimensions from the original capture. `truncated` marks cut page content; `downscaled` marks reduced pixels. A near-uniform image is retried once after one second and then succeeds with `possibly_blank` if still uniform.

The browser uses reduced motion, disabled screenshot animations, hidden caret, font readiness and a bounded settle. Recognised consent banners may be rejected or closed; a banner with no safe control is hidden and reported as `consent_overlay_hidden`. Accept controls, authentication gates, paywalls, and ambiguous dialogs are untouched. A fresh context is used for each call. Initial URLs, redirects and subresources are checked for loopback, RFC 1918, link-local, CGNAT, IPv6 ULA, localhost and cloud metadata destinations. The 30 second call deadline includes the browser work, and the browser closes after each call. DNS rebinding remains outside hostname checking; Chromium sandboxing is disabled in this environment.

### `web.readFromPage` Behavior

**Three operational modes**

1. **With Query** (similarity search mode):

   - Accepts `query` as `string | string[]`
   - Embed queries → search chunks by URL scope → filter by `SIMILARITY_THRESHOLD` → return top `maxResults` per query
   - Returns chunks with similarity scores (0-1 range) ordered by relevance
   - Processes multiple queries in parallel batches up to `CONCURRENCY` limit

2. **Without query or find** (full content retrieval mode)
   - Triggered when `query` is: undefined (omitted), empty string `""`, empty array `[]`, or array of whitespace strings
   - Retrieves ALL chunks for the URL ordered by `created_at` (document flow order)
   - Ignores `maxResults` parameter - returns complete page content
   - Returns chunks WITHOUT `score` field (score is omitted, not 0 or null)
   - Single result entry with empty string `query: ""`

3. **Literal search with `find`**

   ```json
   { "url": "https://example.com/guide", "find": { "pattern": "C++", "caseSensitive": true } }
   ```

   - Supply a literal pattern of 1–1024 UTF-16 code units with at least one non-whitespace character. Leading and trailing spaces are significant. Invalid values, out-of-range options and any simultaneous `query` (even an empty one) produce MCP `InvalidParams` before retrieval.
   - Search the entire extracted `textContent` in document order. Compare code points using lowercase by default, preserving original spelling in the result. With `wholeWord`, neither neighbor may be a Unicode letter, mark, number or underscore.
   - Merge overlapping occurrences into their union. Adjacent occurrences remain separate. `totalMatches` counts merged ranges before applying `find.maxResults`. The top-level `maxResults` still applies only to semantic queries. `truncated` indicates that the returned list was shortened.
   - Each match has `text`, zero-based `offset` in UTF-16 code units, `context` including the match, and the `sectionPath` at its start (empty array before any heading). Thus `textContent.slice(offset, offset + text.length) === text`. Context extends at most `contextChars` code units per side, clipping inward at surrogate pairs and word boundaries where possible.
   - A miss succeeds with `matches: []`, `totalMatches: 0`, `truncated: false` and a note. Find responses omit `queries` and the variable crawl timestamp. Literal search bypasses chunking, embeddings, similarity search and the vector store.

**Common behavior**

- All modes honor `forceRefresh`. Ordinary reads include `lastCrawled`.
- `includeMetadata` defaults to `true`; `false` omits the metadata object. Old document rows return `metadata: null`.
- `metadata` has nullable `title`, `siteName`, `byline`, `publishedAt`, `modifiedAt`, `lang`, `canonicalUrl`, `wordCount`, and `truncated`. `sources` records `json-ld`, `meta`, `inferred`, or `null` for the seven declared fields only. The top-level title equals `metadata.title` when metadata is present. Dates are UTC ISO-8601 strings.

### Caching & Invalidation

- Persistent: `documents` row stores `etag`, `last_modified`, `content_hash`, `last_crawled`. `chunks` store stable `id`, `embedding`.
- Each fresh page extraction, including an ordinary read, populates a process-local cache of full text, headings and metadata keyed by normalized URL. It retains up to 64 pages and 16 Mi UTF-16 code units of text, evicting least recently used pages first. Larger pages are searched without being retained.
- A `find` cache hit skips HTTP entirely. On a miss, including after restart or eviction when only persistent chunks remain, fetch and extract once. Rendered chunks contain overlap, heading prefixes and changed whitespace, so they cannot reproduce exact source offsets. A forced find refreshes the text cache only.
- Ordinary reads retain their conditional HTTP and indexing behavior.

### Concurrency & Rate Limits

- Global concurrency cap `CONCURRENCY` (default 2) across network-bound ops.
- Provider calls are rate-limited via `rate-limiter-flexible`; Google retries once on 5xx with jitter and does not retry 429.
- Embedding requests batched with backpressure under the same cap.

### Error Handling

The stable validation message format applies only to schema-invalid tool
arguments, which return JSON-RPC `-32602`. The message lists the invalid fields
in deterministic order. `error.data.issues` contains the same issues with a
`path` array, a stable `code`, and a `message` for each one. Array positions are
numeric path segments.

Tool-level failures return an MCP tool result with `isError: true` and use the
error envelope and codes below. `content[0].text` is a JSON object identical to
`structuredContent`.

```json
{ "error": { "code": "rate_limited", "message": "The server rate limited the request.", "status": 429, "retryAfterMs": 30000 } }
```

`code` and `message` are required. The server authors one sentence for `message`; consumers use `code`. `status` is present when an HTTP status exists. `retryAfterMs` is a positive integer only when supplied by `Retry-After` on HTTP 429 or 503, parsed from delta-seconds or HTTP-date and capped at 24 hours. Unknown fields are omitted. No `url` or `hint` is emitted.

In enforcement mode, a credential in the initial arguments stops the operation before any external request. A literal `find` pattern may still search an eligible local snapshot. Browser requests use inspected GETs with selected headers. The guard refuses POST and WebSocket traffic in both modes.

If only embedding is denied, permitted local results remain available. Look for `credential_detected` with `recovery` set to `none` in the page’s `retrieval.error` or the enriched item’s `error`. Lexical fallback keeps its `embedding_unavailable` warning. A denial alone cannot establish partial coverage. Reads in document order report `not_run` for both coverage fields.

| Code | Condition |
| --- | --- |
| `invalid_url` | Malformed, empty, or non-HTTP(S) URL after normalization |
| `credential_detected` | A high-confidence credential blocked transmission. The fixed recovery value is `"none"`. |
| `blocked_address` | A page fetch, redirect, screenshot, or screenshot subresource targets a private, local, or cloud metadata address |
| `unsupported_scheme` | Explicit unsupported scheme (`file:`, `data:`, `javascript:`, `ftp:`) |
| `invalid_input` | Non-URL input validation beyond schema checks |
| `auth_required` | 401, or 403 with a login or paywall marker |
| `forbidden` | 403 without a login marker |
| `not_found` | 404 or 410 |
| `rate_limited` | 429 or provider rate limit |
| `http_error` | Other non-2xx response, including a malformed `Location` or a fourth redirect. Preserve the last response status. |
| `timeout` | Request, navigation, or extraction deadline |
| `network_error` | DNS, refused, reset, or TLS failure |
| `extraction_failed` | All extractors produced no usable text |
| `browser_failed` | Browser launch, crash, or navigation abort |
| `all_queries_failed` | All provider queries failed |
| `internal_error` | Storage, embedding wiring, or unexpected failure |

A failed crawl retains its provider item fields and adds `error`, including `status` and `retryAfterMs` when available. A failed provider query remains in order as `{ query, error }`; successful queries keep results. If every query fails, the call has `all_queries_failed` and includes every query entry. If provider items exist but every crawl fails, the search call remains a success. `minimal: true` removes the `message` from item and query errors while retaining the other known fields. An embedding outage or raw extraction can produce `embedding_unavailable` or `raw_fallback` warnings. Schema-invalid arguments and unknown tools remain JSON-RPC `-32602` and `-32601` errors. No `outputSchema` is advertised.

### Performance Optimizations

- **Parallel processing**: Multiple queries in `readFromPage` embed concurrently within `CONCURRENCY` limits.
- **Batch operations**: DuckDB inserts/updates performed in transactions for better performance.
- **Connection pooling**: Managed DuckDB connections for concurrent request handling.
- **Pipeline optimization**: Overlap fetching, extraction, and embedding where possible.

### Logging, Security, Observability

- Logging: `pino` debug level in development; redact secrets; log fetches, cache hits, embedding batches, DB init. Correlation IDs for request tracing.
- Security: only `http(s)` URLs; strip scripts/styles; ignore robots as specified; no auth flows.
- Inbound observations emit aggregate counts, rates and scanner timing through the logger. Source content, fingerprints and per-source findings stay out of these events.

#### Inbound inspection and replay

Handlers inspect eligible extracted text and metadata before selecting evidence. The [coverage module](src/core/security/inbound/coverage.ts) records inspection completeness and findings independently of the source decision. Coordinates refer to the original fields in UTF-16 units. The [coverage and field table](README.md#inbound-observations) describes the inputs for each tool.

The [publisher](src/mcp/results/publish.ts) validates supplied inspections against the original extraction and any selector-bound projection before metering. After successful direct admission it passes the validated payload to the [replay store](src/core/security/inbound/replay.ts) if the frame changed. The store fingerprints the delivered fields using the retained source records. This lookup cannot authorize an inspection for different content.

One slot holds the original identity, the retained sources with original fields and any distinct delivered view. Replay requires a unique matching slot. Equal visible prefixes from different originals remain ambiguous. Repeating the same admission refreshes the slot. The process keeps at most 1,024 slots and evicts all identities of the oldest slot together. Replay neither rescans evidence nor charges the call.

### Development Approach & Code Quality

- **Clean Code Practices**: Small functions with single responsibilities, clear naming conventions, explicit return types.
- **Modular Design**: Isolated modules by logic and domain responsibility; loose coupling, high cohesion.
- **File Organization**: Break code into small files; folders represent domain repositories of similar components.
- **Testability**: Design for easy unit testing; dependency injection where appropriate; mock-friendly interfaces.
- **ESLint Configuration**:
  - `eslint:recommended`, `@typescript-eslint/recommended`
  - `plugin:prettier/recommended`
  - Custom rules: no implicit any, no floating promises, prefer const, explicit return types on public APIs
- **Code Structure**: Domain-driven folder structure with clear separation of concerns.

### Build, Test, Release

- **Build**: `esbuild` to `dist/` ESM output; include TypeScript declarations; tree-shaking enabled.
- **Package.json**: Proper `exports` map, `bin` entry for CLI, peer dependencies for optional packages.
- **Tests**: Jest (`ts-jest`) with comprehensive coverage:
  - **Unit tests**: extractor, chunker, hasher, embedding provider, DB queries, token estimation
  - **Integration tests**: search and page-reading tools with mocked HTTP (`nock`) and HTML fixtures
  - **Golden tests**: deterministic chunk IDs and content extraction
  - **Error handling tests**: all error scenarios and fallback behaviors
- **CI/CD**: GitHub Actions with lint, typecheck, test matrix on Node 22/24; automated npm publish on git tags.
- **NPM Package**: Public package with MCP server entry point and optional CLI for debugging.
- **Docker support**: For containerized deployments

### MCP Protocol Requirements

- **Tool Registration**: MCP tool descriptions and input schemas; no output schema is advertised.
- **Error Responses**: Mirrored tool error payloads in text and structured content.
- **Protocol Version**: Target latest MCP protocol version with backward compatibility considerations.
- **Tool Descriptions**: Clear, agent-friendly descriptions for all tools explaining their purpose and usage.
- **Schema Validation**: Strict input validation using Zod schemas before processing.
- **Debugging Support**: Compatible with MCP library's debugging tools and inspector for development and troubleshooting.

### Project Structure

```
src/
  cli.ts                           # CLI entry point
  server.ts                        # MCP server orchestration
  config/
    environment.ts                 # Environment variable validation
    constants.ts                   # Application constants
  mcp/
    schemas.ts                     # Zod schemas for tool inputs/outputs
    results/                       # Evidence selection, envelopes and publication
    errors.ts                      # MCP-compliant error classes
    mcpServer.ts                   # Tool registration and MCP protocol setup
  handlers/
    webSearch.ts                   # web.search tool implementation
    readFromPage.ts                # web.readFromPage tool implementation
    screenshot.ts                  # web.screenshot tool implementation
  core/
    errors/                       # Tool error codes, mapping, and envelopes
    security/inbound/              # Field extraction, scanning, coverage and private replay
    search/
      googleClient.ts              # Google Custom Search API client
      searchProvider.ts            # Provider-neutral search adapter contract
      searchProviderFactory.ts     # Environment-based provider selection
      providers/                   # Brave, DuckDuckGo, and Tavily provider adapters
    content/
      httpContentFetcher.ts        # HTTP content fetching
      htmlContentExtractor.ts      # HTML content extraction (Readability + Cheerio)
      chunker.ts                   # Semantic content chunking
      extractors/                  # Readability, Cheerio, SPA, raw extraction strategies
    similarity/
      similaritySearchManager.ts   # Store/search orchestration and graceful degradation
      mappers/                     # Output mappers for MCP response shapes
    vector/
      embeddingProvider.ts         # Embedding provider interface
      providers/
        httpEmbeddingProvider.ts   # HTTP embedding provider (OpenAI-compatible)
        # Future: localEmbeddingProvider.ts for node-llama-cpp
      store/
        duckdbVectorStore.ts       # DuckDB + VSS storage implementation
        schema.ts                  # Database schema definitions
        workerPool.ts              # Inline/thread/process DB execution modes
  services/
    initialization.ts              # Environment and data directory initialization
  utils/
    urlValidator.ts                # URL validation and normalization
    logger.ts                      # Structured logging setup
    dataDirectory.ts               # DATA_DIR and DB directory creation
    databaseInspector.ts           # CLI inspection helpers
    databaseCleaner.ts             # CLI cleanup helpers
test/
  unit/
    core/                          # Unit tests for core modules
    handlers/                      # Unit tests for MCP handlers
    utils/                         # Unit tests for utilities
  integration/
    *.test.ts                      # Integration tests for MCP flows
  __mocks__/                       # Jest mocks
```

### Non-Functional Targets (MVP)

- P50 `web.readFromPage` (cached URL, single query, `maxResults=8`): < 300 ms
- First-time crawl+embed (~1.5K tokens page): < 3 s (provider-dependent)
- Storage footprint per chunk: ~2 KB text + ~6 KB embedding (@1536 dims)

### Future Iterations

- **Vector store abstraction**: Interface layer allowing swap from DuckDB VSS to specialized vector DBs (Qdrant, Weaviate) for better scaling beyond ~100k embeddings
- **Advanced chunking**: Content-type detection for code blocks, tables, and lists with specialized processing
- **Local embeddings**: via `node-llama-cpp` (GGUF models)
- **PDF and other file type parsing**
- **Metrics and health checks**
- **Robots handling toggle**
