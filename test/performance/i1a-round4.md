# I1a round 4 verification

The branch is `feat/security-i1a` and the review base is `3e939ef`. This round covers #2, #4 and #32–38 under design v5.2. Majors #39–42 remain outside this round.

## #33 and the silent empty result

The fixture at [S2429](../integration/securityI1a.test.ts#L2429) runs the handler with a real inline index, two query slots, concurrency one, a document containing “visible needle”, and queries `first` and `needle`.

1. The document POST succeeds and spends one embedding input. Both queries pass the initial validation.
2. The first query spends slot one, receives 503, retries with slot two and succeeds. The test verifies the exact POST inputs of one document followed by `first` twice.
3. At `similaritySearchManager.ts:149`, the next query fails validation before entering the per-query catch. No POST for `needle` is possible. The rejected settlement previously became an empty array without setting the failure flag. The handler therefore treated the empty list as successful retrieval.
4. At `similaritySearchManager.ts:267`, the rejected branch now sets `queryFailed`. The existing handler at `src/handlers/readFromPage.ts:307–327` warns, checks eligibility, and searches the permitted document lexically.

S2448–2451 require both `expect(result.warnings).toContain('embedding_unavailable')` and a second result for `needle` with text containing `visible needle` and lexical score 0.5. The pre-fix run and the isolated flag removal both failed at the warning assertion with `undefined`. A warning alone would still fail the match assertion.

## Blocker tests and single-control mutations

S denotes [securityI1a.test.ts](../integration/securityI1a.test.ts) and C denotes [compiledI1a.test.ts](../integration/compiledI1a.test.ts). Numbers following S or C are test lines. Source names below are relative to `src/core/` unless given from the root. Each mutation ran against a separate source copy with its own targeted Jest selection. The harness restored each file between runs. The script tests build the copied entries and run child processes. All databases in these cases were disposable.

| Finding and enforcement | Test and variable held apart | One mutation and observed failure |
| --- | --- | --- |
| #33 · `similarity/similaritySearchManager.ts:267` tracks a rejected batch entry | S2429, only the first query retries | Omit the rejected-entry flag. Warnings were undefined as described above. |
| #2 · `vector/providers/httpEmbeddingProvider.ts:140–143` debits the query prefix before every POST. `vector/embeddingIntegrationService.ts:127` only validates. `src/handlers/readFromPage.ts:285–296` keeps the local-only charge. | S2455, two one-byte queries under one slot, successful HTTP and spare embedding inputs | Debit retries only. The second call resolved to [[1,0]] instead of rejecting with `limit_exceeded`. |
| #2 · same provider debit | S2472, two-byte π succeeds and three-byte πa has a spare slot | Replace validation with a count-only debit. The three-byte request returned a vector. |
| #2 · provider line 79 validates prefix bounds | S2510, one declared query and zero inputs | Remove the bounds check. The call resolved to an empty list. |
| #2 · same provider debit on retry | S2061, one and two slots on a real index. S2088, one query and one chunk per attempt | Debit the initial POST only. The one-slot case returned a match. Both two-slot cases recorded one query instead of two, despite two and four embedding inputs respectively. |
| #4 · `vector/store/worker/db-client.ts:232–237` awaits retirement on failed initialization before releasing the lease | S2567, a 1 ms initialization timeout with no competing cancellation | Remove the awaited retirement. The thread ID was 1 at return, expected −1. The green test also requires no database and zero reader callbacks. |
| #4 · `vector/store/pool.ts:257–264` checks cancellation before the native open | S2591, an immediately rejected sibling with a fresh directory | Omit the check after yielding. Native create was called once, expected zero. |
| #4 · `vector/store/pool.ts:288–299` drains startup and `vector/store/connection.ts:95–102` closes a cancelled native instance | S2603, trigger rejection inside native create and delay the returned instance | Remove startup tracking or remove the close, separately. Both recorded zero closes at return, expected one. The test captures the count before waiting for teardown. |
| #4 · existing `vector/store/workerPool.ts:130–154` and `worker/db-client.ts:368–374` | S2305, sibling rejection while a real worker starts | Skip pending retirement and the ID stayed positive. Independently clear the pre-open cancellation flag and the database file existed. |
| #32 · `security/fetchGuard.ts:247–249,279–282` charges the initial GET in its owning acquisition | S2514, two requests per page and two redirects on an independent navigation | Remove the initial debit. The route ended with `aborted` instead of `limit_exceeded`. The green test requires exactly /main, /child and /hop, one parent debit and three aggregate requests. |
| #34 · `scripts/run-extract-content.mjs:324–329` bounds chunk generation and charges output | C262, chunk-only invocation with two paragraphs and a positive two-chunk control. The fixture observes the real chunker before later accounting. | Remove the generation cap and the observer saw two returned chunks with a limit of one. Separately omit the debit and the positive run recorded zero charged chunks instead of two. |
| #34 · `content/chunkBudget.ts:10–42` counts chunks, UTF-8 text and the joined section path. `vector/embeddingIntegrationService.ts:64–65` reserves the snapshot before embedding. | S2714, separate limits of one chunk for two inputs, 23 bytes for 24 text bytes without a heading, and 29 bytes for 30 including the path | Remove the count or text term separately and the corresponding store resolved. Remove the path term and the provider was called once, expected zero. Bypass the pre-embedding debit alone and all three cases reached the provider. |
| #34 · `vector/embeddingIntegrationService.ts:64–90` and `content/chunkBudget.ts:44–71` preserve the submitted snapshot and account for the vector once | S2739, change caller text and heading during HTTP. The exact allowance is 24 text bytes, six for `a > β` and seven for [[1,0]]. Physical retrieval must match the submitted text. | Reread caller text after HTTP or omit the HTTP vector credit, separately. Each caused `limit_exceeded` at the exact 37-byte allowance. |
| #34 · `content/pageProcessor.ts:309–310` and `content/chunkBudget.ts:10–27,62–71` transfer a reservation once within the same budget | S2764, prepare and store one chunk, then repeat. A mock provider supplies an uncharged vector. | Retain the consumed reservation and the second store resolved. Separately omit the store vector debit and the counter was 933 instead of 940. |
| #34 · `content/chunkBudget.ts:17–18` charges growth | S2811, grow the prepared text by eight bytes with seven remaining | Omit the difference charge. Storage resolved despite the limit. |
| #34 · `vector/store/chunks.ts:42,77` checks raw writes without the integration service | S2792, two rows under one slot on each API | Remove the upsert or replacement debit separately. The corresponding write resolved, expected `limit_exceeded`. The green tests require an empty physical table. |
| #35 · `vector/store/meta.ts:19,120` gates configuration before opening a pool | S2628, unknown document classification and retention enabled, ensure and clear separately | Remove each entry check independently. Native create ran once instead of zero times even though the later gate denied the write. |
| #35 · `vector/store/meta.ts:48` checks the connection before mutation | S2641, an already opened connection under an unknown input decision. Compare raw tables for the initial write and for a dimension change. | Omit the connection check. The empty metadata table gained two entries. In the seeded case the document and both chunks disappeared. |
| #35 · `vector/store/meta.ts:129` rechecks clear after asynchronous acquisition | S2671, change the decision after entering clear | Omit the second check. Clear resolved instead of rejecting with `disclosure_denied`. |
| #36 · `vector/store/chunks.ts:46–63` collects owners by ID in the write transaction and invalidates their decisions and every supplied URL after commit | S2683, known owners at positions 1 and 101, one target and one unrelated eligible URL. Verify all 101 physical replacements. | Remove ID owner collection and similarity returned “replacement” with score 1 instead of []. Check only the first batch and the second owner stayed eligible. Omit supplied URLs and the target stayed eligible. Expected decision vector [false,false,false,true]. |
| #37 · `scripts/test-db-worker.mjs:32` uses the invocation database helper | C212, real thread and process runs, seeded configured table containing 77, reopen from a fresh process | Call main directly. Both independent reads returned [] instead of [{n:77}]. The green cases see only 42 in the smoke run and no leftover private directory. |
| #38 · `security/fetchGuard.ts:245` consumes the claim synchronously | S2538 replay, two identical main-frame requests dispatched before either lane runs, with spare capacity | Remove consumption. Pages used fell from two to one while goto was still pending. |
| #38 · `security/fetchGuard.ts:244` requires the main frame | S2538 subframe, identical URL, first route during goto, only parentFrame differs | Remove frame matching. Pages used fell from two to one. |
| #38 · `security/fetchGuard.ts:243` requires the expected URL | S2538 different URL, main frame and first route during goto | Remove URL matching. Pages used fell from two to one. |
| #38 · `vector/providers/httpEmbeddingProvider.ts:91` subtracts completed inputs | S2486, batch size one, one query followed by one chunk. Both POSTs succeed with spare slots. | Omit the subtraction. Embedding inputs remained two but queries rose from one to two. |

The existing batch SQL mock in `test/unit/core/vector/store/chunks.batch.test.ts:9` now returns an empty result for the ownership SELECT. Its original write assertions are unchanged. The navigation fixture gained a frame parameter for pending requests. The prior post-goto replay test is still present. No pre-existing test was wrong or removed.

## Verification

- `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` all exited 0. Both TypeScript checks passed. The copied database worker matched the source byte for byte.
- `npm test -- --runInBand` ran on its own in 297.138 s. **58 suites passed, one skipped, 59 total. 767 tests passed, 37 skipped, 804 total. Zero snapshots and zero failures.**
- The earlier `--runInBand --no-cache` run overlapped mutation jobs. It had 57 suites passed, one skipped and one failed, with 766 tests passed, 37 skipped and one failed. The paused multi-query dimension change in thread mode reached the page deadline and returned `timeout` where `readFromPage.test.ts:465` expects `internal_error`. The standalone rerun passed the same assertion. No deadline or test changed between runs.
- The round 4 table covers 37 distinct single-control changes with 43 observed failures across 33 different test titles. This includes the retry debit and two startup cancellation controls shared with [the previous table](i1a-round3.md#exact-mutation-results). The full earlier table also ran, with all 34 changes detected and the same 41 distinct failing titles. The combined set contains **68 distinct mutations, all detected**. I used in-band Jest with isolated compilation for targeted runs and the repository configuration for full runs.
- The earlier script-scope mutation now fails earlier. Removing the enclosing call from the extraction script leaves no budget when chunking starts. C130 observed zero POSTs against two expected. The separate positive case still observes all three authorized POSTs.

## Cached retrieval latency

**Fail.** The median increase of **+22.0394%** exceeds 15% and is 0.7222 percentage points above the upper end of the signed control spread **−11.7407% to +21.3172%**. The control median is +7.8196%. The small margin above the observed noise range limits confidence in the size of the change. The gate remains open.

The [frozen protocol](i1a-offline.md) and runner were committed at `bc64723` before the run. In the comparison A is `2f3f6a8` and B is `bc64723`. In the control both labels use `bc64723`. The runner alternates order independently in each series and always computes B relative to A. All p95 values are milliseconds.

| Pair | Order in each series | Baseline p95 | Candidate p95 | Change | Control A p95 | Control B p95 | Control change |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | A → B | 0.294007 | 0.370718 | +26.0916% | 0.360217 | 0.317925 | -11.7407% |
| 2 | B → A | 0.283215 | 0.345634 | +22.0394% | 0.345343 | 0.413302 | +19.6787% |
| 3 | A → B | 0.278257 | 0.316758 | +13.8365% | 0.348842 | 0.354093 | +1.5053% |
| 4 | B → A | 0.298091 | 0.331925 | +11.3502% | 0.317050 | 0.341842 | +7.8196% |
| 5 | A → B | 0.281757 | 0.353801 | +25.5696% | 0.336592 | 0.408344 | +21.3172% |

I ran `node test/performance/i1a-offline.mjs` with Node 26.12.1 after Jest and mutation jobs stopped. CPU capacity was shared. The command exited 1 on latency. I verified the [raw calls](i1a-round4-timings.json) independently, including 20 distinct process IDs, variant labels, order, 1,000 measured calls per process after 200 warmups, all 20 p95 values from sorted observation 950, and every signed delta. No timings were discarded. Every process completed all 12 scenarios in 12 first-pass calls, preserved literal offset 33, and passed the non-latency checks. The largest candidate metadata estimate was 49 tokens.

## Remaining work

All nine blocker reproductions have regression coverage. The failed latency gate precludes a readiness claim. Majors #39–42 were not worked. Live browser runs remain opt-in. The navigation cases use controlled browser routes with real local HTTP. The existing untracked `core` was left alone. No push was made.

## Changes since 3e939ef

The following log and diffstat cover the implementation, tests, protocol and raw data before the report-only commit.

```text
8a48e18 fix(retrieval): flag rejected batch entries for warning and lexical fallback (#33)
4bfaa55 fix(embedding): validate and debit each submitted query prefix at the provider (#2, #38)
8ad72bb fix(browser): charge the owning acquisition and isolate pending navigation checks (#32, #38)
b22182c fix(store): retire failed worker startup and drain cancelled inline opens (#4)
60eb901 fix(store): gate configuration writes and destructive resets on retention (#35)
f89bb07 fix(store): invalidate all previous chunk owners as well as submitted URLs (#36)
8a2e05d fix(scripts): isolate worker smoke tables in invocation databases (#37)
8544a4e test(store): observe closure at return independently of fixture teardown (#4)
37f2bea fix(storage): account for chunk count, UTF-8 content and vectors once through persistence (#34)
bc64723 test(performance): freeze v5.2 alternating pairs, fresh processes, raw samples and control spread
8b7ff19 test(performance): retain all comparison and control samples for bc64723

 scripts/run-extract-content.mjs                    |   6 +-
 scripts/test-db-worker.mjs                         |   3 +-
 src/core/content/chunkBudget.ts                    |  71 ++++
 src/core/content/pageProcessor.ts                  |   8 +-
 src/core/security/fetchGuard.ts                    |   7 +-
 src/core/similarity/similaritySearchManager.ts     |   1 +
 src/core/vector/embeddingIntegrationService.ts     |  17 +-
 src/core/vector/embeddingProvider.ts               |   2 +-
 src/core/vector/providers/httpEmbeddingProvider.ts |  15 +-
 src/core/vector/store/chunks.ts                    |  22 +-
 src/core/vector/store/connection.ts                |  10 +-
 src/core/vector/store/meta.ts                      |   6 +-
 src/core/vector/store/pool.ts                      |  18 +-
 src/core/vector/store/worker/db-client.ts          |   7 +-
 src/handlers/readFromPage.ts                       |   6 +-
 test/fixtures/scriptPage.mjs                       |  25 +-
 test/integration/compiledI1a.test.ts               |  80 ++++
 test/integration/securityI1a.test.ts               | 418 ++++++++++++++++++++-
 test/performance/i1a-offline.md                    |   7 +-
 test/performance/i1a-offline.mjs                   |  95 +++--
 test/performance/i1a-round4-timings.json           |   1 +
 test/unit/core/vector/store/chunks.batch.test.ts   |   1 +
 22 files changed, 743 insertions(+), 83 deletions(-)
```
