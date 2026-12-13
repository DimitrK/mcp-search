# Settlement contract replay, round 12

The first test commit, `ab2be0b`, has the production files from `1906dc3`. Before the rewrite, `node_modules/.bin/jest --runInBand test/integration/settlementContract.test.ts --silent` produced the following result.

```
Test Suites: 1 failed, 1 total
Tests:       19 failed, 9 passed, 28 total
Snapshots:   0 total
Time:        10.737 s
```

| Clause | Test names in settlementContract.test.ts | Failed / total |
| --- | --- | --- |
| 1 | fixed ownership survives unused and exhausted sibling allowances | 0 / 1 |
| 2 | expired crawl cannot retain the next page slot (#69), direct ranking publishes before cancellation drains (#70) | 2 / 2 |
| 3 | a new rate window never dilutes an existing share (#72) | 1 / 1 |
| 4 | link permutation cannot redirect a scarce page | 1 / 1 |
| 5 | direct completion notification cannot revoke accepted ranking, provider fields and fallback warnings survive later expiry | 1 / 2 |
| 6 | bound unit bytes and exact threshold 1, 0.8, 0.5 on fresh, 304 and transient (#56), insertion and ranking carry the vector outside SQL (#56), inline/thread/process unconfigured rows persist without ranking (#63), storage documentation names the installed format (#73) | 7 / 14 |
| 7 | fresh/304/transient last submission follows the same occurrence (#71) | 3 / 3 |
| 8 | continuation advances by delivered UTF-8 bytes or emits no cursor | 1 / 1 |
| 9 | one funded success cannot replace both occurrences with a limit error (#65) | 1 / 1 |
| §9 | rank after floors, cap duplicate sources and ignore display cost, short evidence is never padded and escaped text fits remaining capacity | 2 / 2 |

The baseline lacks a paged evidence allocator. The three tests of that interface failed at invocation. The other 16 failures were mismatches on existing paths. The original property tests were left intact. The separate Astra #63 correction in securityI1a.test.ts is outside these counts.

## Additional checks

The second test commit adds 16 cases. `node scripts/check-settlement-mutations.mjs --baseline` loads the relevant TypeScript production files from `1906dc3` during transformation. Five of the added checks failed and 11 passed. Combined with the initial run, the expanded suite has **24 baseline failures out of 44**.

| Clause | Additional test names | Additional failures / total | Combined failures / total |
| --- | --- | --- | --- |
| 6 | cosine is reported directly even when subtracting distance loses a bit (fresh, 304, transient), bound batches preserve zero-leading directions and nullable paths across row 100, a new unconfigured write revokes the previous model even at the same width and hash | 3 / 5 | 10 / 19 |
| 7 | direct ranking preserves the position of an unfunded occurrence, continuation charges the same last submission and returned text | 1 / 2 | 4 / 5 |
| 9 | configured 304 output shares seed 56, 59, 60, 61, 62, 543, 6001 and 20261213 (#65, #67) | 0 / 8 | 1 / 9 |
| §9 | direct 304 duplicates share one source cap and mark truncation | 1 / 1 | 3 / 3 |

## Ownership and publication

| Previous structure | Replacement and consequence |
| --- | --- |
| `admitQueries` filled the remaining slots in input order. | [Settlement](../../src/core/security/budget.ts#L444) selects funded occurrences by query and stable duplicate position. It maps them back to the requested order for delivery. |
| `settlementTime` returned a variable number of durations. `partitionQueries` used that number as a divisor. | The settlement issues a fixed set of allowances after common page costs. Its scheduler can change a time slice without changing the owner count. A zero-duration occurrence cannot subsidize its sibling. |
| Each child looked up live parent capacity and acquired the parent's page slot. | A child reads only its own allowance. Actual debits still propagate through enclosing budgets. The schedule bounds simultaneous queries and each child has its own single page slot. |
| `drainInParent` routed cleanup differently depending on page context. | [Timed work](../../src/core/security/budget.ts#L231) collects admitted releases at the call root. The wait is capped by the remaining deadline and the 700 ms grace period. Native startup retains its separate close barrier. |
| The page handler reconstructed output owners after a failed ranking. | The same settlement supplies the ranking and lexical budgets. Output failure uses the requested count and keeps the entry's class, method and warning. |
| Crawl selection walked links in provider order. Direct reads awaited the last progress notification. | Web enrichment selects links by stable key and writes back by index. Completed rankings and provider items survive a stalled notification or later crawl. |
| Vector writes and queries constructed SQL numbers. Replacement inferred ranking authority from width. | [Chunk storage](../../src/core/vector/store/chunks.ts) binds typed arrays in both adapters. Ranking requires a model configuration on the write. A table format marker alone carries no such authority. |

[Evidence allocation](../../src/core/similarity/evidence.ts) receives eligible text. It reserves up to 100 estimated tokens per successful occurrence before distributing the rest by score. Duplicate sources share the 800-token limit. Four UTF-16 units estimate one token, following the general chunker estimate. JSON escaping counts toward the byte allowance. The allocator tracks raw UTF-8 byte offsets separately and never splits a scalar. The I1a tool schema has no public paged cursor. These tests cover the internal continuation and evidence budget. Public cursor reconstruction, the full two-representation validator and envelope remain in I1b under §10.

## Numeric replay

| Document and query | Document FLOAT bytes (little endian) | Query FLOAT bytes (little endian) | Score and threshold result |
| --- | --- | --- | --- |
| `[5,7]` and itself | `07cc143fd650503f` | `07cc143fd650503f` | 1, match at 1 |
| `[4,3]` and `[1,0]` | `cdcc4c3f9a99193f` | `0000803f00000000` | 0.7999999928474427, miss at 0.8 |
| `[3,5,8]` and `[8,-3,5]` | `d0289b3eae4c013f16e14e3f` | `16e14e3fd0289bbeae4c013f` | 0.5, match at 0.5 |

The original persisted score of 0.4999999999999999 missed the threshold. Fresh, 304 and transient now agree. The additional pair `[1,2]` and `[-1,1]` exposed a second rounding issue. Subtracting distance from one produced 0.316227766016838. Reporting direct cosine gives 0.31622776601683794.

## Astra #63

The only edit to an existing test is the [assertion at line 2725](securityI1a.test.ts#L2725).

```ts
// Astra #63 ruling: the table marker certifies storage format only.
// An unconfigured replacement has no verified model for ranking.
expect(ranked).toEqual([]);
```

The surrounding document equality and reconfiguration assertions are unchanged.

## Mutation replay

`node scripts/check-settlement-mutations.mjs` ran 13 isolated mutations of the finished source. All 13 caused contract assertions to fail. The runner tests one relevant subset for each change and rejects compilation failures or an absent mutation site. The README check was run separately with the old marker temporarily restored and then reverted.

| Clause and finding | Baseline behavior | Behavior under the new contract | Mutation | Failed checks |
| --- | --- | --- | --- | ---: |
| 1 | Original equal partition passed this control. | Reverse input still gives the odd units to the same owner. Parent counters record spending. | Give each owner the entire total. | 1 |
| 2, #69 | The expired crawl held the parent page slot while its 400 ms cleanup ran. | At concurrency one and 3,000 ms, the first 1,350 ms slice can expire and the sibling still gets hybrid 1 in either order. | Share the page slot and drain inside the page again. | 1 |
| 2, #70 | A 400 ms release inside ranking caused a whole-call timeout. | Direct ranking returns hybrid 1 and a lexical fallback with its warning by the 1,000 ms deadline. | Await page-scoped releases during ranking. | 1 |
| 3, #72 | At 1,113 ms a second window reduced 700 bytes to two 350-byte shares. | The provider gets fixed 400 and 300 byte shares. The first 400-byte response survives from 1,112 through 3,000 ms. | Remove the small-pool preference. | 1 |
| 3, time | An extra rate window must never shrink earlier slices. | The sweep checks both share and slice. | Use the remainder of an interval for earlier slots. | 1 |
| 4 | Swapping links redirected the only page. | The same URL wins regardless of presentation order. | Walk links by position. | 1 |
| 5 | Direct completion progress could stall. Web warnings already survived the control. | A late crawl or notification cannot revoke accepted items and warnings. | Drop the warning when accepting a page. | 1 |
| 6, #56 | Both retained reads missed at 0.5. | All routes match at 0.5. | Move the first bound query component by one FLOAT step. | 2 |
| 6, #63 | A format marker and width gave an unconfigured replacement score 1. | The row persists but ranking returns an empty list in inline, thread and process modes. | Infer authority from width again. | 4 |
| 6, #73 | README documented `unit-v1`. | README identifies `unit-v2` and typed bindings. | Restore the previous marker and run the documentation test. | 1 |
| 7, #71 | The first input received the last submission on all three routes. | `needle` receives hybrid 1 and `sibling` receives `not_attempted` in either order. | Assign funding by input position. | 5 |
| 8 | The allocation interface was absent. | The offsets after π and 😀 are 2 and 6. An empty delivery has no cursor. | Reissue the previous offset. | 1 |
| 9, #65 | The only funded query could replace both entries with an error. | The ranked entry keeps its outcome and gets `limit_exceeded`. The unfunded entry stays `not_attempted`. | Check admitted count instead of requested count. | 1 |
| §9 | No score-based allocation at this boundary. | A 0.96 and 0.64 pair sharing a source gets 700 and 100 tokens. | Remove the preference pass. | 1 |

## Unchanged conflicting tests

- [Direct 304 output shares](retrievalContract.test.ts#L573) writes two vectors without `embeddingConfig`. All eight seeds expect the unconfigured sibling to score 1. With #63 enforced the eligible lexical hit scores 0.5. [Configured controls](settlementContract.test.ts#L432) use the same seeds, both orders, a successful and a failed sibling, and exact byte counters.
- [Chunk batch assertions](../unit/core/vector/store/chunks.batch.test.ts) require a vector literal or layout with five parameters per row. The cases are “single chunk creates simple INSERT”, “multiple chunks in single batch create multi-VALUES INSERT”, “large number of chunks triggers batching (150 chunks = 2 batch calls)”, “exactly 100 chunks creates single batch” and “handles null section_path correctly in batches”. Binding the embedding adds a sixth parameter. The [real DuckDB control](settlementContract.test.ts#L401) reads back 150 rows, including nullable paths and a vector whose first component is zero.

## Final checks

`npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` passed. The full command was `node_modules/.bin/jest --runInBand --silent`.

```
Test Suites: 2 failed, 1 skipped, 60 passed, 62 of 63 total
Tests:       13 failed, 37 skipped, 980 passed, 1030 total
Snapshots:   0 total
Time:        399.023 s
```

All 44 checks in [settlementContract.test.ts](settlementContract.test.ts) passed. Among the 2,088 original property cases, 2,080 passed, including all 2,048 generated settlements. The eight failing cases are the unchanged direct 304 cases above. The eight configured replays passed separately. The five other failures are the batch layout assertions. No other existing test was edited. No latency run was performed.
