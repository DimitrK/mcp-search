# MCP Search

[![CI/CD Pipeline](https://github.com/DimitrK/mcp-search/actions/workflows/ci.yml/badge.svg)](https://github.com/DimitrK/mcp-search/actions/workflows/ci.yml)
[![Coverage](https://codecov.io/gh/DimitrK/mcp-search/branch/master/graph/badge.svg)](https://codecov.io/gh/dimitrK/mcp-search)
[![npm version](https://badge.fury.io/js/%40dimitrk%2Fmcp-search.svg)](https://badge.fury.io/js/%40dimitrk%2Fmcp-search)
[![Docker Pulls](https://img.shields.io/docker/pulls/dimitrisk/mcp-search)](https://hub.docker.com/r/dimitrisk/mcp-search)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A Model Context Protocol (MCP) server for web search and page retrieval with optional semantic ranking and local caching.

**0.6.0 changes the defaults.** HTTP reading, lexical matching and literal `find` work without credentials. Search requires permission to disclose queries. Review the [migration example](RELEASE.md#060-breaking-changes) before upgrading.

## ✨ Features

- 🔍 **Search Provider Adapters**: Google Custom Search, Brave Search, DuckDuckGo, or Tavily with normalized results
- 🧠 **Semantic Page Reading**: Extract and chunk content with embedding-based similarity search
- 📸 **Rendered Screenshots**: Capture viewport, content, or full page as a bounded JPEG without indexing
- 💾 **Local Vector Caching**: Optional DuckDB storage for approved public content
- 🛡️ **Production Security**: Input validation, content filtering, graceful degradation
- 📊 **Observability**: Structured logging, correlation IDs, performance metrics
- 🐳 **Container Ready**: Docker support with multi-platform builds
- ⚡ **High Performance**: P50 < 300ms cached, < 3s first-time extraction
- 🔧 **CLI Tools**: Health checks, database inspection, cleanup utilities

## 🚀 Quick Start

### Prerequisites

Follow this guide to create your Google Search API credentials: [Programmable Search Engine](https://developers.google.com/custom-search/v1/introduction).

### Installing MCP through NPM

[![Add MCP Server web-search to LM Studio](https://files.lmstudio.ai/deeplink/mcp-install-dark.svg)](https://lmstudio.ai/install-mcp?name=web-search&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBkaW1pdHJrL21jcC1zZWFyY2giXSwiZW52Ijp7IlNFQVJDSF9QUk9WSURFUiI6Imdvb2dsZSIsIlNFQVJDSF9FTkdJTkVfQVBJX0tFWSI6IltFTlRFUiBTRUFSQ0ggRU5HSU5FIEFQSSBLRVldIiwiR09PR0xFX1NFQVJDSF9FTkdJTkVfSUQiOiJbRU5URVIgR09PR0xFIFNFQVJDSCBFTkdJTkUgSURdIiwiQUxMT1dfU0VBUkNIX0RJU0NMT1NVUkUiOiJ0cnVlIn19)

#### Install Playwright (optional - enables crawling SPAs)

The default `npx @dimitrk/mcp-search` setup runs without Playwright. To enable browser-backed SPA extraction and `web.screenshot` in an npm-based MCP config, install the Chromium browser once and include Playwright in the same `npx` execution environment as the MCP package:

```bash
npx playwright@1.60.0 install --with-deps chromium
```

```json
{
  "command": "npx",
  "args": [
    "-y",
    "--package",
    "@dimitrk/mcp-search",
    "--package",
    "playwright@1.60.0",
    "mcp-search"
  ]
}
```

#### Install the MCP

```json
{
  "mcpServers": {
    "web-search": {
      "command": "npx",
      "args": ["-y", "@dimitrk/mcp-search"],
      "env": {
        "ALLOW_SEARCH_DISCLOSURE": "true",
        "SEARCH_PROVIDER": "google",
        "SEARCH_ENGINE_API_KEY": "[ENTER SEARCH ENGINE API KEY]",
        "GOOGLE_SEARCH_ENGINE_ID": "[ENTER GOOGLE SEARCH ID]"
      }
    }
  }
}
```

### Installing MCP through Docker

[![Add MCP Server web-search to LM Studio](https://files.lmstudio.ai/deeplink/mcp-install-dark.svg)](https://lmstudio.ai/install-mcp?name=web-search&config=eyJjb21tYW5kIjoiZG9ja2VyIiwiYXJncyI6WyJydW4iLCItaSIsIi0tcm0iLCItZSIsIkFMTE9XX1NFQVJDSF9ESVNDTE9TVVJFIiwiLWUiLCJTRUFSQ0hfUFJPVklERVIiLCItZSIsIlNFQVJDSF9FTkdJTkVfQVBJX0tFWSIsIi1lIiwiR09PR0xFX1NFQVJDSF9FTkdJTkVfSUQiLCItdiIsIm1jcF9kYXRhOi9hcHAvZGF0YSIsImRpbWl0cmlzay9tY3Atc2VhcmNoOmxhdGVzdCJdLCJlbnYiOnsiU0VBUkNIX1BST1ZJREVSIjoiZ29vZ2xlIiwiU0VBUkNIX0VOR0lORV9BUElfS0VZIjoiW0VOVEVSIFNFQVJDSCBFTkdJTkUgQVBJIEtFWV0iLCJHT09HTEVfU0VBUkNIX0VOR0lORV9JRCI6IltFTlRFUiBHT09HTEUgU0VBUkNIIEVOR0lORSBJRF0iLCJBTExPV19TRUFSQ0hfRElTQ0xPU1VSRSI6InRydWUifX0=)

```json
{
  "mcpServers": {
    "web-search": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-e",
        "ALLOW_SEARCH_DISCLOSURE",
        "-e",
        "SEARCH_PROVIDER",
        "-e",
        "SEARCH_ENGINE_API_KEY",
        "-e",
        "GOOGLE_SEARCH_ENGINE_ID",
        "-v",
        "mcp_data:/app/data",
        "dimitrisk/mcp-search:latest"
      ],
      "env": {
        "ALLOW_SEARCH_DISCLOSURE": "true",
        "SEARCH_PROVIDER": "google",
        "SEARCH_ENGINE_API_KEY": "[ENTER SEARCH ENGINE API KEY]",
        "GOOGLE_SEARCH_ENGINE_ID": "[ENTER GOOGLE SEARCH ENGINE ID]"
      }
    }
  }
}
```

## 🔧 Configuration

### Limits and data flow

Supply settings from an operator-controlled launcher. Keep the executable, configuration, working directory used for loading configuration and environment outside agent control. The server snapshots validated settings at startup. Restart to change policy or approve updated endpoint addresses. The server does not load a workspace `.env` automatically. Only use scripts that explicitly preload dotenv with trusted files.

- `OUTBOUND_INSPECTION_MODE=observe` is the default. The server logs finding codes and counts per inspection, without matched values. Select `enforce` in the launch environment to block high-confidence private key, provider credential and authentication token formats. Detection uses structure alone. Ambiguous strings remain observation-only. Neither mode grants permission to disclose data.
- `ALLOW_SEARCH_DISCLOSURE=true` permits queries to the chosen provider unless deployment or input is confidential. The optional `SEARCH_PROVIDER_URL` is the full endpoint for that provider's request format. Service permissions apply only to the configured operation. The server checks DNS on each connection, rejects changes and refuses service redirects.
- `DEPLOYMENT_CLASSIFICATION`, `INPUT_CLASSIFICATION` and `DOCUMENT_CLASSIFICATION` default to `unknown`. Each may be `public`, `unknown` or `confidential`. Only classify a whole deployment as public when the operator can vouch for all of those inputs and documents. This grants no per-tenant isolation.
- All three classifications must be public before `ALLOW_RETENTION=true` permits snapshots or `ALLOW_EMBEDDING_DISCLOSURE=true` permits sending queries and document chunks. Both permissions default to false. Even a local Ollama server requires disclosure permission. Set its base URL explicitly, for example `http://127.0.0.1:11434`. Use a reachable hostname inside containers. No localhost rewriting occurs.
- The server withholds confidential documents from page reads, literal search, indexing and embedding. Unknown classification still permits stateless local matching. Store and snapshot reads check the current policy against the original decision.
- Inspect `experimental["mcp-search"]` at initialization and `_meta` on tool results for capability flags and reasons. Browser operations require Chromium to report active PID namespaces, seccomp and adequate sandboxing at startup and on use. A missing or unverifiable sandbox disables browser operations. Transient failures permit retry. Public HTTP extraction remains available.

The [example settings](.env.example) list maximum values. Each call allows four queries of 1,024 UTF-8 bytes each, eight pages, two concurrent requests, 32 MiB of processed text, 2,000 chunks and 32 embedding inputs including retries. Each response permits 2 MiB on the wire and 6 MiB after decompression, including errors. Each page gets 20 seconds and 40 browser requests within a 45-second call. Limit violations stop work.

Before dispatch, each query gets a fixed share of the remaining submissions, embedding inputs, pages, chunks and text bytes. Leftover units go to queries in UTF-16 code unit order, with duplicate occurrences ordered by input position. Unused shares stay with their owners. Only actual usage counts against the enclosing request. Returned chunk text and section paths draw from the same share as the query vector. If the output exceeds that share in a multi-query read, the entry keeps its retrieval method, outcome and warnings with empty results and a `limit_exceeded` note.

Each logical search query reserves one rate point on its provider instance before dispatch. A retry uses that same point and stays inside the query deadline. Every HTTP submission, including a retry, spends a separate query unit. Two searches that each succeed on their second attempt therefore use two rate points and four submissions. A partial rate window shortens only the slots in that window. When slots differ, the same query ordering assigns the earlier slots. Output stays in input order.

Once the provider response is accepted, a later crawl timeout keeps the provider fields, completed page matches and warnings. Unfinished crawls receive item errors.

Settings must be positive integers within these ceilings. The page timeout must fit the call timeout. Concurrency cannot exceed both the query and page limits. Wire capacity cannot exceed decoded capacity. Reserve the larger of the text budget and the query count times the decoded capacity. Add concurrency times the sum of wire and twice the decoded capacity. The total must fit `MAX_BUFFER_BYTES` (64 MiB by default). Completed search results, serialized vectors, extracted page representations and returned find fields share the text budget. Caller reductions undergo the same checks. This accounts for payload buffers only. Synchronous parsing is limited to fragments of at most 256 UTF-8 bytes with at most eight `<` characters, over 250 ms remaining and no verified browser. This bounds inline parser work while avoiding worker startup for tiny responses. Larger documents, short deadlines and browser rendering use disposable workers for parsing and Markdown conversion. Provide additional memory for Node, DOM workers, DuckDB and Chromium.

### Environment Variables Reference

A star indicates credentials required only for an enabled service.

| Variable                   | Required | Default         | Description                         |
| -------------------------- | -------- | --------------- | ----------------------------------- |
| `SEARCH_PROVIDER`          | ❌       | `google`        | Search provider adapter: `google`, `brave`, `duckduckgo`, or `tavily` |
| `SEARCH_ENGINE_API_KEY`    | ✅*      | -               | Search provider API key; required when `SEARCH_PROVIDER=google`, `SEARCH_PROVIDER=brave`, or `SEARCH_PROVIDER=tavily` |
| `GOOGLE_SEARCH_ENGINE_ID`  | ✅*      | -               | Google Custom Search Engine ID; required when `SEARCH_PROVIDER=google` |
| `EMBEDDING_SERVER_URL`     | ✅*      | -               | OpenAI-compatible embedding API base URL; do not include `/v1` because the server appends `/v1/embeddings` |
| `EMBEDDING_SERVER_API_KEY` | ✅*      | -               | API key for embedding service       |
| `EMBEDDING_MODEL_NAME`     | ✅*      | -               | Model name for embeddings           |
| `DATA_DIR`                 | ❌       | OS app data dir | Data storage directory              |
| `SIMILARITY_THRESHOLD`     | ❌       | 0.6             | Minimum similarity score (0-1)      |
| `EMBEDDING_TOKENS_SIZE`    | ❌       | 512             | Chunk size in tokens                |
| `EMBEDDING_BATCH_SIZE`     | ❌       | 8               | Embedding texts per API request (1-32) |
| `REQUEST_TIMEOUT_MS`       | ❌       | 20000           | HTTP request timeout                |
| `CONCURRENCY`              | ❌       | 2               | Max concurrent requests             |
| `ENABLE_SIMILARITY_SEARCH` | ❌       | `true`          | Enable semantic enrichment for search results |
| `VECTOR_DB_MODE`           | ❌       | `inline`        | `inline`, `thread` or `process`     |
| `VECTOR_DB_RESTART_ON_CRASH` | ❌     | `true`          | Allow the next request to restart a crashed thread or process worker |

`duckduckgo` uses DuckDuckGo's instant answer API and does not require a provider API key.
Provider hints are adapter-specific: `timeRange` is sent to Google, Brave, and Tavily; `topic=news` is sent to Brave; Tavily supports `topic`, `searchDepth` (`basic`, `advanced`, `fast`, `ultra-fast`), and `timeRange`.

## Data Persistence & Storage

### How Embeddings Are Stored

With permission for both retention and embeddings, MCP Search stores vectors locally in **DuckDB**. The database filename uses the normalized embedding model name.

Ranking requires finite, non-zero vectors of the index dimension. We divide by the largest absolute component before computing the unit direction, then round that direction to FLOAT for stored documents, transient documents and queries. Both writes and searches bind those components as typed FLOAT arrays. Cosine accumulation uses DOUBLE precision. Scores within one JavaScript `Number.EPSILON` of either endpoint round to that endpoint. Fresh, revalidated (304) and transient reads apply the configured threshold directly.

DOUBLE accumulation cannot recover components FLOAT already discarded. On the first configured index write for a model, the server replaces an unversioned vector table and its document validators in the same transaction, marks the new format `unit-v2`, and invalidates old admissions after commit. An unconfigured replacement can retain document text but cannot authorize vector ranking. Pages are fetched and embedded again on demand under the existing disclosure and retention settings.

**Database File**: `{DATA_DIR}/db/mcp-{sanitized-model-name}.duckdb`

**What's Stored**:
- Document metadata (URL, title, last crawled timestamp, ETag)
- Text chunks with section paths and token counts
- Vector embeddings (dimension varies by model)
- Embedding configuration (model name, dimension)

### Storage Locations by Deployment Method

#### NPX Deployment

When using `npx @dimitrk/mcp-search`, the database is stored in your OS-specific application data directory:

| Operating System | Default Location |
|-----------------|------------------|
| **macOS** | `~/Library/Application Support/mcp-search/db/mcp-{model}.duckdb` |
| **Linux** | `~/.local/share/mcp-search/db/mcp-{model}.duckdb` |
| **Windows** | `%LOCALAPPDATA%\mcp-search\db\mcp-{model}.duckdb` |

**Custom Location**: Override with `DATA_DIR` environment variable:
```json
{
  "mcpServers": {
    "web-search": {
      "env": {
        "DATA_DIR": "/path/to/custom/location"
      }
    }
  }
}
```

**Persistence**: ✅ Data persists across runs and system restarts

#### Docker Deployment

**Container Path**: `/app/data/db/mcp-{model}.duckdb` (set via `ENV DATA_DIR=/app/data` in Dockerfile)

**⚠️ Important**: Without a volume mount, data is **lost when the container stops** (due to `--rm` flag).

**Recommended**: Use a **named volume** for persistence:

```json
{
  "args": [
    "run", "-i", "--rm",
    "-v", "mcp_data:/app/data",  // ← Named volume for persistence
    "mcp-search:latest"
  ]
}
```

**Volume Management**:
```bash
# List volumes
docker volume ls

# Inspect volume location
docker volume inspect mcp_data

# Backup volume
docker run --rm -v mcp_data:/data -v $(pwd):/backup \
  alpine tar czf /backup/mcp-backup.tar.gz -C /data .

# Restore volume
docker run --rm -v mcp_data:/data -v $(pwd):/backup \
  alpine tar xzf /backup/mcp-backup.tar.gz -C /data

# Delete volume (careful!)
docker volume rm mcp_data
```

**Alternative**: Use a **bind mount** for direct access:
```bash
docker run -i --rm \
  -v ./data:/app/data \  # Bind mount to local ./data directory
  mcp-search:latest
```
- ✅ Direct access to database file on host
- ✅ Easy backup (just copy `./data` directory)
- ⚠️ **Permissions**: Container runs as UID 1001, ensure directory is writable

### Database Size & Performance

**Typical Sizes** (varies by usage):
- Empty database: ~100 KB
- 10 pages cached: ~5-10 MB (depends on model dimension)
- 100 pages cached: ~50-100 MB
- 1000 pages cached: ~500 MB - 1 GB

**Performance Characteristics**:
- **Cached queries**: P50 < 300ms (reads from disk)
- **First-time extraction**: 2-5s (depends on page size and network)
- **Embedding generation**: Depends on external service (OpenAI: ~500ms for batch of 8)

### Maintenance & Cleanup

```bash
# Check database health and size
mcp-search health --verbose

# Inspect what's stored
mcp-search inspect --stats

# Clean old cached data (default: >30 days)
mcp-search cleanup --days 30

# Clean and optimize database
mcp-search cleanup --days 7 --vacuum

# Preview what would be deleted (dry run)
mcp-search cleanup --dry-run
```

### Configuration Changes & Migration

Each document and chunk records the classification, deployment scope, content identity, policy version, scanner version, quarantine state and retention and embedding decisions. The scanner version is `none` until scanning is available. The first store read of a legacy record atomically marks the document and its chunks `unknown` and restricted. Only fresh acquisition under a trusted policy can establish new provenance. Restart and eviction clear live admissions. Previous chunks require a fresh eligible replacement before revalidation or ranking.

The internal `quarantineDocument(url)` operation records a persistent denial for the normalized URL under `DATA_DIR/.quarantine/` before purging the active database and evicting its literal search snapshot. The denial applies across models, content changes, process restarts and forced refreshes. Ordinary cache cleanup and `deleteDocument(url)` leave that denial in place. Preserve the hidden state directories and files with the database when moving or restoring a deployment.

| Setting changed | Effect on stored data |
| --- | --- |
| `EMBEDDING_TOKENS_SIZE` | New indexing uses the new chunk size. Changing the setting leaves existing rows on disk. |
| `SIMILARITY_THRESHOLD` | Changes which matches are returned. Leaves stored data unchanged. |
| `EMBEDDING_MODEL_NAME` | A distinct sanitized model name selects a separate database file. The previous file stays on disk. A model mismatch inside a file rejects the index update. |
| Vector dimension for the same model | The next index update recreates the chunks table and deletes the document metadata and validators for that model in the same transaction. Pages need to be fetched and embedded again. |

Logs contain bounded reason codes and opaque correlation IDs. Do not rely on a verbose migration message to detect a dimension change.

### Data Isolation & Multi-Tenancy

Use a distinct, private `DATA_DIR` and a stable operator-supplied `DEPLOYMENT_SCOPE` for each deployment. Scope names accept 1–128 ASCII letters, digits, dots, underscores or hyphens and default to `default`. The first store or snapshot initialization claims the directory with an exclusive `.deployment-scope` marker. A different scope cannot reuse that directory, even with a different model or database worker mode. Protect the whole directory with filesystem permissions. All clients of one deployment share the scope. There is no per-user isolation.

Database filenames use lowercase model names with runs of non-alphanumeric characters replaced by a hyphen and leading or trailing hyphens removed. Different names can collide. For example, `Acme/V1` and `acme-v1` both select `mcp-acme-v1.duckdb`. A stored model mismatch rejects indexing. Use separate `DATA_DIR` values for colliding names or for isolation.

**Example Database Files**:
```
~/.local/share/mcp-search/db/
├── mcp-text-embedding-3-small.duckdb    # OpenAI model
├── mcp-text-embedding-3-large.duckdb    # OpenAI larger model
└── mcp-embed-english-v3-0.duckdb        # Cohere model
```

Models with distinct normalized names can share a `DATA_DIR` and use separate files.

**Example - Single Instance, Multiple Models**:
```bash
# Start with OpenAI model
EMBEDDING_MODEL_NAME=text-embedding-3-small npx @dimitrk/mcp-search

# Later switch to Cohere (both DBs coexist)
EMBEDDING_MODEL_NAME=embed-english-v3.0 npx @dimitrk/mcp-search
```

**Legacy Multi-Instance Pattern** (still supported):
If you prefer complete isolation, run separate instances with different `DATA_DIR` values:

```json
{
  "mcpServers": {
    "web-search-openai": {
      "command": "npx",
      "args": ["-y", "@dimitrk/mcp-search"],
      "env": {
        "DATA_DIR": "~/.mcp-search-openai",
        "EMBEDDING_MODEL_NAME": "text-embedding-3-small"
      }
    },
    "web-search-cohere": {
      "command": "npx",
      "args": ["-y", "@dimitrk/mcp-search"],
      "env": {
        "DATA_DIR": "~/.mcp-search-cohere",
        "EMBEDDING_MODEL_NAME": "embed-english-v3.0"
      }
    }
  }
}
```

## Using It As A Library

### Command Line Interface

```bash
# Start MCP server
mcp-search server

# Health check
mcp-search health --verbose

# Database inspection
mcp-search inspect --stats
mcp-search inspect --url "https://example.com"

# Cleanup old data
mcp-search cleanup --days 30 --vacuum
```

### MCP Client Integration

Connect to the MCP server from any MCP-compatible client:

```bash
# Using MCP Inspector for debugging
npx @modelcontextprotocol/inspector mcp-search

# Programmatic usage (Node.js)
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const client = new Client({
  name: 'mcp-search-client',
  version: '1.0.0'
});
```

### Tool Usage Examples

#### Web Search

```typescript
// Single query
const result = await client.callTool({
  name: 'web.search',
  arguments: {
    query: 'latest AI developments',
    resultsPerQuery: 5,
  },
});

// Multiple queries in parallel
const results = await client.callTool({
  name: 'web.search',
  arguments: {
    query: ['machine learning', 'neural networks', 'transformers'],
    resultsPerQuery: 3,
  },
});
```

#### Semantic Page Reading

```typescript
// Extract and search page content
const pageResults = await client.callTool({
  name: 'web.readFromPage',
  arguments: {
    url: 'https://example.com/article',
    query: ['main findings', 'methodology', 'conclusions'],
    maxResults: 8,
    forceRefresh: false,
  },
});

// Returns semantically relevant text chunks with similarity scores
const body = JSON.parse(pageResults.content[0].text);
console.log(body.delivery, body.payload?.queries[0].results[0]);
// {
//   id: 'chunk-abc123',
//   text: 'Relevant content excerpt...',
//   score: 0.87,
//   sectionPath: ['Introduction', 'Key Findings']
// }
```

### Performance Tuning

```bash
# High-performance setup
CONCURRENCY=2
EMBEDDING_TOKENS_SIZE=1024
SIMILARITY_THRESHOLD=0.7
REQUEST_TIMEOUT_MS=20000
VECTOR_DB_MODE=thread

# Memory-optimized setup
CONCURRENCY=1
EMBEDDING_TOKENS_SIZE=256
VECTOR_DB_MODE=inline

# Accuracy-focused setup
SIMILARITY_THRESHOLD=0.7
EMBEDDING_TOKENS_SIZE=512
```

## 🛠️ Development

### Prerequisites

- Node.js 22+ (CI tests Node 22 and 24)
- npm 9+
- Docker (optional, for containerized development)
- Git

### Setup

```bash
# Clone repository
git clone https://github.com/dimitrk/mcp-search.git
cd mcp-search

# Install dependencies
npm install

# Set up environment
cp .env.example .env
# Edit .env with your API keys

# Build project
npm run build

# Run health check
npm run health
```

### Environment Setup

For development, export trusted settings in the launch environment.

```bash
# Optional search
ALLOW_SEARCH_DISCLOSURE=true
SEARCH_PROVIDER=google
SEARCH_ENGINE_API_KEY=your_search_engine_api_key_here
GOOGLE_SEARCH_ENGINE_ID=your_search_engine_id_here
# Only for deployments permitted to send embeddings
EMBEDDING_SERVER_URL=https://api.openai.com
EMBEDDING_SERVER_API_KEY=your_openai_api_key_here
EMBEDDING_MODEL_NAME=text-embedding-3-small  # Embedding model of your choice

# Optional (with defaults)
DATA_DIR=~/.mcp-search                   # Data storage location
SIMILARITY_THRESHOLD=0.6                 # Similarity cutoff (0-1)
EMBEDDING_TOKENS_SIZE=512               # Chunk size in tokens
REQUEST_TIMEOUT_MS=20000                # HTTP timeout
CONCURRENCY=2                           # Concurrent requests
```

Search provider examples:

```bash
# Google Custom Search (default)
SEARCH_PROVIDER=google
SEARCH_ENGINE_API_KEY=your_google_api_key_here
GOOGLE_SEARCH_ENGINE_ID=your_search_engine_id_here

# Brave Search
SEARCH_PROVIDER=brave
SEARCH_ENGINE_API_KEY=your_brave_search_api_key_here

# Tavily Search
SEARCH_PROVIDER=tavily
SEARCH_ENGINE_API_KEY=your_tavily_api_key_here

# DuckDuckGo instant answers
SEARCH_PROVIDER=duckduckgo
```

### Development Scripts

```bash
# Development
npm run dev                    # Start in development mode
npm run build:watch          # Watch mode build

# Testing
npm test                      # Run all tests
npm run test:unit            # Unit tests only
npm run test:integration     # Integration tests only
npm run test:coverage        # Coverage report
npm run test:performance     # Performance benchmarks

# Quality
npm run lint                 # ESLint check
npm run lint:fix             # Auto-fix linting issues
npm run format               # Prettier formatting
npm run typecheck            # TypeScript validation

# Database
npm run db:inspect           # Inspect database contents
npm run cleanup              # Clean old data

# Production
npm start                    # Production server
npm run health:verbose       # Detailed health check
```

### Testing

```bash
# Run specific test suites
npm run test:unit -- --testNamePattern="chunker"
npm run test:integration -- --testNamePattern="readFromPage"

# Debug tests
npm run test:debug

# Performance benchmarks
npm run test:performance -- --verbose
```

## 📊 Architecture

### System Overview

```
┌─────────────────┐    ┌──────────────────┐    ┌─────────────────┐
│   MCP Client    │────│   MCP Server     │────│ Search Provider │
│   (AI Agent)    │    │                  │    │      API        │
└─────────────────┘    └──────────────────┘    └─────────────────┘
                                │
                                │
                    ┌──────────────────┐    ┌─────────────────┐
                    │  Content         │────│  Embedding      │
                    │  Extraction      │    │     API         │
                    └──────────────────┘    └─────────────────┘
                                │
                                │
                    ┌──────────────────┐    ┌─────────────────┐
                    │    DuckDB        │    │   Vector        │
                    │   Database       │────│   Search        │
                    └──────────────────┘    └─────────────────┘
```

### Data Flow

1. **Search Request**: Client sends MCP tool call
2. **Content Fetching**: HTTP client retrieves web content
3. **Content Extraction**: Multi-stage extraction (Readability → Cheerio → SPA)
4. **Semantic Chunking**: Intelligent content segmentation
5. **Embedding Generation**: Vector representations via API
6. **Vector Storage**: DuckDB when retention is permitted
7. **Similarity Search**: Semantic matching for queries
8. **Response**: Ranked, relevant content chunks

### Key Components

- **MCP Server**: Protocol-compliant tool server
- **Search Provider Adapters**: Google, Brave, DuckDuckGo, and Tavily providers normalize API-specific payloads into a shared `items` shape; Google maps `timeRange` to `dateRestrict`, Brave maps `timeRange` to `freshness` and can filter `topic=news`, and Tavily maps top-level `results`
- **HTTP Fetcher**: Robust content retrieval with retries
- **Content Extractors**: Multi-strategy HTML processing
- **Semantic Chunker**: Token-aware content segmentation
- **Vector Store**: DuckDB
- **Embedding Service**: OpenAI-compatible API integration

## 🐳 Docker Deployment

### Basic Deployment

```bash
# Pull image
docker pull dimitrisk/mcp-search:latest

# Run container
docker run -d \
  --name mcp-search \
  --env-file .env \
  -v mcp_data:/app/data \
  -p 3000:3000 \
  dimitrisk/mcp-search:latest
```

### Docker Compose (Recommended)

```yaml
# docker-compose.yml
version: '3.8'

services:
  mcp-search:
    image: dimitrisk/mcp-search:latest
    container_name: mcp-search
    restart: unless-stopped
    env_file: .env
    volumes:
      - mcp_data:/app/data
    healthcheck:
      test: ['CMD', 'node', 'dist/cli.js', 'health']
      interval: 30s
      timeout: 10s
      retries: 3

volumes:
  mcp_data:
```

### Production Deployment

```bash
# Use production compose file
docker-compose -f docker-compose.yml -f docker-compose.prod.yml up -d

# Monitor logs
docker-compose logs -f mcp-search

# Health check
docker-compose exec mcp-search node dist/cli.js health --verbose
```

## 🔍 Troubleshooting

### Common Issues

#### Environment Variables Missing

```bash
# Check current environment
mcp-search health --verbose

# Validate specific variables
echo $SEARCH_ENGINE_API_KEY | wc -c  # Should be >30 characters for Google, Brave, or Tavily
```

#### Database Issues

```bash
# Check database status
mcp-search inspect --stats

# Reset database
mcp-search cleanup --days 0 --vacuum

# Manual database reset
rm ~/.mcp-search/db/mcp-*.duckdb
```

#### Performance Issues

```bash
# Check system resources
mcp-search health --verbose

# Reduce concurrency
export CONCURRENCY=1

# Increase timeouts
export REQUEST_TIMEOUT_MS=20000
```

#### Network/API Issues

```bash
# Test configured search provider
# Google Custom Search
curl "https://www.googleapis.com/customsearch/v1?key=$SEARCH_ENGINE_API_KEY&cx=$GOOGLE_SEARCH_ENGINE_ID&q=test"

# Brave Search
curl -H "X-Subscription-Token: $SEARCH_ENGINE_API_KEY" \
  "https://api.search.brave.com/res/v1/web/search?q=test"

# Tavily Search
curl -X POST "https://api.tavily.com/search" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $SEARCH_ENGINE_API_KEY" \
  -d '{"query":"test","topic":"general","search_depth":"basic"}'

# DuckDuckGo instant answers
curl "https://api.duckduckgo.com/?q=test&format=json&no_html=1&skip_disambig=1"

# Test embedding API
curl -X POST "$EMBEDDING_SERVER_URL/v1/embeddings" \
  -H "Authorization: Bearer $EMBEDDING_SERVER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "'$EMBEDDING_MODEL_NAME'", "input": "test"}'
```

### Debug Mode

```bash
# Enable verbose logging
DEBUG=mcp-search:* mcp-search server

# Use development configuration
NODE_ENV=development mcp-search server

# Run with MCP inspector
npx @modelcontextprotocol/inspector mcp-search
```

### Getting Help

- 📚 [Documentation](https://github.com/dimitrk/mcp-search/wiki)
- 🐛 [Issue Tracker](https://github.com/dimitrk/mcp-search/issues)
- 💬 [Discussions](https://github.com/dimitrk/mcp-search/discussions)
- 🔗 [MCP Specification](https://github.com/modelcontextprotocol/specification)

## 🔧 API Reference

### 0.6.0 result contract

Parse `content[0].text` as JSON or use `structuredContent`. They contain the same object on success, partial return and tool failure. The fixed `notice` is inside the JSON. It warns text-only readers about untrusted data and incomplete inspection, withholding or truncation. Text alone cannot authenticate a notice to a model. Hosts should read the named fields and treat all web content as data.

- `security` names `schemaVersion` 1, the active `policyVersion`, `origin` of `untrusted_web` and the most restrictive classification across all admitted sources, including withheld ones. The compact form lists source IDs in `security.sources`. Every listed ID inherits the exact same classification, decision, coverage and zero `findingsOmitted`. The expanded form lists records with their own `sourceId`, classification, decision, coverage, omission count and any findings or error. Mixed sources, findings and withheld sources require independent records.
- Join each item, chunk, literal match and screenshot description to its record by `sourceId`. IDs are local to the result. Coverage records inspection separately for `text`, `metadata` and `image`. This release reports `not_scanned` for uninspected channels. A complete delivery makes no inspection guarantee. The decisions are `allow`, `restrict`, `deny` and `defer`. Deferred content requires trusted resolution.
- `payload` contains only the tool fields described below, or null on a failure without data. `delivery.outcome` is `complete`, `partial_return`, `truncated` or `withheld`. Check all entries of `delivery.conditions` when present. Conditions can coexist.
- Read `retrieval` at the top level for page reads and on each enriched search item. `method` distinguishes semantic, lexical and hybrid retrieval, literal matching and document order. `semanticCoverage` and `lexicalCoverage` are independent. The categorical `semanticCoverage` is `complete`, `partial`, `failed` or `not_run`. The count `embeddedChunks` is measured against `totalChunks`.

| Condition | What the caller learned |
| --- | --- |
| `more_available` | A usable cursor continues this result. |
| `withheld` | Policy withheld a source. |
| `source_unavailable` | Acquisition failed. Check the error for that source. |
| `semantic_coverage_partial` | Only `embeddedChunks` of `totalChunks` were embedded. |
| `no_relevant_content` | No match in the eligible text searched by the indicated method. Check individual queries for misses. |

A read without a query returns a page in document order. Large chunks may continue under the same ID. Ranked reads preserve their query, ranking and result limits. Send **only** the returned cursor to the same tool in the same server session. Each use, including a replay, consumes budget again. A cursor is an opaque authenticator for encrypted, process-local state. The server checks current eligibility on every use. The five-minute lifetime runs from the first page. Content replacement, purge, quarantine, configuration changes or a restart can invalidate it earlier. The store permits 256 handles and 16 MiB of encrypted snapshots per scope, 1,024 handles and 32 MiB globally. Pages in one chain share a snapshot.

Cursors require public classifications and explicit retention permission. If the server cannot keep an eligible continuation, look for `delivery.outcome` of `truncated` and `delivery.reason` of `continuation_unavailable`. Search, literal windows and screenshots are bounded without continuations. Acquisition limits produce errors before pagination.

The logical envelope including the notice has a 4 KiB ceiling. `delivery.envelopeTokens` estimates its cost at one token per four UTF-8 bytes, rounded up. Both copies, JSON escaping, capability metadata and image descriptions count toward the earlier of 24 KiB and 2,000 estimated tokens. JPEG data counts toward the 9 MB serialized ceiling. `MAX_EVIDENCE_TOKENS` defaults to 2,400 and accepts 1 through 2,400. Remaining response space can reduce it further. Each source shares 800 estimated tokens across queries, including duplicates. Allocation prefers up to 100 tokens per successful query before ranking the remainder. Provider links, display labels, titles and snippets all consume evidence space.

#### Inbound observations

The server inspects an analysis copy of each source before choosing evidence for delivery. The scanner never changes the source decision. Coverage and omission counts consume response space, so fewer sources or a shorter passage may fit. The original characters of each delivered passage are preserved.

Coverage describes inspection of the extracted source, independently of delivery. `complete` means the whole modality was inspected. `partial` means only a prefix or some fields were inspected. `failed` means inspection was attempted without success. `not_scanned` means no inspection ran for that modality. A truncated page can have complete inspection coverage. The scanner leaves pixels and caller queries unexamined.

| Source | Text input | Metadata input |
| --- | --- | --- |
| Read or literal search | Full extracted text, including text outside selected hits and windows | Title, URL and headings |
| Revalidated index | All retained chunks before ranking | Title, URL and chunk heading paths |
| Search | Provider snippets and available page extractions, or reference chunks when only those are available | Titles, links, display links, formatted URLs and available page metadata or reference headings |
| Screenshot | None | Final and requested URLs |

Findings in `security.sources[].findings` use `instruction_like_text` or `unicode_direction_control`. The zero-based `offset` and `length` count UTF-16 units in the original `extracted_text` or `metadata` representation. Each representation joins its nonempty fields in source order with one LF. Offsets can lie beyond the delivered text. The server counts findings without a matching wire code and coordinates dropped for space in `findingsOmitted`. Empty findings never establish safety.

The optional scanner considers up to 65,536 UTF-16 units per source and modality, subject to a time budget. Any finding, including a pre-existing omission, records a positive would-withhold decision. A complete clean text and metadata scan records a negative. Otherwise the decision is unknown.

The server retains the latest 1,024 distinct observations in memory. Replay matches the policy version, ordered source records and extracted fields, inspection coverage, ordered findings and omission counts. Object property order and elapsed time do not affect identity. A skipped inspection cannot replace a completed inspection of the same content.

Direct admission can remove one source and shorten another. The original plan, the retained source records with their original fields, and those same records with the delivered fields all point to one observation. They refresh and expire together. If two originals produce the same visible prefix, replay of that prefix alone returns no match. Each original still identifies its own observation.

A supplied inspection must match the source and its original extraction. The selectors also bind a clipped result to that inspection so that findings outside the delivered text retain their original coordinates. Restart clears these records. Only aggregate counts, rates and timing measurements enter logs. See the [I3 fixture report](test/integration/security-i3.md), [round-five replay checks](test/integration/security-i3-r5.md) and [direct admission checks](test/integration/security-i3-r7.md).

#### Evidence field limits

The [field caps](src/mcp/results/fields.ts) use the §9 source ceiling of 800 tokens × 4 UTF-8 bytes per token. Titles and short labels get a quarter of that maximum. Snippets and provider URLs get half. A reference or an entire section path can use up to the source maximum. These limits apply independently before the aggregate budgets.

| Returned field | Maximum UTF-8 bytes |
| --- | ---: |
| Title or `displayLink` | 800 |
| Search `link`, `formattedUrl` or snippet | 1,600 |
| Reference text per result page | 3,200 |
| Section path, all headings combined | 3,200 |

Cuts preserve whole Unicode scalars. A tight budget can yield a shorter title, snippet or reference. A truncated search URL can be a prefix. Fetching and source identification use the original URL. Display labels are optional and follow evidence selection. Budget omissions report `truncated`. Policy denials use `withheld`.

A complete response pays only its actual delivery cost. Paged reads check whether the remaining text fits after dropping optional metadata. Only a page with more text to deliver needs space for a 43-byte cursor, the unpadded base64url encoding of a 32-byte handle, plus its delivery fields.

Operators can lower the aggregate limits independently of acquisition budgets. Each setting takes a whole number and defaults to its maximum.

| Setting | Range | Applies to |
| --- | ---: | --- |
| `MAX_RESPONSE_BYTES` | 3,072–24,576 | Serialized text including both representations |
| `MAX_RESPONSE_TOKENS` | 768–2,000 | Estimated tokens for that same text |
| `MAX_ENVELOPE_BYTES` | 1,024–4,096 | Single logical envelope including the notice |
| `MAX_SOURCE_TOKENS` | 1–800 | Aggregate evidence per normalized source |
| `MAX_EVIDENCE_TOKENS` | 1–2,400 | Evidence across all sources |

Startup rejects an envelope allowance larger than the response byte allowance. The minima leave space for mandatory error records and framing. The first limit reached governs delivery, so the full envelope or evidence allowance may be unusable. Caller reductions cannot raise operator limits. Reloading configuration invalidates existing continuations.

### Recovery

Recovery is advisory. Only use independently permitted capabilities. Never change destinations to bypass a restriction.

| Recovery | Conditions |
| --- | --- |
| `continue` | `more_available` with a cursor in delivery |
| `narrow_request` | Oversized requests, invalid arguments or URLs, unsupported schemes, expired or superseded `cursor_stale` |
| `retry_later` | Rate limit, network error, timeout or other HTTP failure |
| `use_alternative` | Browser or embedding unavailable. Local retrieval may already have supplied evidence. |
| `requires_operator` | `classification_deferred` |
| `none` | `invalid_cursor`, policy or security revocation (`cursor_revoked`), prohibited destination or disclosure, credential detection, failed inspection, authentication or access failure, missing source, extraction failure, aggregate or internal error |

### Tool Schemas

#### `web.search`

```typescript
interface SearchInput {
  query: string | string[]; // Search queries
  resultsPerQuery?: number; // 1-50, default 5; adapters cap to provider API limits
  minimal?: boolean; // Omit display fields and nested error messages, default false
  includeMetadata?: boolean; // Deprecated, ignored
  enableSimilaritySearch?: boolean; // Enrich top results with page chunks, default true
  topic?: 'general' | 'news' | 'finance'; // Provider hint; Tavily supports all values, Brave supports news filtering
  searchDepth?: 'basic' | 'advanced' | 'fast' | 'ultra-fast'; // Tavily-only provider hint
  timeRange?: 'day' | 'week' | 'month' | 'year'; // Supported by Google, Brave, and Tavily
}

interface SearchOutput {
  queries: Array<{
    query: string;
    result?: unknown; // Provider name and allowlisted items with sourceId, title, link, snippet, optional score and references
    error?: ToolError; // Present when this provider query failed
  }>;
}
```

#### `web.screenshot`

Captures a live HTTP(S) page in a fresh Chromium context. The default `viewport` mode includes visible page controls; `content` captures the first matching content area; `fullPage` captures from the top of the document to at most 4,000 CSS pixels. This tool does not write documents, chunks, embeddings, or cache entries.

```typescript
const shot = await client.callTool({
  name: 'web.screenshot',
  arguments: { url: 'https://example.com/#/route', capture: 'viewport' },
});
// shot.content[0] is text JSON metadata; shot.content[1] is a JPEG image block.
```

| Input | Default | Range |
| --- | --- | --- |
| `url` | required | HTTP(S); fragments preserved |
| `capture` | `viewport` | `viewport`, `content`, `fullPage` |
| `width` | 1280 | 320–1920 CSS px |
| `height` | 800 | 240–1200 CSS px; viewport mode only |
| `quality` | 80 | 40–90 JPEG quality |
| `dismissOverlays` | true | Reject or close recognised consent overlays only |

The screenshot payload contains a sourceId, `url` (the final URL), optional `requestedUrl` after a redirect, `capture`, encoded `width` and `height`, `bytes`, `truncated`, optional `downscaled`, and `warnings`. The second block is `{type: 'image', mimeType: 'image/jpeg', data: '<base64>'}`. Screenshot failures use the standard error envelope and have no image.

The screenshot is limited to 1.15 million pixels, a 1,568 px longest edge, and 1,500,000 base64 characters. `truncated` means page content exceeded the 4,000 CSS px capture limit; `downscaled` means image dimensions were reduced. A near-uniform frame is retried once and may return `possibly_blank`. The tool blocks private, local, and cloud metadata addresses on navigation and subresource requests. The HTTP guard checks DNS answers at connection time. Browser operations require full Chromium with a verified sandbox. The server checks its runtime sandbox report before using remote content and removes screenshots from discovery if verification permanently fails.

#### `web.readFromPage`

Plain HTTP(S) page fetches previously checked only the URL scheme. They now check the initial URL, each redirect target, and the IP addresses returned by DNS. Fetching an internal host fails with `blocked_address`. This includes loopback, private IPv4 ranges, link-local addresses, carrier-grade NAT (CGNAT), IPv6 unique local addresses (ULA), and cloud metadata endpoints. The same restriction applies when `web.search` fetches result pages.

```typescript
interface ReadFromPageInput {
  url: string; // Target URL
  query?: string | string[]; // Semantic search. Omit both query and find to read one page of chunks.
  find?: {
    pattern: string; // Nonblank literal, up to 1024 UTF-16 code units
    caseSensitive?: boolean; // Default false
    wholeWord?: boolean; // Default false
    contextChars?: number; // 0–400 per side, default 120
    maxResults?: number; // 1–100, default 20
  };
  forceRefresh?: boolean; // Skip cache, default false
  maxResults?: number; // 1-50, default 8. Ignored when query is omitted
  includeMetadata?: boolean; // Deprecated, ignored
}

interface ReadFromPageOutput {
  url: string;
  title: string | null;
  sourceId: string;
  lastCrawled: string;
  queries: Array<{
    query: string;
    results: Array<{
      sourceId: string;
      id: string; // Stable chunk ID
      text: string; // Content text
      score?: number; // Selected cosine, merged maximum, or 0.5 for lexical results
      scoreKind?: 'merged_max'; // Only on merges. The score is the highest source cosine.
      sourceScores?: Array<{ id: string; score: number }>; // Selected sources in rank order
      sectionPath?: string[]; // Document structure
    }>;
  }>;
  warnings?: Array<'embedding_unavailable' | 'raw_fallback'>;
  note?: string; // Degradation notices
}
```

A bounded prefix of the document receives vectors when the embedding budget is too small. Lexical matching always considers the full eligible text in document order. For example, a two-query read with 32 embedding inputs and 186 chunks can embed 30 chunks and report `semanticCoverage: "partial"`, `embeddedChunks: 30` and `totalChunks: 186` in the top-level `retrieval` object. Each query keeps its own method. A partial semantic miss carries `semantic_coverage_partial` and cannot establish `no_relevant_content`.

For literal search, send `{ "url": "https://example.com", "find": { "pattern": "C++" } }`. Supplying `query` alongside `find` is a validation error. Find returns `url`, `title`, `sourceId`, and the following fields in place of `queries` and `lastCrawled`.

```typescript
interface FindResults {
  matches: Array<{
    sourceId: string;
    text: string;
    offset: number; // Zero-based UTF-16 code units in the extracted plain text
    context: string; // Includes the match
    sectionPath: string[]; // Section where the match starts
  }>;
  totalMatches: number; // Overlaps merged, before applying find.maxResults
  truncated: boolean;
  note?: string;
}
```

Matches follow document order. A miss returns an empty list and a note. The extraction snapshot is process-local. Only public deployments with public inputs, public documents and explicit retention permission can reuse a snapshot. Each read charges the text, headings and metadata again. Without an eligible snapshot, `find` fetches the page even if DuckDB contains an older copy. Use `forceRefresh` for a new copy. See the [page reading specification](specification.md#webreadfrompage-behavior) for cache and matching rules.

### Tool failures and warnings

A tool-level failure returns `isError: true`. `content[0].text` matches `structuredContent`. A rate-limit error inside the envelope looks like this.

```json
{ "error": { "code": "rate_limited", "recovery": "retry_later", "message": "The server rate limited the request.", "status": 429, "retryAfterMs": 30000 } }
```

`code` and the server-authored `message` are required. `status` appears only when there is an HTTP status. `retryAfterMs` appears only when the server supplies a positive `Retry-After` delay; HTTP dates and delta-seconds are supported, and delays are capped at 24 hours. Unknown fields are omitted. The error carries no `url` or `hint`.

In enforcement mode, a credential in the initial arguments stops the operation before any external request. A literal `find` pattern may still search an eligible local snapshot. Browser requests use inspected GETs with selected headers. The guard refuses POST and WebSocket traffic in both modes.

If only embedding is denied, permitted local results remain available. Look for `credential_detected` with `recovery` set to `none` in the page’s `retrieval.error` or the enriched item’s `error`. Lexical fallback keeps its `embedding_unavailable` warning. A denial alone cannot establish partial coverage. Reads in document order report `not_run` for both coverage fields.

| Code | Meaning |
| --- | --- |
| `limit_exceeded` | A resource ceiling stopped the operation |
| `disclosure_denied` | Policy forbids the requested disclosure or retention |
| `endpoint_denied` | A service pin or operation check failed |
| `capability_unavailable` | The deployment cannot perform this operation |
| `invalid_url` | URL cannot be parsed or is not HTTP(S) |
| `unsupported_scheme` | Unsupported URL scheme such as `file:`, `data:`, `javascript:`, or `ftp:` |
| `credential_detected` | A high-confidence credential blocked transmission. The fixed recovery value is `"none"`. |
| `blocked_address` | A page fetch, redirect, screenshot, or screenshot subresource targets a private, local, or cloud metadata address |
| `invalid_input` | Non-schema input validation failure |
| `auth_required` | HTTP 401 or a 403 page with a login or paywall marker |
| `forbidden` | HTTP 403 without a login marker |
| `not_found` | HTTP 404 or 410 |
| `rate_limited` | HTTP 429 or provider rate limit |
| `http_error` | Other HTTP failure, including a malformed `Location` or a fourth redirect. The error retains the response status. |
| `timeout` | Request, navigation, or extraction deadline |
| `network_error` | Network or TLS failure |
| `extraction_failed` | No extractor produced usable text |
| `browser_failed` | Browser launch, crash, or navigation failure |
| `all_queries_failed` | Every provider query failed |
| `internal_error` | Storage, embedding wiring, or unexpected failure |

`web.search` retains eligible failed crawls as provider items with an `error` field. Failed provider queries remain as ordered `{ query, error }` entries. If every query fails, the whole call has `all_queries_failed` and includes those query entries. With `minimal: true`, per-item and per-query errors omit `message` while retaining `code`, `recovery`, `status` and `retryAfterMs` when present. Service outages and raw extraction can produce `embedding_unavailable` and `raw_fallback` warnings. Unknown tools and schema-invalid arguments remain protocol errors.

Both search modes discard raw provider objects. Page metadata stays internal even if a legacy client supplies `includeMetadata`. A restart or deployment change requires fresh acquisition before the server can reuse a stored record.

## 🏗️ Contributing

### Development Workflow

1. **Fork & Clone**: Fork the repository and clone locally
2. **Branch**: Create feature branch (`git checkout -b feature/amazing-feature`)
3. **Develop**: Write code following our standards
4. **Test**: Ensure all tests pass (`npm test`)
5. **Commit**: Use conventional commits (`git commit -m 'feat: add amazing feature'`)
6. **Push**: Push to your fork (`git push origin feature/amazing-feature`)
7. **PR**: Open a Pull Request with detailed description

### Code Standards

- **TypeScript**: Strict mode, explicit types
- **ESLint**: ESLint recommended, TypeScript recommended, Prettier integration, and local custom rules
- **Prettier**: Consistent formatting
- **Jest**: Coverage thresholds enforced in `jest.config.js`
- **Conventional Commits**: For changelog generation

### Release Process

```bash
# Version bump (patch/minor/major)
npm version patch

# Push tags
git push origin --tags

# GitHub Actions will:
# 1. Run full test suite
# 2. Security scan
# 3. Build Docker images
# 4. Publish to NPM
# 5. Create GitHub release
```

## 📋 Roadmap

- [ ] **v1.1**: PDF and document parsing support
- [ ] **v1.2**: Local embedding models (node-llama-cpp)
- [ ] **v1.3**: Advanced chunking strategies (code, tables)
- [ ] **v1.4**: Vector database alternatives (Qdrant, Weaviate)
- [ ] **v1.5**: Robots.txt compliance toggle
- [ ] **v2.0**: GraphQL schema introspection tool

## 📄 License

MIT License - see [LICENSE](LICENSE) file for details.

## 🙏 Acknowledgments

- [Model Context Protocol](https://github.com/modelcontextprotocol/specification) - Protocol specification
- [DuckDB](https://duckdb.org/) - In-process analytical database
- [Mozilla Readability](https://github.com/mozilla/readability) - Content extraction
- [Playwright](https://playwright.dev/) - Browser automation

---

**Built with ❤️ for the AI agent ecosystem**
