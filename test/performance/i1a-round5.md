# I1a round 5 verification

Review base `aab236f`, candidate `1149863`, branch `feat/security-i1a`. The implementation follows v5.3 §8.7.1. Latency uses the unchanged v5.2 §11.1 runner.

## Blocker results

Paths below start in `src/`. S links to [securityI1a.test.ts](../integration/securityI1a.test.ts), R to [retrieval.test.ts](../unit/core/similarity/retrieval.test.ts), H to [httpEmbeddingProvider.test.ts](../unit/core/vector/providers/httpEmbeddingProvider.test.ts) and V to [duckdbVectorStore.crud.test.ts](../unit/core/vector/store/duckdbVectorStore.crud.test.ts). Numbers give lines in the candidate. The mutation IDs refer to the experiments below.

| Finding | Enforcement | Regression evidence | Mutations |
| --- | --- | --- | --- |
| #44 and #33, unusable vectors | `core/vector/validateVector.ts:5`, `core/vector/providers/httpEmbeddingProvider.ts:200`, `core/vector/embeddingIntegrationService.ts:88,139–147`, `core/vector/store/documents.ts:79`, `core/vector/store/chunks.ts:169`, `handlers/readFromPage.ts:179–183` | H41, V105, R87, S2939. Reject non-finite, zero-norm and wrong-size inputs before scoring. Check FLOAT representability. Read the stored dimension with the eligible document so an invalid first query on a 304 cannot establish it. | 1–4 |
| #43, sibling independence | `core/similarity/retrieval.ts:15–41`, `core/similarity/similaritySearchManager.ts:218,259`, `handlers/readFromPage.ts:181,327,352` | S2429, S2939, S3047, S3162. The retry fixture returns scores 1 and 0.5. Each route compares a successful sibling against the same query run alone. Duplicate strings have independent outcomes. A stalled first request with one slot still permits a second semantic POST. | 11–14 |
| #33, silent degradation | `core/similarity/retrieval.ts:46–98`, `handlers/readFromPage.ts:350–356`, `handlers/webSearch.ts:56,183,192,219` | R11–87, S2429, S2939, S3026. A rejected settlement has no semantic ranking. The full eligible chunk list supplies lexical candidates. Fallback warnings survive both enrichment formats. | 5–11, 15–16 |
| #35, public reset during direct transaction | `core/vector/store/pool.ts:150`, `core/vector/store/workerPool.ts:221`, `core/security/budget.ts:187` | S2861. Both metadata rows exist inside the transaction. Reset to another public generation, observe disclosure denial and zero rows after rollback in all three modes. The existing retention checks in `meta.ts` remain in place. | 17–18 |
| #4, late startup | `core/vector/store/worker/db-client.ts:350–361,384–391`, `core/vector/store/worker/db-worker.js:47–49`, `core/vector/store/pool.ts:274`, `core/security/budget.ts:158,252–256` | S2883, S2908. A 1.1 s startup delay crosses the 500 ms grace period. Thread ID is −1 at return. A real DuckDB handle delayed by 850 ms has closed once when nested cleanup returns its 700 ms failure. | 19–21 |
| #2, admitted embedding charges | `core/vector/providers/httpEmbeddingProvider.ts:153`, `core/security/policy.ts:264`, `core/security/fetchGuard.ts:102`, `core/security/budget.ts:61` | S2843. With one available slot and two concurrent calls, one POST spends one query and one input. Each retry re-enters admission. Parent and child counters change together. | 22 |
| Cached literal latency | `mcp/mcpServer.ts:107–118`, `core/security/budget.ts:321–355`, `handlers/readFromPage.ts:85,123`, `core/content/pageTextCache.ts:68`, `core/security/capabilities.ts:44` | S1003, S1701, S3074, S3126, S3143. Timer and listener counts are zero for the synchronous lookup. Tests check cancellation, both deadlines, exact costs, page limits and capability reuse and invalidation. | 23–28 |

## Retrieval decision table

[The shared resolver](../../src/core/similarity/retrieval.ts#L46) uses input positions. The indexed adapter keeps the direct Map API. The page handler uses its ordered settlements, including duplicate strings. Transient reads share document vectors and isolate multi-query POSTs. Single-query transient reads keep the mixed POST and its retry debit.

| Semantic result | Lexical result over eligible chunks | Outcome | Method and emitted evidence | Test |
| --- | --- | --- | --- | --- |
| Hit | Miss | `semantic_match` | `semantic`, scored results | R11, S2939 |
| Hit | Hit | `hybrid_match` | `hybrid`, semantic order and scores first, then unseen lexical IDs up to the limit | R19, S2939 |
| Unavailable or invalid | Hit | `lexical_match` | `lexical`, score 0.5, `embedding_unavailable` | R28, S2429, S2939 |
| Completed with no qualifying hit | Hit | `lexical_match` | `lexical`, score 0.5. The semantic path completed normally. | R37 |
| Miss | Miss | `no_match` | `hybrid`, empty results and query note | R45, S2939 |
| Unavailable | Miss | `no_match` | `lexical`, empty results, query note and fallback warning | R45, S3047 |
| Stopped before either path | Unrun | `not_attempted` | No method, empty results and `limit_exceeded` for refused admission | R62, S2939 |

- **Validity** is covered by R87, H41 and V105. S2939 covers fresh indexing, a confirmed conditional 304 and transient retrieval, including single and mixed queries.
- **Independence** is covered by S2429, S2939, S3047 and S3162. Earlier batches receive a share of the remaining semantic time, recalculated after each batch, with the original lexical reserve preserved. Removing this safeguard suppressed the second POST in both one-slot stall fixtures.
- **Warnings** are covered by S2429, S2939 and S3026. Item warnings and the request union survive minimal enrichment. Page-wide raw extraction warnings remain independent.
- **Absence** is covered by R70, S2939 and S3047. The aggregate note requires a nonempty list of completed two-path misses. A stopped query or lexical-only miss prevents that claim. If a submission fails but local ranking can run, the query is still attempted. Whole-call cancellation remains a timeout.

### Existing test adjustments

The previous V105 test, `similaritySearch executes select with VSS operator`, used an all-zero query to exercise successful cosine ranking. That fixture conflicts with §8.7.1. It now checks zero rejection and zero ranking statements, then runs a valid non-zero query and checks the original array assertion and exactly one ranking statement.

Three exact-output assertions in [readFromPage.test.ts](../unit/handlers/readFromPage.test.ts#L344) now include the required method, outcome, warnings and miss note. They cover trailing whitespace, the last matching fallback and the last empty fallback. All original query, chunk, score and read-count expectations remain. No test was deleted.

## Single-control mutations

I ran targeted in-band Jest selections against an isolated source copy with a separate edit per run. I restored the source after each edit. All 28 changes were detected, with 33 failed test executions across 29 distinct test names. Counts exclude repeated checks of the same control after the batching refactor.

| ID | Isolated change | Observed failure |
| ---: | --- | --- |
| 1 | Remove non-zero component check | H41 accepted [0,0] |
| 2 | Remove finite component check | H41 accepted NaN and infinity in separate cases |
| 3 | Remove dimension comparison | H41 accepted three components for a two-dimensional index |
| 4 | Skip raw query validation before SQL | V105 resolved to an empty list |
| 5 | Label a semantic-only hit as a miss | R11 outcome differed |
| 6 | Remove ID deduplication | R19 repeated a semantic chunk |
| 7 | Search only the first eligible chunk lexically | R28 and R37 lost the second lexical hit |
| 8 | Drop the completed miss note | R45 lost its per-query note |
| 9 | Label a stopped search as a miss | R62 lost the limit reason |
| 10 | Allow a lexical-only miss to establish absence | R70 reported absence |
| 11 | Convert rejected settlements to completed empty arrays | S2429 lost the fallback warning |
| 12 | Clear all indexed matches when any query fails | S2429 lost the first query's score of 1 |
| 13 | Throw on one failed settlement during transient retrieval | S2939 changed the successful sibling |
| 14 | Give an early batch the entire page allowance | Both S3162 runs omitted the later POST |
| 15 | Strip item warnings from minimal output | S3026 minimal lost the warning |
| 16 | Omit the response warning union | Both S3026 formats lost the warning |
| 17 | Skip generation check at inline commit | S2861 inline committed across reset |
| 18 | Skip generation check at worker commit | S2861 thread and process committed across reset |
| 19 | Use the ordinary timeout race for startup retirement | S2883 observed a live thread at return |
| 20 | Skip forced termination of a delayed pre-native worker | S2883 observed no termination request |
| 21 | Remove tracking of the non-interruptible native open | S2908 saw zero closes at return |
| 22 | Move the debit before acquiring the transport slot | S2843 counted two queries and two inputs for one POST |
| 23 | Disable synchronous lookup | S3074 saw timer allocation |
| 24 | Omit the cancellation check after synchronous work | S3074 returned a hit after cancellation |
| 25 | Ignore the call deadline | S3126 call returned a hit |
| 26 | Ignore the page deadline | S3126 page returned a hit |
| 27 | Omit the separately returned title charge | S1003 accepted one byte below the exact allowance |
| 28 | Always rebuild capabilities | S3143 lost identity reuse |

## Latency

The handler checks the parent signal and the earlier of the call and page deadlines around synchronous work, including serialization. The scan still checks periodically. A miss arms the remaining time. Calls with a progress subscriber use the asynchronous path. Snapshot eligibility, URL validation, refresh ordering, page and concurrency limits, and input and output charges remain active. Frozen title and metadata costs are computed at cache admission. Capability records are frozen and keyed by deployment, browser status and both relevant pins.

### Diagnostic CPU profiles

I ran Node 26.12.1's inspector separately from the benchmark. A temporary copy of the runner profiled the cached MCP loop at a requested 150 µs sampling interval, with the original 200 warmups and 12,000 measured iterations per variant. The profiler included the warmups. The table counts self-samples by Node module suffix, using every recorded sample as the denominator. The four groups are `abort_controller`, `event_target`, internal and public `timers`, and `async_hooks` plus `async_context_frame`. These shares describe where CPU samples landed. Only the frozen comparison determines the latency verdict.

| Revision | Abort | Events | Timers | Context | Combined / total | Share |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `2f3f6a8` | 42 | 5 | 223 | 10 | 280 / 9,917 | 2.823% |
| `aab236f` | 376 | 417 | 383 | 175 | 1,351 / 11,378 | 11.874% |
| `1149863` | 50 | 4 | 220 | 108 | 382 / 10,014 | 3.815% |

The review's independent diagnostic figures were 2.9% and 12.2% for baseline and the prior candidate. Disabling the synchronous lookup in S3074 brought back the two application timers at 45,000 and 20,000 ms.

### Frozen five-pair run

**INCONCLUSIVE** on this shared host. The median p95 change was **+0.4067%**, against the 15% gate. The identical-code control had median **-6.1379%** and spread **-14.9823% to +203.1047%**. Control pair 3 produced the upper extreme. Other work was active on the host for part of this run. All samples were retained. The previous run failed at +22.0394%, above its control maximum of +21.3172%. The release measurement on an idle host is still pending.

| Pair | Order | Baseline p95 ms | Candidate p95 ms | Change | Control A ms | Control B ms | Control change |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | AB | 0.357010 | 0.313259 | -12.2548% | 0.329009 | 0.279716 | -14.9823% |
| 2 | BA | 0.295466 | 0.291091 | -1.4807% | 0.308883 | 0.289924 | -6.1379% |
| 3 | AB | 0.287883 | 0.314425 | +9.2197% | 0.272424 | 0.825730 | +203.1047% |
| 4 | BA | 0.290508 | 0.311217 | +7.1285% | 0.294300 | 0.296925 | +0.8919% |
| 5 | AB | 0.286717 | 0.287883 | +0.4067% | 0.331342 | 0.305967 | -7.6583% |

The [raw observations](i1a-round5-timings.json) retain 20,000 measured calls in acquisition order. I independently checked 20 distinct processes, variant order, 1,000 observations after 200 warmups per process, all 20 p95 values from sorted observation 950, all signed deltas, the control spread and the verdict. Every process completed 12 tasks in 12 first-pass calls, preserved literal offset 33, and passed the non-latency checks. The largest metadata estimate was 49 tokens.

To repeat on Node 26.12.1 with the dependencies installed, run the [unchanged runner](i1a-offline.mjs) from the worktree root after other jobs stop. It reads baseline `2f3f6a8` from Git and the candidate from the working tree. A fresh output filename preserves the previous samples.

```sh
node test/performance/i1a-offline.mjs > /tmp/i1a-release-timings.json
```

## Verification and limits

- `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` exited 0. The emitted worker was byte-identical to the source.
- `npm test -- --runInBand --no-cache` exited 0 in 277.674 s. **59 suites passed, one skipped, 60 total. 801 tests passed, 37 skipped, 838 total. Zero failures and zero snapshots.**
- I discarded an earlier mixed-revision run. Six suites saw stale type information after I added the shared batch function during that run. It also exposed the obsolete zero-vector expectation described above. The clean run includes the corrected fixture and both one-slot stall regressions.

Startup cleanup can exceed the grace period when a native open cannot be interrupted. The timeout remains a failure and the caller waits for actual closure. This addresses delayed startup only. The pre-existing retirement policy for already-running blocked native statements is unchanged.

Majors 45–49 remain open. No live browser lane was enabled. The pre-existing untracked `core` was left alone. No push was made.

## Commits and diffstat

The following covers the implementation and tests since `aab236f`, before the report and timing data.

```text
45f5373 fix(embedding): charge query prefixes and inputs together on transport admission (#2)
b03b978 fix(store): pin deployment generation through commit in both transaction engines (#35)
510b493 fix(store): hold cancelled startup through physical thread exit and native close (#4)
f5f14cd fix(retrieval): resolve §8.7.1 by query position across indexed and transient reads (#33, #43, #44)
4d98c69 perf(find): check synchronous cache deadlines inline and reuse frozen response costs and capabilities
77eeb52 fix(retrieval): share remaining time across queued batches after a stalled embedding (#43)
1149863 test(vector): assert zero rejection before SQL and exercise VSS with a usable query (#44)

 src/core/content/pageTextCache.ts                  |   9 +-
 src/core/security/budget.ts                        |  97 +++++-
 src/core/security/capabilities.ts                  |  53 ++-
 src/core/security/fetchGuard.ts                    |   4 +-
 src/core/security/policy.ts                        |   8 +-
 src/core/similarity/retrieval.ts                   |  98 ++++++
 src/core/similarity/similaritySearchManager.ts     |  64 ++--
 src/core/vector/embeddingIntegrationService.ts     |  11 +-
 src/core/vector/embeddingProvider.ts               |   6 +-
 src/core/vector/providers/httpEmbeddingProvider.ts |  54 ++-
 src/core/vector/store/chunks.ts                    |   3 +
 src/core/vector/store/documents.ts                 |  17 +-
 src/core/vector/store/pool.ts                      |  16 +-
 src/core/vector/store/worker/db-client.ts          |  27 +-
 src/core/vector/store/worker/db-worker.js          |   4 +-
 src/core/vector/store/workerPool.ts                |   6 +-
 src/core/vector/validateVector.ts                  |  17 +
 src/handlers/readFromPage.ts                       | 243 +++++++-------
 src/handlers/webSearch.ts                          |  28 +-
 src/mcp/mcpServer.ts                               |  15 +-
 src/mcp/schemas.ts                                 |  11 +-
 test/fixtures/delayedOpeningWorker.mjs             |   4 +
 test/integration/securityI1a.test.ts               | 368 +++++++++++++++++++++
 test/unit/core/similarity/retrieval.test.ts        |  91 +++++
 .../vector/providers/httpEmbeddingProvider.test.ts |  17 +
 .../vector/store/duckdbVectorStore.crud.test.ts    |  17 +-
 test/unit/handlers/readFromPage.test.ts            |  19 +-
 27 files changed, 1074 insertions(+), 233 deletions(-)
```
