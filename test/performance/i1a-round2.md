# I1a round 2 verification

The review covers the 17 numbered findings supplied for design v5.1. Paths below are relative to the worktree. The regression test references point into `test/integration/securityI1a.test.ts` unless another file is named.

## Operation boundaries and callers

| Control | Enforcement point | Callers and coverage |
| --- | --- | --- |
| Page allowance | `security/budget.ts` issues a symbol per page. `security/fetchGuard.ts` claims HTTP before starting the private redirect loop. `renderSpa` claims the browser stage. | `handleReadFromPage` including search enrichment and `fetchAndPersistDocument` pass the original token to `fetchUrl`. The read also passes it through `preparePage` for fallback. Direct `fetchUrl`, script calls and direct `publicRequest` without a token start a charged page. `extractWithSpa` issues its own page. Only the matching active page can spend a stage once at the same URL. Screenshots open a page and both browser paths use metered routes for subresources and redirects. |
| Query count and width | `Budget.queries` checks the remaining balance and charges every enclosing budget. | `handleWebSearch`, `BatchedSearchProvider.search`, the read handler and both manager methods preflight input. `serviceDestination` charges GET queries and Tavily POSTs including retries before exchange. Direct and managed similarity calls converge at `EmbeddingIntegrationService.searchSimilar`. Transient ranking and lexical-only reads spend the query allowance locally. Fallback after a semantic submission uses its existing charge. |
| Cancellation | `runTimed` aborts and drains owned releases and nested scopes. `onCancel` binds releases to the originating async context. | Page preparation, direct extraction and SPA conversion register worker termination. Screenshots and SPA rendering register browser closure, including a pending launch. All network clients register destruction and browser callbacks are tracked. DNS cancellation revokes the page lookup immediately. A standalone lookup has up to 100 ms to finish with its signal already aborted. Late answers cannot authorize connections. |
| Extraction isolation | `canExtractInline` gates both `preparePage` and `extractContent` immediately before parser dispatch. `prepareSpa` always dispatches to a worker. | Page reads and search enrichment use `preparePage`. Direct imports, `scripts/run-extract-content.mjs:313` and `scripts/test-css-parsing.mjs:24` use the guarded export. Direct SPA extraction and browser fallback both run visibility and DOM conversion in the worker. |
| Snapshot and response text | `rememberPageText` counts string values in the snapshot. `findResponse` charges the complete emitted object. | Immediate and queued cache hits charge the snapshot including headings. Both cache paths and a fresh read use `findOnPage` and charge URL, title, optional metadata, matches and any warnings or notes. UTF-8 string values are counted for each representation. JSON framing belongs to the later delivery increment. |
| Retained vectors | `HttpEmbeddingProvider.embed` charges serialized arrays before appending each batch. | Indexing, single and multi-query retrieval, transient ranking, direct callers and the extraction script share this implementation. The outer array brackets are counted once. Retained vectors use the existing text reservation under the buffer ceiling. |
| Capability changes | Successful endpoint publication, sandbox verification, permanent loss and deployment reset notify the MCP subscription. | Startup, direct reauthorization, probe retries during listing and runtime sandbox checks reach the same listener. A repeated pin emits nothing. Clients read the current state from discovery. |
| Stored content | `storeWithEmbeddings` binds the whole operation to the deployment. `writeDocument` and deletion reconcile both key types. Query embedding checks the live document and index key. | The read handler, both similarity manager retrieval methods, `scripts/run-extract-content.mjs` and direct storage operations share the service. Replacement and document upsert use the same writer. `getDocument` checks the actual hash. `getAllChunksByUrl` and `similaritySearch` require an eligible index and check it again on return. An HTTP-only decision cannot authorize a query. |
| SQL and pool lifecycle | `getPool` keys initialization and reuse by environment identity. Pool callbacks check expiry and the adapters check again before dispatch. | Document, chunk, metadata, CLI and fetch-script callers all acquire the current pool. Opening a replacement waits for the previous pool to close. Both worker read and transaction callbacks race cancellation. Retirement invalidates the session, and late callbacks cannot send SQL or commit. Inline SQL permits rollback for cleanup. |
| Diagnostics | Inline DuckDB maps execution, read, connect and initialization failures to a fixed database error. Data-directory setup emits a bounded reason. | Schema creation, reads, writes and transactions share the adapter. Initialization uses the same fixed reason for filesystem failures. The existing logger filters fields before output. Native constraint text is inspected only inside the rollback test. |
| Search HTTP 200 errors | `serviceRequest` checks successful search JSON before handing it to any adapter. | Google, Brave, DuckDuckGo and Tavily share the check. Google skips network retry on the classified error. Direct provider, full and minimal results all receive a bounded failure before raw fields can be mapped. |

Source paths starting with `security/` refer to `src/core/security/`. The administrative raw SQL used to inspect test fixtures is separate from application content retrieval.

## Findings and mutation evidence

Each row names the changed operation, its regression test and the single change made to check the assertion. Each mutation ran in a separate restored source snapshot. Line numbers in the test column refer to the suite named above. Test names are abbreviated for lookup.

| Finding | Fix and source location | Test and failing mutation |
| --- | --- | --- |
| 1 | `src/core/security/budget.ts:232–260`, `src/core/security/fetchGuard.ts:129–137` bind a stage to an active page. | L1780, boolean join. Removing token equality admitted a forged flag. L1798, replay. Removing stage consumption allowed a second request to the same URL. |
| 2 | `src/core/security/budget.ts:57–69`, `src/core/security/policy.ts:259,288`, `src/core/vector/embeddingIntegrationService.ts:128` share cumulative counts. | L1811, successive similarity batches, and L1836, direct provider requests. Removing only the query debit let both second submissions resolve under a one-query limit. |
| 4 | `src/core/security/budget.ts:120–129,155–197`, `src/core/content/pageProcessor.ts:190`, `src/core/security/capabilities.ts:124`, `src/core/security/fetchGuard.ts:98`. Drain resource releases even when another branch rejects. | L911, rejected sibling, and L923, browser close. Replacing the tracked release with the same untracked abort listener separately exposed a live thread and zero calls to close. L604, pending HTTP response. Removing destruction on cancellation left `destroyed` false. Queued SQL is covered under 21. |
| 5 | `src/handlers/readFromPage.ts:73–89,119,209` counts all emitted string fields. | L978, separate title. Excluding only top-level title from the response charge let an allowance one byte short succeed with metadata enabled. |
| 6 | `src/core/vector/providers/httpEmbeddingProvider.ts:86–94` charges the serialized vectors before retaining them. | L996, retained vectors. Removing the vector debit returned all eight vectors instead of rejecting batch two. |
| 8 | `src/core/security/policy.ts:134–177` revokes a page DNS callback on abort. | L945, unresolved embedding DNS. Skipping page revocation made the delayed answer complete before lexical recovery. The unchanged test also releases the late answer and verifies zero connections. |
| 9 | `src/core/security/policy.ts:107–120`, `src/config/environment.ts:210`, `src/core/security/capabilities.ts:98,139`, `src/mcp/mcpServer.ts:40` notify on publication and withdrawal. | L643, MCP discovery. Removing only publication notification failed the first count. Separately removing reset notification failed the second. L1334 retains runtime sandbox loss coverage. |
| 13 | `src/core/vector/embeddingIntegrationService.ts:41–101` establishes a generation-bound scope before embedding. | L673, direct embedding storage. Calling the same work immediately without its enclosing scope allowed a deferred write to resolve across reset. |
| 14 | `src/core/vector/store/documents.ts:46–68,112–121`, `src/core/vector/embeddingIntegrationService.ts:130–142` reconcile hashes and verify the live row before embedding. | L694, document change and delete. Omitting each reconciliation separately left the old decision true. L709, stored index hash. Replacing only the pre-embed hash check with key existence sent the query for both a missing row and an HTTP-only row. |
| 15 | `src/core/vector/store/connection.ts:57,77,90–99`, `src/utils/dataDirectory.ts:20–22` replace provider and filesystem diagnostics. | L771, L781, L788 and L792. Restoring the raw write, read and initialization errors separately exposed a duplicate key, column and path. Returning the data directory as the error failed the fourth check. |
| 17 | `src/core/security/fetchGuard.ts:163–181` rejects a top-level provider error in a successful response. `src/core/search/googleClient.ts:91–92` skips network retry for classified errors. | L1513, provider error in 200. Disabling only the shared check failed all eight combinations of four providers and two output modes. |
| 18 | `src/core/content/inlineExtraction.ts:8` and `src/core/content/pageTextCache.ts:61` now have independent boundary checks. | L886, nine delimiters. Removing only the eight-delimiter predicate eliminated the expected termination. L1676, cached headings. Omitting only headings from the snapshot count admitted a miss five bytes below the actual cost. |
| 20 | `src/core/content/htmlContentExtractor.ts:1` re-exports the guarded entry at `src/core/content/pageProcessor.ts:251–264`. The unguarded parser chain is private. | L895, direct 257-byte extraction. Forcing only the direct dispatch inline produced zero worker terminations. L901, little time. Removing only the time predicate left the tiny input on the parent. |
| 21 | `src/core/vector/store/pool.ts:99–110`, `src/core/vector/store/workerPool.ts:52–65,118–202`, `src/core/vector/store/worker/db-client.ts:231` check expiry and release retired leases independently of callback settlement. | L799, expired queued reader. Removing the inline post-acquisition check entered the callback. Removing the worker queue check started another connection. L829, cancelled worker read and transaction. Removing cancellation from the race blocked the next transaction. L857, late statement. Removing the worker read dispatch check sent SQL after expiry. |
| 22 | `src/core/vector/store/pool.ts:254–294` rotates pending and ready pools by deployment and closes ready pools synchronously on shutdown. | L746, global pool. Reusing an entry regardless of deployment overwrote A in inline, thread and process modes. Awaiting a ready pool before marking it closed also failed six existing shutdown tests in `test/integration/chunkReconciliation.test.ts`. |
| 23 | `test/integration/securityI1a.test.ts:332–396` verifies both denied application reads and physical survival of document and chunk. | L332, legacy directory. Deleting the fixture row before the null check still satisfied denial and failed the independent SQL join. |
| 24 | `README.md:274–285` describes restart eligibility, dimension changes and sanitized logging. | L634, migration guidance. Restoring each incorrect claim separately failed its eligibility, metadata or logging case. |

## Fixture isolation

- The delimiter test uses eight and nine `<br>` tags followed by the same six letters, 38 and 42 bytes. Both have ample time and no verified browser. The first runs inline. Only the second starts a worker.
- The heading allowance includes the page text, metadata, optional note and complete miss response. The sole heading is `Topic`. The exact allowance succeeds. Removing its five bytes fails. No match or section path contributes to the difference.
- The title test uses a literal miss and the same snapshot for both allowances. Its exact total succeeds. Only the separately returned 500-byte title is omitted in the mutant.
- Direct extraction tests vary size and time separately. One uses 257 plain bytes and a normal deadline. The other uses 154 plain bytes and 30 ms. The short-deadline test additionally verifies thread exit, so an inline parser eventually returning a timeout cannot satisfy it.
- Eight single-vector responses each fit 4,096 wire and decoded bytes. One slot reserves 12,288 bytes for transport, leaving 4,096 of the 16,384-byte allowance. The first vector fits. The second exceeds the retained allocation. The eight-vector array would serialize to 24,593 bytes.
- The generation test resets to identical settings while the embed promise is pending. The pool test changes directories with all writes complete. The disclosure test injects a stale decision directly to keep writer invalidation from masking a missing reader check.
- The rollback test verifies the native second insert fails out of range and the first succeeded, then checks the adapter exposes only a fixed database error. The routing unit tests keep their parser mocks in the Jest process. Separate integration tests observe real disposable threads.
- The literal-search optimization uses numeric ASCII comparisons and preserves per-code-point Unicode folding. In `test/unit/handlers/find.test.ts`, forcing every folded character to its first UTF-16 unit failed the Kelvin sign, expansion and astral-letter regression.

### Mutation runs

For each check I restored a worktree-local archive, changed a single control, ran the selected test and restored the archive. I ran `../node_modules/.bin/jest --config jest.fast.mjs --runInBand securityI1a -t '<filter>'` in the archive. The temporary config inherited the repository Jest configuration with ts-jest isolated compilation enabled for these iterations. The final suite used the normal project configuration. The two discovery rows target publication and withdrawal respectively. The counts show how many tests failed with that one change.

```text
Filter                                            Failed tests
boolean cannot                                    1
valid page token                                  1
successive similarity|direct provider requests    2
rejected sibling                                  1
former cleanup                                    1
unresolved embedding                              1
cached find charges                               1
retained vectors                                  1
nine delimiters                                   1
cached headings                                   1
direct extraction isolates                        1
direct extraction with little                     1
expired queued inline                             1
expired queued worker                             1
releases the lease                                2
late statement                                    1
changes database                                  3
inline constraint diagnostics                     1
inline read diagnostics                           1
inline initialization omits                       1
data directory initialization omits               1
legacy directory                                  1
direct embedding storage                          1
document change revokes                           1
document delete revokes                           1
checks the stored index                           2
MCP discovery announces                           1
MCP discovery announces                           1
provider error in 200                             8
migration guidance covers eligibility             1
migration guidance covers metadata                1
migration guidance covers logging                 1
pending HTTP response                             1
```

For the matcher in `src/core/content/findOnPage.ts:43–51` I used the same command with `test/unit/handlers/find.test.ts` and filter `literal folding preserves`. The test at line 78 failed with the truncated fold.

## Five-run offline comparison

I ran `node test/performance/i1a-offline.mjs` with Node 26.12.1. The [frozen protocol](i1a-offline.md) compares `2f3f6a8` with the worktree in fresh processes on local fixtures. Each p95 in milliseconds is observation 950 of 1,000 sorted calls after 200 warmups. The gate uses the median of the five paired changes.

The first candidate `f927b53` missed the 15% latency ceiling. Commit `7df0bf4` reduced allocation in the literal matcher while retaining the Unicode path. The fixture, gate and sample counts stayed fixed.

| Pair | Initial baseline | f927b53 | Change | Final baseline | 7df0bf4 | Change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 0.280590 | 0.324049 | +15.4884% | 0.283215 | 0.312674 | +10.4016% |
| 2 | 0.295756 | 0.319382 | +7.9883% | 0.278840 | 0.287590 | +3.1380% |
| 3 | 0.307424 | 0.355841 | +15.7493% | 0.294298 | 0.312673 | +6.2437% |
| 4 | 0.282048 | 0.334550 | +18.6146% | 0.300132 | 0.336299 | +12.0504% |
| 5 | 0.289048 | 0.332216 | +14.9345% | 0.359633 | 0.313549 | -12.8142% |
| Median change | | | +15.4884% | | | **+6.2437%** |

All ten pairs passed the other gates. Both variants completed 12/12 tasks in 12 first-pass calls, with the same literal UTF-16 offset of 33. Estimated metadata rose from 1 to 49 tokens, within the 100-token ceiling. These are offline retrieval and transport results. Live provider ranking and a real sandboxed Chromium session are outside this comparison.

## Final verification

I ran these commands from the worktree root at `7df0bf4`. All five exited with status 0. The browser cases gated by `SCREENSHOT_BROWSER_TEST` and `MCP_SEARCH_RUN_BROWSER_TESTS` remained disabled. This round added no skips.

```text
$ npm run format:check
Checking formatting...
All matched files use Prettier code style!
$ npm run lint
npm notice run eslint src/ --ext .ts,.js
$ npm run typecheck
npm notice run tsc --noEmit && tsc -p tsconfig.scripts.json
$ npm run build
✅ Build completed successfully
npm notice run tsc --emitDeclarationOnly --declaration --outDir dist
$ npm test -- --runInBand
Test Suites: 1 skipped, 57 passed, 57 of 58 total
Tests:       37 skipped, 698 passed, 735 total
Snapshots:   0 total
Time:        225.135 s
Ran all test suites.
```

The first suite run surfaced six shutdown failures, two rollback failures and a 304 test double missing `closeSync`. I fixed ready-pool shutdown, checked the native error beneath the sanitized adapter and added the missing lifecycle method to the double. The final run above includes all nine cases.

The build emitted JavaScript and declarations under `dist/`. I exercised the compiled direct extraction entry with the following command and observed 399 characters after whitespace trimming.

```sh
node -e 'import("./dist/core/content/htmlContentExtractor.js").then(async ({extractContent})=>{const r=await extractContent("text ".repeat(80),"https://example.test/");console.log(r.textContent.length);})'
```

## Diffstat and history

The range below ends at the tested implementation `7df0bf4` and excludes the subsequent report-only commit. Round 2 begins after `47beb0b` and accounts for 37 files, 1,357 insertions and 574 deletions in 13 commits.

```text
$ git diff --stat 2f3f6a8..7df0bf4
 .env.example                                       |   40 +-
 README.md                                          |  142 +-
 RELEASE.md                                         |   16 +
 docker-compose.yml                                 |   30 +-
 jest.config.js                                     |    2 +-
 package-lock.json                                  |    4 +-
 package.json                                       |    4 +-
 src/cli.ts                                         |    9 +-
 src/config/constants.ts                            |    8 +-
 src/config/environment.ts                          |   79 +-
 src/core/content/chunker.ts                        |   26 +-
 src/core/content/extractors/browserContext.ts      |    8 +-
 src/core/content/extractors/markdownConverter.ts   |    3 +-
 .../content/extractors/readabilityExtractor.ts     |    4 +-
 src/core/content/extractors/spaExtractor.ts        |  503 +++---
 src/core/content/findOnPage.ts                     |   25 +-
 src/core/content/htmlContentExtractor.ts           |  111 +-
 src/core/content/httpContentFetcher.ts             |  170 +-
 src/core/content/httpFetchAndPersist.ts            |  120 +-
 src/core/content/inlineExtraction.ts               |   12 +
 src/core/content/pageProcessor.ts                  |  310 ++++
 src/core/content/pageTextCache.ts                  |   44 +-
 src/core/content/textBytes.ts                      |    9 +
 src/core/errors/index.ts                           |   23 +-
 src/core/search/googleClient.ts                    |   24 +-
 src/core/search/providers/braveSearchProvider.ts   |   18 +-
 .../search/providers/duckDuckGoSearchProvider.ts   |   14 +-
 src/core/search/providers/tavilySearchProvider.ts  |   20 +-
 src/core/search/searchProvider.ts                  |   86 +-
 src/core/security/budget.ts                        |  277 +++
 src/core/security/capabilities.ts                  |  148 ++
 src/core/security/capabilityEvents.ts              |   15 +
 src/core/security/fetchGuard.ts                    |  290 +++
 src/core/security/limits.ts                        |   84 +
 src/core/security/policy.ts                        |  304 ++++
 src/core/security/publicHttpUrl.ts                 |   14 +-
 src/core/similarity/similaritySearchManager.ts     |  252 ++-
 src/core/vector/embeddingIntegrationService.ts     |  253 +--
 src/core/vector/providers/httpEmbeddingProvider.ts |  146 +-
 src/core/vector/store/chunks.ts                    |   46 +-
 src/core/vector/store/connection.ts                |   19 +-
 src/core/vector/store/documents.ts                 |   22 +-
 src/core/vector/store/pool.ts                      |   77 +-
 src/core/vector/store/schema.ts                    |   23 +-
 src/core/vector/store/worker/db-client.ts          |   59 +-
 src/core/vector/store/worker/db-worker.js          |   40 +-
 src/core/vector/store/workerPool.ts                |   65 +-
 src/handlers/readFromPage.ts                       |  576 +++---
 src/handlers/screenshot.ts                         |  250 +--
 src/handlers/webSearch.ts                          |  205 +--
 src/mcp/errors.ts                                  |    5 +-
 src/mcp/invalidToolArguments.ts                    |    5 +-
 src/mcp/mcpServer.ts                               |   72 +-
 src/services/initialization.ts                     |    9 +-
 src/utils/dataDirectory.ts                         |    8 +-
 src/utils/logger.ts                                |  115 +-
 src/utils/version.ts                               |   34 +-
 test/browser/screenshot.browser.test.ts            |   43 +-
 test/fixtures/busyWorkerRetirement.ts              |    6 +-
 test/fixtures/publicDeployment.ts                  |    9 +
 test/fixtures/tools-baseline.json                  |    8 +-
 test/integration/chunkReconciliation.test.ts       |   26 +-
 test/integration/embeddingIntegration.test.ts      |    1 +
 test/integration/httpFetchAndPersist.test.ts       |   34 +-
 test/integration/readFromPage.test.ts              |   59 +-
 test/integration/securityI1a.test.ts               | 1855 ++++++++++++++++++++
 test/performance/i1a-offline.md                    |   21 +
 test/performance/i1a-offline.mjs                   |  281 +++
 test/unit/config/environment.test.ts               |    2 +-
 .../core/content/extractors/spaExtractor.test.ts   |   29 +-
 .../content/htmlContentExtractor.routing.test.ts   |    5 +
 .../unit/core/content/htmlContentExtractor.test.ts |  154 +-
 test/unit/core/content/httpContentFetcher.test.ts  |   60 +-
 test/unit/core/content/pageTextCache.test.ts       |    1 +
 test/unit/core/search/googleClient.test.ts         |   33 +-
 .../search/providers/braveSearchProvider.test.ts   |   14 +-
 .../providers/duckDuckGoSearchProvider.test.ts     |    9 +-
 .../search/providers/tavilySearchProvider.test.ts  |   18 +-
 .../unit/core/search/searchProviderFactory.test.ts |    2 +
 .../similarity/similaritySearchManager.test.ts     |   13 +-
 .../vector/embeddingIntegrationService.test.ts     |    4 +
 .../vector/providers/httpEmbeddingProvider.test.ts |   23 +-
 test/unit/core/vector/store/chunks.batch.test.ts   |    1 +
 .../vector/store/duckdbVectorStore.crud.test.ts    |    6 +
 test/unit/handlers/find.test.ts                    |   36 +-
 test/unit/handlers/readFromPage.test.ts            |   62 +-
 test/unit/handlers/webSearch.test.ts               |   72 +-
 test/unit/mcp/errorsBoundary.test.ts               |    3 +
 test/unit/mcp/toolParity.test.ts                   |   12 +
 test/unit/services/initialization.test.ts          |    3 +-
 90 files changed, 5884 insertions(+), 2298 deletions(-)

$ git log --reverse --oneline 2f3f6a8..7df0bf4
ea8194d Enforce deployment limits, scoped deadlines and pinned streaming HTTP operations
964ecf1 Gate retained and transient retrieval, indexing and lexical fallback by deployment
29ac6fe Restrict diagnostics to bounded reasons and opaque correlation IDs
1cf5e24 Verify sandbox status before browser work and expose effective MCP capabilities
b81592a Exercise first-release controls against local HTTP, DuckDB and MCP fixtures
429a530 Terminate heavy DOM processing on cancellation and charge extracted representations
940456f Document the breaking 0.6.0 defaults, migration and capability-aware tool descriptions
efcd038 Preserve lexical fallback on embedding stalls and enforce work limits on failure paths
fc73dc1 Format updated Jest fixtures and adapter tests
5ae5691 Freeze the offline MCP usability scenarios, baseline and measurement rules
81542af Reuse frozen limit settings and avoid redundant timers and queue work on eligible cache hits
24e2b7a Distinguish sandbox launch refusal from absent Chromium and record benchmark results
ed8670c Assert the embedding abort signal at the actual HTTP request boundary
d5d0132 Share nested allowances, validate direct queries and reserve provider and fallback capacity
e0c4887 Drain cancelled work, isolate DOM and SPA processing and stop expired transactions
bd06a4e Publish only pinned operations and verified Chromium capabilities and notify on sandbox loss
abea547 Bind retention to deployment and index identity, charge cached text and preserve semantic 304 retrieval
5b996ca Seal logging bindings and bound provider, worker and similarity failures at their sources
779e12a Gate offline latency on the median of five fresh-process pairs and report all observations
18c910b Isolate wire, image, schema and worker mutations and verify cleanup, reuse and documentation
47beb0b Propagate nested transport meters and cover direct SPA, persistence and worker IPC boundaries
09d0d43 fix(security): bind HTTP acquisition and SPA fallback to single-use page stages
d24c647 fix(budget): accumulate query submissions across nested and direct searches
33c8311 fix(accounting): charge emitted find fields and retained vector batches
888f71c fix(cancellation): await owned resources and revoke late DNS callbacks before fallback
0368375 fix(content): enforce parser isolation at both direct and page extraction entry points
6cda9a1 fix(store): fence queued SQL and release cancelled worker leases after retirement
f16788f fix(store): rotate pools with deployments and bound inline DuckDB diagnostics
fc81ff4 fix(retention): bind embedding storage to a call and verify the live index before disclosure
4fd82ef fix(discovery): announce capability transitions and reject search error bodies before mapping
d5a05a7 docs(migration): distinguish stored rows from eligibility and document dimension resets
632ebbe fix(store): close ready pools synchronously and verify native rollback beneath sanitized errors
f927b53 fix(transport): await client destruction independently of pending response callbacks
7df0bf4 perf(find): compare code points without allocating a lowercase string per ASCII character
```
