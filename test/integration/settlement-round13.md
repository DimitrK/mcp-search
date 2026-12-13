# Settlement controls, round 13

Branch `feat/security-i1a`, base `0002ad6`, design v5.5 §§8.7.1, 9 and 9.1.

## Regression record

Each control was exercised before changing its implementation. The [contract suite](settlementContract.test.ts) retains the original 44 cases. It adds 33 cases, including 29 tagged with the new finding numbers. The [mutation runner](../../scripts/check-settlement-mutations.mjs) can independently replay those 29 against the original production modules with `node scripts/check-settlement-mutations.mjs --round13-baseline`. The transformer reads the base revision with `git show` and leaves the working files alone.

```
Round 13 controls 26 failed 3 passed
```

All 13 findings reproduced. The three passing controls were the transient lock case before restoring shared transport slots, the already charged single mixed POST, and the ASCII tie. After restoring transport slots, the transient case also failed until cancellation released the active slot.

| Finding and test | Failure before repair | Control and observed result | Mutation |
| --- | --- | --- | --- |
| [#74](settlementContract.test.ts#L293) | No degradation warning on an unconfigured 304 in inline, thread and process modes. | The handler checks ranking authority before creating the manager. Both orders give the lexical hit 0.5. An absent term carries lexical method, `not_attempted` and `embedding_unavailable`, with no claim of absence and no POST. | Ignore the absent configuration. |
| [#75](settlementContract.test.ts#L322) | Three concurrent direct searches reached three active transports under both limits. | Transport acquisition checks enclosing budgets. The measured peaks and submission counts are one and two. | Skip the parent transport slot for allowances. |
| [#76](settlementContract.test.ts#L351) | The second retained fetch never started. With transport enforcement restored, the transient sibling hit `limit_exceeded`. | Abort releases URL ownership and active transport once. Both orders start at 0 and 450 ms with a 400 ms release. | Remove each abort release independently. |
| [#77](settlementContract.test.ts#L399) | A shared document request followed by cleanup lost the entire call. | Page work uses the page's actual submission debit and expires before the lexical reserve. The request starts with one paid input. Both lexical entries publish before 1,000 ms and the root drain ends by the deadline. | Await shared cleanup in the page. |
| [#78](settlementContract.test.ts#L456) | Web, provider and manager rejected two occurrences before spending the one available submission. | Shape validation checks the hard request count. Settlement funds `needle` in either order. The other position has a limit error or an undefined direct attempt. | Reject batches above the reduced query count. |
| [#79](settlementContract.test.ts#L496) | A failed shared document vector left two lexical results with zero paid queries. | Each direct lexical fallback pays once. Mixed submissions remain paid. An already submitted web provider query is not charged a second time for lexical fallback. | Skip the unpaid lexical debit. |
| [#80](settlementContract.test.ts#L514) | Three CJK responses serialized to 24,943 bytes. Escaped quotes cost 4,241 estimated tokens. Oversized provider fields could discard the response. | The allocator subtracts serialized fields, warning and truncation reserves, and charges escaped UTF-16 units and UTF-8 bytes. The three fixtures fit 24,576 bytes and 2,000 tokens. [Optional fields](settlementContract.test.ts#L725) yield first. Oversized mandatory provider fields truncate only that entry. | Pass the full ceilings to the allocator or bypass web allocation. |
| [#81](settlementContract.test.ts#L553) | Direct usage was 13,514 bytes and web usage was 4,976. | Billing follows allocation. Direct usage is 4,500 cached bytes + 14 vector bytes + 3,200 delivered bytes = 7,714. Web usage is 163 provider bytes + 13 vector bytes + 3,200 delivered bytes = 3,376. | Bill the original chunks. |
| [#82](settlementContract.test.ts#L581) | Losing a sibling moved 400 or 2,800 characters to 3,200. The same transfer occurred in a [continuation](settlementContract.test.ts#L690). | Delivered text stays fixed through either failure and both orders. Live requests use stable admission rank for the source surplus because the other query may never return a score. Eligible chunks compete by score within the grant. Continuations have scores at admission and reserve the surplus by score. | Remove the grant, reassign it on failure, or disregard continuation ownership. |
| [#83](settlementContract.test.ts#L617) | Locale collation tied the two spellings and reversal moved the 2,800-character portion. | Query and source ties use code-unit order. Decomposed `e\u0301` precedes `é` in both orders. | Restore locale comparison. |
| [#84](settlementContract.test.ts#L631) | After 800 ms of page work, increasing the deadline from 1,069 to 1,070 ms enabled ranking and emptied the lexical results. | Hold eligible lexical text during vector work and release it before billing. At 1,069, 1,070 and 1,500 ms both orders deliver both 14-byte entries with 35 text bytes used and two paid queries. | Remove the child's reservation. |
| [#85](settlementContract.test.ts#L667) | Sorted crawl reported 137, 113 and 90 out of 100. | Visit position gives progress 0, 20, 43, 67, 100 while item placement still uses provider index. | Report progress from the original index. |
| [#86](settlementContract.test.ts#L535) | Two attempts had only one budget position. | The position array has length two. The unfunded occurrence has no owner and the funded occurrence has the child with one paid query in both orders. | Compact budgets back to issued slots. |

## Previously surviving changes

The review groups handler ownership and web allocation together. They are exercised separately.

| Clause | Mutation | Discriminating assertion |
| --- | --- | --- |
| 1 | Give a surviving result the failed sibling's grant. | [Direct](settlementContract.test.ts#L581) compares the whole surviving entry to its control. [Web](settlementContract.test.ts#L598) compares delivered escaped text lengths. |
| 2 | Acquire the parent page slot alone, without changing cleanup. | [Both page-scoped children](settlementContract.test.ts#L387) must return their values while the enclosing page owns its slot. |
| 3 | Apply `% 100` to later partial windows. | [Later durations](settlementContract.test.ts#L656) must be exactly 99, 100, 107, 170 ms in both orders. |
| 4 | Drop the query comparison from tied evidence. | [Equal-score rows](settlementContract.test.ts#L617) keep the same 2,800 and 400 character owners in both orders. |
| 7 | Construct new owners after ranking. | [With both submissions spent](settlementContract.test.ts#L680), each 420-byte result must retain its hybrid class, empty output and `limit_exceeded` note. |
| §9 | Omit web evidence allocation. | [The actual handler string](settlementContract.test.ts#L514) must satisfy both ceilings and mark every shortened item. |
| 9 | Reject two requested entries at a one-query limit. | [Each entry point](settlementContract.test.ts#L456) must settle the funded position and spend exactly one submission. |

## Fresh replay and replacement assertions

The reversed fresh request originally sent `v1`. The [C7 replay](settlementContract.test.ts#L970) now passes `forceRefresh: true` for both fresh orders and checks the fetch options and resolved status for each request.

| Route | needle, sibling | sibling, needle |
| --- | --- | --- |
| Fresh retained | No ETag, HTTP 200 | No ETag, HTTP 200 |
| Retained revalidation | ETag v1, HTTP 304 | ETag v1, HTTP 304 |
| Transient | No ETag, HTTP 200 | No ETag, HTTP 200 |

Each call starts with three submissions spent and ends at four. The response follows input order. The funded `needle` remains hybrid with score 1. The other occurrence remains `not_attempted`.

The available Astra review file contained the questions, without the completed ruling. Verbatim equivalence could not be verified. The [eight 304 seeds](retrievalContract.test.ts#L573) now supply the configured model and dimension 2, preserving their score, warning, permutation and byte assertions. Unconfigured writes have separate coverage under #74 and #63. The [five batch tests](../unit/core/vector/store/chunks.batch.test.ts) check six bindings per row, normalized FLOAT arrays, a null zero placeholder, 600 and 300 parameters, and section paths at indices 2 and 8. The [150-row DuckDB test](settlementContract.test.ts#L885) is unchanged.

## Mutation replay

All 34 isolated changes triggered assertion failures. The runner requires a matching mutation site and a failed Jest assertion for each change. Each row counts cases in the targeted subset. The first 13 rows retain the round 12 checks.

| Runner ID | Change | Failed | Passed |
| --- | --- | ---: | ---: |
| C1 | Give every occurrence the entire work pool | 1 | 0 |
| C2 #69 | Reacquire parent slots and drain inside the page | 1 | 0 |
| C2 #70 | Await page cleanup inside direct ranking | 1 | 0 |
| C3 #72 | Remove the small provider allocation preference | 1 | 0 |
| C3 time | Replace early window durations with a remainder | 1 | 0 |
| C4 | Select links by provider order | 1 | 0 |
| C5 | Discard the accepted warning | 1 | 0 |
| C6 #56 | Perturb the first bound FLOAT component | 2 | 1 |
| C6 #63 | Authorize unconfigured ranking by width | 7 | 0 |
| C7 #71 | Give the last submission to the first position | 7 | 4 |
| C8 | Return the previous cursor offset | 1 | 0 |
| C9 #65 | Check funded instead of requested count | 1 | 0 |
| §9 | Delete the preference pass | 1 | 1 |
| C2 page slot alone | Reacquire the parent page slot alone | 1 | 0 |
| C3 later partial | Reduce later partial windows modulo 100 | 1 | 0 |
| C4 query tie | Drop the evidence query tie-break | 2 | 0 |
| C7 reconstructed | Reconstruct output owners after ranking | 1 | 0 |
| §9 web bypass | Bypass handler evidence allocation | 3 | 0 |
| C6 #74 | Treat unconfigured 304 as rankable | 3 | 0 |
| C2 #75 | Bypass enclosing transport admission | 2 | 0 |
| C2 #76 lock | Retain the URL lock through cleanup | 1 | 1 |
| C2 #76 transport | Retain the active transport through cleanup | 2 | 0 |
| C2 #77 | Drain the shared document stage inside the page | 1 | 0 |
| C9 #78 | Reject two requests at a reduced limit of one | 1 | 0 |
| C7 #79 | Skip lexical charging after a failed embedding | 1 | 1 |
| §9 #80 | Ignore framing when allocating evidence | 3 | 0 |
| C7 #81 | Bill pre-allocation text | 1 | 0 |
| C1 #82 | Remove the live occurrence's source grant | 2 | 1 |
| C1 continuation #82 | Ignore reserved continuation shares | 1 | 0 |
| C4 #83 | Use locale collation | 1 | 1 |
| C1 transfer #82 | Transfer a failed occurrence's share to a survivor | 3 | 0 |
| C3 #84 | Let semantic work spend the lexical reserve | 1 | 0 |
| C5 #85 | Report progress using the item index | 1 | 0 |
| C7 #86 | Compact the budget array | 1 | 0 |

## Verification

The following commands ran in the worktree.

```sh
npm run format:check
npm run lint
npm run typecheck
npm run build
node_modules/.bin/jest --runInBand --silent
node scripts/check-settlement-mutations.mjs --round13-baseline
node scripts/check-settlement-mutations.mjs
```

Formatting, lint, type checking and build passed. All 77 contract cases passed, including the 150-row binding check. The separate 2,048-case permutation test also passed. Jest reported the following totals.

```
Test Suites: 1 failed, 1 skipped, 61 passed, 62 of 63 total
Tests:       1 failed, 37 skipped, 1025 passed, 1063 total
Snapshots:   0 total
Time:        511.392 s
```

The only failure is [round direct similarity validates the whole batch and shares embedding inputs](securityI1a.test.ts#L1186). This unchanged test requires `searchMultiple(['a', 'b'], url, 1)` to reject the whole request under `MAX_QUERIES=1`. That contradicts #78. Its fixture has no admitted index, so the public Map resolves with two empty lists. The new manager test uses an admitted index and checks the exact attempted and unfunded positions, score and debit. The failed assertion stops execution of the later assertions in that test.

Local logs are `.r13-final-checks.log`, `.r13-final-jest.log`, `.r13-final-baseline.log` and `.r13-final-mutants.log`. No latency run was performed.

## Diff since `0002ad6`

The production and test changes have the following diffstat. This new report is counted separately.

```
 scripts/check-settlement-mutations.mjs           | 156 ++++++-
 src/core/security/budget.ts                      |  90 ++++-
 src/core/similarity/evidence.ts                  | 126 +++++-
 src/core/similarity/retrieval.ts                 |  22 +-
 src/core/similarity/similaritySearchManager.ts   |   2 +-
 src/handlers/readFromPage.ts                     | 116 ++++--
 src/handlers/webSearch.ts                        |  47 ++-
 test/integration/retrievalContract.test.ts       |   5 +-
 test/integration/settlementContract.test.ts      | 495 ++++++++++++++++++++++-
 test/unit/core/vector/store/chunks.batch.test.ts |  45 +--
 10 files changed, 992 insertions(+), 112 deletions(-)
```
