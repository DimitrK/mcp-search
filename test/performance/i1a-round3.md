# I1a round 3 verification

Scope is the five blockers and seven majors in the round 3 brief for design v5.1. All locations refer to the branch `feat/security-i1a`. Source paths in the tables are relative to `src/core/` unless they start with `src/`, `scripts/`, or a root filename. S denotes [securityI1a.test.ts](../integration/securityI1a.test.ts) and C denotes [compiledI1a.test.ts](../integration/compiledI1a.test.ts). Numbers after S and C are test lines. The summary tables use shortened titles. The mutation results below give the exact Jest titles.

I changed one control at a time, ran the indicated Jest selection in band and restored the source after each run. Each row describes the isolated variable and the observed failure. The four finding 25 checks used the standard Jest config. The subsequent mutation runs used ts-jest isolated compilation. The full suite used the standard config. No mutants remain in the branch.

## Blockers

| Finding and enforcement | Regression and isolated variable | Single mutation and resulting failure |
| --- | --- | --- |
| 1 · `security/budget.ts:298,308–315`, `security/fetchGuard.ts:299–315` bind a single navigation to the page and its original URL, including an already claimed SPA render. | S1975 independent contexts, S2019 redirect continuation. With one page, a successful HTTP fetch permits a same-URL fallback. A redirect uses three browser requests and one page. | Remove the pre-`goto` claim. A different URL resolved in the first test and a second navigation resolved after the redirect in the second. |
| 1 · `security/fetchGuard.ts:239–243,260,276–279` consumes the matching main request before queuing. Other browser navigations acquire their own page. | S1999 main request replay and S2040 spare page. The first repeats the identical URL after fulfillment with no spare page. The second allows an extra page and observes both HTTP paths. | Run the extra route directly without its acquisition. Replay resolved and the spare-page case counted one page instead of two. |
| 2 · `vector/embeddingIntegrationService.ts:141`, `src/handlers/readFromPage.ts:163`, `vector/providers/httpEmbeddingProvider.ts:89,141–144` carry the number of leading query inputs into each batch. A retry sends the query again, so it spends another query slot. | S2055 semantic retry with one and two slots. A real index and HTTP 503 then 200 hold the query constant. With one slot the server saw one POST and both counters were one. With two slots it saw two identical inputs and both counters were two. S2082 mixed transient batch contains one query and one chunk per attempt. | Remove only the retry query charge. The one-slot call returned a match. Both two-slot cases counted one query despite two submissions. The mixed batch still charged four embedding inputs. |
| 4 · `vector/store/workerPool.ts:130–153`, `vector/store/worker/db-client.ts:210–225,363–369`, `vector/store/worker/db-worker.js:38–48` register cancellation after winning the lease and before dispatch. Exit clears initialization listeners and the timer. | S2299 newly starting database worker. A rejected sibling races a real thread in an empty directory. The listener spy proves a worker started. The caller observes thread ID −1, no database file and zero reader callbacks before cleanup. | Replace only pending-session retirement with a resolved promise. The observed ID was 1. Separately leave retirement enabled and store zero in the shared cancellation flag. The worker exited but the database file existed. Inline transactions are covered under 21. |

## Finding 25 · four independent controls

All four named tests passed together on the unchanged controls. The individual test filters were `render stage binds`, `valid Tavily POST`, `revoked socket` and `pool rejects an identical`. To repeat an individual check, apply only the change in the last column and run `node_modules/.bin/jest --runInBand securityI1a -t '<filter>'`. Each individual removal produced exactly one expected failure in its targeted run. These are regression tests for existing controls.

| Test and control | Isolation evidence | Single removal and failure |
| --- | --- | --- |
| S1876 render stage binds the original HTTP URL · `security/budget.ts:301` | One genuine token, one HTTP stage, an unused render stage, unused page capacity. Only the URL changes from `/one` to `/one2`. Rejection leaves the original URL available for exactly one render. No transport or browser capability check participates. | Delete only `(!unit.url \|\| unit.url === url)` from the stage check. The mismatched call did not throw. |
| S1888 one valid Tavily POST spends one query · `security/policy.ts:263` | Call the service directly with a valid POST, configured search permission, a pin and a local HTTP server. The server sees one hit and returns 200 before the counter assertion. There is no second request or outer provider debit. | Remove only `budget.queries(parsed.data.query)`. The hit and response assertions still passed. The query count was 0 instead of 1. |
| S1913 revoked socket lookup ignores a late DNS answer · `security/policy.ts:165` | Hold the resolver callback and observe the socket callback itself. It is untouched before page completion. Cancellation produces exactly one denial with an empty address list. Deliver a valid public IPv4 answer afterward. No connection or independent address failure can hide a second callback. | Remove only `if (revoked) return`. The count rose from 1 to 2 on delivery of that answer. |
| S1931 pool rejects an identical deployment reset during asynchronous creation · `vector/store/pool.ts:282–285` | Start a real asynchronous inline pool open, then reset to identical settings and the same directory after the pre-open check. No enclosing call generation check, deadline or prior pool participates. | Remove only the post-creation identity check. The stale pool resolved instead of rejecting with `deployment_changed`. |

## Finding 30 · script ownership

`scripts/temporary-database.mjs:9–26` assigns a private directory before work and restores the original environment after pool closure and directory removal. `scripts/run-fetch-once.mjs:18` and `scripts/run-extract-content.mjs:405–411,484–489` use this helper. Neither script deletes records by URL. An embedding failure unwinds through provider and pool cleanup. Successful development writes are temporary.

C140–170 seeds a separate DuckDB file for each case, closes it, runs the actual script in a child process and reopens the configured file in another process. The raw SQL reads both tables independently. Each test checks the original URL, document hash, chunk ID and text before and after the invocation. The original URL exactly matches the script argument. The loader in `test/fixtures/scriptPage.mjs:1–16` supplies only the GET body. Embedding POSTs use a real local HTTP server. No cached eligibility decision is needed for either physical read.

| Regression and isolated variable | Unmutated result | Single mutation and failure |
| --- | --- | --- |
| C172 unknown stateless fetch · change only input classification to unknown, keep retention enabled | Exit 0 and the fixture body prove the fetch succeeded. Document/chunk counts stay 1/1. | Restore one `deleteDocument(url)` against the configured store after the invocation. The success assertions passed, then 1/1 became 0/0. |
| C184 failed embedding · public and authorized with a pinned endpoint, vary the server status to 400 | One POST, HTTP 400 diagnostic and exit 1 prove the failure reached embedding. Counts stay 1/1. | Restore one `deleteChunksByUrl(process.argv[2])` against the configured store on rejection. The document hash survived and 1/1 became 1/0. |
| C194 successful write, both scripts · enable authorized persistence and return HTTP 200 | Both exit 0. The original rows are unchanged and no private database directory remains. | Remove only the temporary `DATA_DIR` assignment. Both tests found overwritten hashes and the embedding script also replaced the chunk. Separately skip only the directory removal. Both tests found a leftover private directory. |

For the configured-store mutations, the one restored delete runs after the temporary database helper restores the original environment. The fetch delete runs after a successful stateless fetch. The chunk delete runs in the script rejection handler. Each selected loss case failed once, at its final physical row comparison. The assignment and directory removal mutations each failed both positive tests. To repeat, run `node_modules/.bin/jest --runInBand compiledI1a -t '<filter>'` with `unknown stateless fetch preserves`, `failed embedding preserves` or `successful write cleans`. C builds the copied source and scripts for each new Jest invocation.

The two loss cases also failed with the original cleanup code before the fix, after compiled endpoint authorization was working. The first two mutations reproduced the same physical losses with all other fixes intact.

## Majors

| Finding and enforcement | Regression and isolated variable | Single mutation and resulting failure |
| --- | --- | --- |
| 14 · `vector/store/chunks.ts:197–215` revokes the owner returned by the ID delete or the URL supplied to the URL delete. `vector/store/meta.ts:25,136`, `vector/store/chunks.ts:92–95` and `security/policy.ts:49–52` revoke all old index decisions after the drop commits. A replacement readmits its own URL. | S2146 removing chunks by ID, URL, clear, dimension change or replacement under a new dimension. A real two-URL store and one successful query establish eligibility. A matching HTTP identity keeps the unchanged document readable after ordinary deletes. Check the index decision directly, the second URL, then zero further submissions. | Omit each of the five revocations separately. Each corresponding test saw the original index decision remain true. Even a missing table or missing document cannot satisfy that assertion. |
| 14 · `vector/store/chunks.ts:92–95` waits for commit before withdrawing decisions. | Existing `test/integration/chunkReconciliation.test.ts:214–257`, failed later insert batch with four-dimensional embeddings. The first insert succeeds and the second fails after a dimension change. | Revoking indexes inside the transaction before the failing batch left the rolled-back rows physically present but ineligible. The expected previous index came back empty. The original test is unchanged. |
| 15 · `vector/store/meta.ts:50–52` uses a fixed mismatch diagnostic. | S2188 model mismatch holds dimension constant and supplies distinct stored and configured markers. | Put both names back in the error. Both markers appeared instead of `model mismatch`. |
| 15 · `security/fetchGuard.ts:174–187` parses successful search bodies and deferred embedding JSON behind the same diagnostic boundary. | S2196 malformed Brave and embedding JSON. Valid pinned requests, HTTP 200, malformed body with a marker. | Rethrow only the native parse error. Both tests got a body excerpt instead of `HTTP 200`. |
| 21 and 4 · `vector/store/pool.ts:116–153` races the callback against cancellation and tracks rollback through lease release. | S2326 inline cancellation. Wait until the callback has entered, reject a sibling, leave the callback blocked. With two connections available, observe BEGIN and ROLLBACK at return and complete the next serialized transaction within 300 ms. | Remove only the callback cancellation signal. Cleanup expired with `cleanup_failed` instead of returning the sibling failure. Before the fix the event list lacked ROLLBACK. |
| 21 · `vector/store/workerPool.ts:44–60,162–164,201–205` awaits retirement on a nontransactional statement timeout. Transactional failures retain the acknowledged rollback path. | S2374 timed out worker read. An unresolved `dbAll`, no call deadline, one queued lease and an independently controlled retirement acknowledgement. | Skip only timeout retirement. The first event became `leased` instead of `retiring`. With the fix the order is `retiring`, `retired`, `leased`. |
| 26 · `content/pageProcessor.ts:145` omits the extra title reservation for fresh find. `src/handlers/readFromPage.ts:87` charges the complete response. | S2112 fresh find exact allowance, with metadata both off and on. A seven-byte title, literal miss and stateless reads isolate the extra reservation. Sum extraction, metadata and actual response strings. Exact allowance succeeds and one byte less fails. | Restore only the separate processing title charge. Both exact allowances returned `limit_exceeded`. |
| 27 · `content/extractors/spaExtractor.ts:374` checks browser availability before any SPA page or worker is acquired. | S2131 direct inline raw fallback. Tiny `<main>needle</main>`, ample time, one active page, one page allowed, no browser. Expect raw text and zero worker terminations. | Remove only the capability check. The second page purchase failed with `limit_exceeded`. |
| 28 · `security/budget.ts:110–162,228–239` bounds the complete drain and records failed cleanup. | S2228 stalled release with no browser or network. A separate 800 ms watchdog distinguishes a hang from reported failure. | Restore the unbounded drain alone. The watchdog resolved before the expected rejection. |
| 28 · `security/capabilities.ts:95–110,128–168` tracks closure even during launch and disables browser capability on failed termination. | S2244 pending and rejected close during cancellation, S2271 rejected close after successful work, S2285 failed probe close. The sandbox report is valid in every case. | Increase only the 700 ms grace to 900 ms. Pending close lost to the 800 ms watchdog on a 30 ms page. Swallow only the runtime rejection and both rejected-close tests failed. Swallow only the probe rejection and capability was published. |
| 29 · `build.mjs:8` enables ESM code splitting. | C23 compiled extraction and C46 compiled capability registry each import two separate emitted entries from a fresh build. The first measures a positive charge then applies a one-byte limit. The second checks capability before and after authorization. | Turn off splitting. Extraction printed zero with no limit error and authorization left capability false. |
| 29 · `scripts/run-extract-content.mjs:338,484–485` authorizes the endpoint and wraps the pipeline in one call. | C122 authorized storage, query and reporting, C130 two shared input slots. The same one-chunk page and HTTP 200 endpoint exercise three one-input batches. | Remove authorization alone. C122 saw zero POSTs. Remove only the enclosing call. C130 saw three POSTs despite a two-input allowance. |
| 31 · `README.md:148,157,289–299` documents normalization collisions and the default restart behavior in `vector/store/worker/db-client.ts:145,180`. | S2406 storage guidance checks two real normalized paths and the collision example. S2418 checks the restart default in its table row. | Replace the collision example with the automatic-isolation claim or revert the default to false, separately. Each change failed its corresponding documentation test. |

## Retrieval benchmark

Query retry accounting and fresh extraction changed the retrieval path. I ran `node test/performance/i1a-offline.mjs` with Node 26.12.1 and the [frozen protocol](i1a-offline.md). Each pair compares `2f3f6a8` with the revised worktree after 200 warmups and 1,000 measured calls per variant. Both variants completed 12 of 12 scenarios in 12 first-pass calls in every pair. The literal offset was 33 in both. The largest candidate metadata object cost 49 estimated tokens. All five pairs passed every non-latency gate.

| Pair | Baseline p95 (ms) | Candidate p95 (ms) | Change |
| --- | ---: | ---: | ---: |
| 1 | 0.277090 | 0.485345 | +75.1579% |
| 2 | 0.550097 | 0.338925 | -38.3881% |
| 3 | 0.490012 | 0.334842 | -31.6666% |
| 4 | 0.318217 | 1.727293 | +442.8035% |
| 5 | 0.284673 | 0.324049 | +13.8320% |

The median change of **+13.8320%** passed the 15% gate. Individual pairs varied sharply, particularly pair 4. All samples and pairs are included. These timings describe this fixture run and do not establish stable production latency.

## Exact mutation results

Each line is one independent mutation. Failure counts are for the selected tests in that run. Repeated titles indicate separate mutations detected by the same test. The 34 changes below produced failures in 41 distinct test cases, covering all 40 added cases and one existing rollback case.

| Control changed | Failed | Jest failure titles |
| --- | ---: | --- |
| 1 · pre-goto claim | 2 | independent browser navigations cannot reuse the HTTP page for another URL<br>browser redirect continues the single claimed navigation only at the resolved URL |
| 1 · independent route acquisition | 2 | browser-initiated navigation cannot replay the fulfilled main request<br>browser-initiated navigation spends a spare page before transport |
| 2 · retry query debit | 3 | semantic retry counts submissions with 1 query slots<br>semantic retry counts submissions with 2 query slots<br>transient retry charges only the query prefix of a mixed batch |
| 4 · pending worker retirement | 1 | rejected sibling waits for a newly starting database worker to exit |
| 4 · pre-open cancellation flag | 1 | rejected sibling waits for a newly starting database worker to exit |
| 14 · revoke by ID | 1 | removing chunks by id revokes the index decision |
| 14 · revoke by URL | 1 | removing chunks by url revokes the index decision |
| 14 · revoke on configuration clear | 1 | removing chunks by clear revokes the index decision |
| 14 · revoke on dimension reset | 1 | removing chunks by dimension revokes the index decision |
| 14 · revoke on index replacement with a new dimension | 1 | removing chunks by replacement revokes the index decision |
| 14 · defer revocation until commit | 1 | Chunk reconciliation › a failed later insert batch rolls back the refresh with 4-dimensional embeddings |
| 15 · fixed model mismatch message | 1 | model mismatch discloses neither stored nor configured names |
| 15 · fixed parse diagnostic | 2 | malformed brave JSON has a fixed HTTP diagnostic<br>malformed embedding JSON has a fixed HTTP diagnostic |
| 21 · wake transaction on cancellation | 1 | inline cancellation rolls back before return without waiting for the callback |
| 21 · await read retirement | 1 | timed out worker read holds the lease through retirement |
| 25 · stage URL check | 1 | render stage binds the original HTTP URL even with unused pages |
| 25 · Tavily query debit | 1 | one valid Tavily POST spends one query |
| 25 · suppress revoked callback | 1 | revoked socket lookup ignores a late DNS answer without a second callback |
| 25 · post-open deployment check | 1 | pool rejects an identical deployment reset during asynchronous creation |
| 26 · skip redundant title reservation | 2 | fresh find uses the exact title allowance with metadata false<br>fresh find uses the exact title allowance with metadata true |
| 27 · check availability before SPA | 1 | direct inline raw fallback spends no second page when browser is unavailable |
| 28 · bound the drain | 1 | cleanup barrier reports a stalled release within a fixed grace period |
| 28 · 700 ms grace period | 1 | a pending browser close reports failed termination on cancellation |
| 28 · propagate close failure | 2 | a rejected browser close reports failed termination on cancellation<br>a rejected browser close cannot return a successful result |
| 28 · require probe closure | 1 | probe cannot publish browser capability when close rejects |
| 29 · shared build chunks | 2 | compiled extraction spends the importing entry point budget<br>compiled capability registry sees the embedding pin from the policy entry point |
| 29 · script authorization | 1 | embedding script authorizes storage, query and reporting submissions |
| 29 · script call scope | 1 | embedding script shares two input slots across storage, query and reporting |
| 30 · omit stateless URL deletion | 1 | unknown stateless fetch preserves the original document and chunk |
| 30 · omit failed-embedding URL deletion | 1 | failed embedding preserves the original document and chunk |
| 30 · use the private data directory | 2 | run-fetch-once successful write cleans only the invocation database<br>run-extract-content successful write cleans only the invocation database |
| 30 · remove the private directory | 2 | run-fetch-once successful write cleans only the invocation database<br>run-extract-content successful write cleans only the invocation database |
| 31 · collision guidance | 1 | storage guidance identifies colliding model filenames |
| 31 · true restart default | 1 | restart guidance lists the default for both worker modes |

## Final verification

I ran these checks in the specified worktree at `4f35206`. The only subsequent change is this report.

| Check | Result |
| --- | --- |
| `npm run format:check` | All 85 source files passed |
| `npm run lint` | 0 errors, 0 warnings |
| `npm run typecheck` | Both TypeScript checks passed |
| `npm run build` | 84 JavaScript entries with declarations, plus the copied worker verified byte for byte |
| `npm test -- --runInBand --no-cache` | Test Suites: 1 skipped, 58 passed, 58 of 59 total · Tests: 37 skipped, 738 passed, 775 total · Snapshots: 0 total · Time: 247.859 s |
| Compiled smoke checks | Thread and process database queries each returned 42. A worker extracted the expected text from a 420-byte input. |

The initial verification caught premature index revocation during a transaction, a mismatch in the fixed diagnostic wording and an unsafe throw inside `finally`. Two suites also saw different TypeScript signatures while the source was changing. I corrected the transaction and diagnostic behavior, moved failure reporting into the drain helper and reran verification from the completed source.

### Remaining work and limits

No numbered finding remains open in the tested paths. The existing opt-in live browser cases were disabled. This run covers browser navigation with context doubles and real local HTTP, and closure with controlled Playwright doubles. A cleanup failure means termination could not be confirmed. The browser capability is withdrawn and the call fails. The benchmark variability above limits what can be inferred about latency.

### Commits and diffstat since `2c59b87`

The implementation history below excludes the commit containing this report. The diffstat includes it.

```text
ff762c2 test(security): isolate stage URL, Tavily debit, DNS revocation and pool handover (#25)
a0357cd fix(browser): claim navigation once across contexts and charge independent routes (#1)
e421e50 fix(embedding): charge resubmitted query inputs per retry, including transient batches (#2)
db7ee0a fix(content): count fresh find titles once and skip unavailable SPA before acquiring a page (#26, #27)
8d617d8 fix(store): revoke dropped indexes and bound model and provider diagnostics (#14, #15)
74bcc4f fix(cleanup): bound release drains and report unconfirmed browser shutdown (#28)
b447c9d fix(types): declare recursive acquisition return type (#1)
4645ef7 fix(store): retire cancelled startup, roll back interrupted transactions and fence timed out reads (#4, #21)
ca40bc9 docs(storage): explain filename collisions and worker restart defaults (#31)
d13b891 fix(build): share budget and endpoint state across compiled entries and script submissions (#29)
426935c fix(scripts): isolate development writes and remove only the invocation directory (#30)
61cf1a5 fix(cleanup): report drain failure from the bounded release helper (#28)
4f35206 fix(store): publish table invalidation after commit and retain the fixed model mismatch diagnostic (#14, #15)
```

```text
 README.md                                                 |  15 +-
 build.mjs                                                 |   1 +
 scripts/run-extract-content.mjs                           |  82 ++----
 scripts/run-fetch-once.mjs                                |  25 +-
 scripts/temporary-database.mjs                            |  26 ++
 src/core/content/extractors/spaExtractor.ts               |   3 +-
 src/core/content/pageProcessor.ts                         |   2 +-
 src/core/security/budget.ts                               |  70 +++++-
 src/core/security/capabilities.ts                         |  42 +++-
 src/core/security/fetchGuard.ts                           |  44 +++-
 src/core/security/policy.ts                               |   4 +
 src/core/vector/embeddingIntegrationService.ts            |   2 +-
 src/core/vector/embeddingProvider.ts                      |   3 +-
 src/core/vector/providers/httpEmbeddingProvider.ts        |  23 +-
 src/core/vector/store/chunks.ts                           |  50 ++--
 src/core/vector/store/meta.ts                             |  20 +-
 src/core/vector/store/pool.ts                             |  26 +-
 src/core/vector/store/worker/db-client.ts                 |  26 +-
 src/core/vector/store/worker/db-worker.js                 |   8 +-
 src/core/vector/store/workerPool.ts                       |  74 ++++--
 src/handlers/readFromPage.ts                              |   2 +-
 test/fixtures/scriptPage.mjs                              |  16 ++
 test/integration/compiledI1a.test.ts                      | 209 +++++++++++++++
 test/integration/securityI1a.test.ts                      | 572 +++++++++++++++++++++++++++++++++++++++++-
 test/performance/i1a-round3.md                            | 183 ++++++++++++++
 test/unit/core/vector/embeddingIntegrationService.test.ts |   2 +-
 26 files changed, 1329 insertions(+), 201 deletions(-)
```
