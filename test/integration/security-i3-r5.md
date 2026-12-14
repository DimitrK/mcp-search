# I3 round five

I started from `18d3105` on `feat/security-i3`. The [contract](../../src/mcp/results/contract.ts) matches `073e449` byte for byte. Its Git blob is `4d3402305d4c9d02179865ee1bdcd81a394a6f23`.

## Publication and replay

I ran the [regressions](inboundObservation.test.ts) on the original production files and again after the fixes. Seven new cases failed before the changes. Both new watchdog cases already passed on production code. The original 24 cases passed in that run.

| Case | Before | After |
| --- | --- | --- |
| Six Google sources at 1,024 envelope bytes, flagged source last | The five-source lookup returned s1–s5. The six-source plan missed. | The original object, a pre-publication clone and the five-source reconstruction all return the **same frozen observation**. |
| Removed source first or in the middle | The original plan missed after s1 or s3 was removed. | Both cases return the same observation through all three lookups. |
| Reverse only the properties of coverage | An equivalent explicit inspection missed. | It matches before republication. A change to 777,777 µs refreshes the same entry and a fresh clone sees that timing. |
| Reorder properties of source records, coverage, errors and findings | The equivalent lookup missed. | It matches. Reversing either finding array or the source array still misses. |
| Inspect “initial extraction” and supply that inspection for “other extraction” on s1 | The publisher accepted the old inspection. | Publication raises `inspection_failed` before recording or metering. The matching inspection publishes complete without another scan. |
| Same visible text with a changed full extraction | A changed hidden field inherited the earlier report. | A different hidden field, regrouped text or changed metadata each cause rejection. A matching extraction retains a finding beyond the visible window. |

In each removal case the flagged item is last in the query, so direct admission removes it first. Its position in the **source array** varies independently. Each test then publishes the same six-source input at 4,096 bytes. Both objects retain their own five- and six-report observations, the reduced reconstruction still resolves, and a fresh six-source reconstruction is ambiguous. Changing only the dropped text also invalidates the original input match.

[Replay](../../src/core/security/inbound/coverage.ts) stores original and admitted identities together in one slot. Both contain the ordered sources and their field fingerprints, plus the corresponding inspection facts. One publication accounts for the admitted sources once. Refresh and eviction affect both identities together. The bounded window still holds 1,024 entries.

Object keys are sorted recursively before hashing, including nested coverage, public and private findings, and source errors. **Source order, finding order, field order, field boundaries and modality remain significant.** Fingerprints include the source ID and length-delimited UTF-16LE fields. Elapsed time stays out of the identity.

The [publisher](../../src/mcp/results/publish.ts) rejects a mismatched inspection. Direct inputs use the extraction associated with the payload, falling back to the original payload fields. [Page selection](../../src/mcp/results/pages.ts) and [search](../../src/handlers/webSearch.ts) inspect before clipping. They associate the original and selected fingerprints with the projected payload in a process-local weak map. The publisher checks both, so a valid window can omit inspected text. A separate regression edits a selected snippet and verifies rejection. Continuations reuse the inspection stored in the authenticated snapshot.

## Watchdog and allocation

The production test observes the first real VM call through a call-through spy. It asserts the exact timeout, stalls the first text scan synchronously for 165 ms, and requires failed text, an unknown decision, complete metadata and a complete second source. A separate controlled clock leaves 86 ms on the call and checks that the VM receives 36 ms after the 50 ms delivery reserve.

The [allocation helper](../unit/handlers/searchAllocation.test.ts) now intercepts only [inbound batches](../../src/core/security/inbound/watchdog.ts) requesting 100 ms. It allows those batches 1,000 ms for scheduling pauses, preserves shorter budgets and restores both spies in a finally block. Both provider-order checks share a typed helper. The deadline regressions run outside this override.

I also ran a local 5408/23 probe through the real search handler. I stalled the first text call for the chosen source for 165 ms. In the shuffled order s1 starts after s3. Every reply was 8,000 bytes. I compared the complete serialized responses within each pair.

| Condition | Text coverage | Envelope tokens | Reference lengths in UTF-16 units |
| --- | --- | ---: | --- |
| Clean, both orders | Complete | 113 | 2, 208, 212, 2, 2, 2, 207 |
| s1 interrupted, both orders | Failed on s1 | 283 | 2, 77, 81, 2, 76 |
| Excluded s3 interrupted | Failed on s3 | 113 | 2, 208, 212, 2, 2, 2, 207 |
| s1 stalled inside the allocation helper, both orders | Complete | 113 | 2, 208, 212, 2, 2, 2, 207 |

The two s1 interruptions matched byte for byte. The excluded-source reply matched the clean reply. The helper also allowed the stall to complete, reproducing why a separate production regression is necessary. The tracked 5408/23 URL exception still checks partial metadata independently.

## Isolation and verification

[Jest setup](../../test/databaseSetup.mjs) creates a fresh temporary directory for each invocation. [Suite setup](../setup.ts) assigns a worker-specific database path under it. [Teardown](../../test/databaseTeardown.mjs) removes the run directory. Two concurrent serial invocations of `embeddingIntegration.test.ts` passed **4/4 each**, including setup and teardown. No common test database was cleared.

I previewed both merge directions against `489ebec`. The unmodified `18d3105` gave the review's tree `88ef13ec2e8424d88a3c18b52109bd12cfc0f2d0`. An intermediate patch overlapped the other branch's terminal and ranked read selection. I centralized the page publication step so both directions merge cleanly again. A Git archive of the combined tree passed **433/433** with the existing dependencies and isolated TypeScript transpilation. The four inbound suites accounted for 106 passes. Settlement contract, grant boundaries, paid prefixes and owner prefixes accounted for 159, 24, 56 and 88 respectively. The combined contract also matched.

Disabling mandatory reservation by returning the uninspected source list from `mandatory` failed **13/106** tests. The ten original failures were the four byte ceilings, expanded search reservation, the separate 5,046-byte case, retrieval selection, the continuation and both mixed-owner cases. The three additional failures were the new six-to-five admissions.

## Reconciling mutation counts

I repeated the four edits on the starting revision with all 91 original tests and added failure-name logging to the [runner](../../scripts/check-inbound-mutations.mjs). I then compared the names with the expanded control of 101 tests. The runner counts test cases whose failure message contains `expect(`. It records other failures separately. The five additional handler-source tests run in the inbound family, outside this runner.

| Edit | Round four report | Review | Fresh 91-test baseline | Round five, 101 tests |
| --- | ---: | ---: | ---: | ---: |
| `auto-flush` | 3 | 1 | 1 | 1 |
| `literal-context` | 4 | 3 | 3 | 3 |
| `delivery-copy` | 36 | 37 | 36 | 40 |
| `identity-coverage` | 3 | 2 | 3 | 3 |

- **Auto-flush.** Only the 256-publication batching test failed in both fresh runs. The round-four log names the corpus token test first, and its own isolated recheck found just one failure. I could not reproduce those two additional failures.
- **Literal context.** The three failures were the client coordinate check, full literal inspection before selection and the literal/screenshot decision test. The earlier summary names only the first failed case. It does not identify a fourth.
- **Delivery copy.** All 36 baseline failures recur. Validating supplied inspections during replay adds both forward and reverse replay checks plus the two new property-order checks. The edit also causes the equal-coverage variants case to throw before its next expectation, for 41 failures and 40 counted cases. I could not identify the review's extra baseline case from its first-failure-only log.
- **Identity coverage.** Both historical logs report three failures. The review counted two with the expectation marker. The fresh runs counted both replay orders and the ambiguous-clone test. The review recorded a separate 45 ms call timeout in the latter test under an unrelated edit. Its mutation summary does not establish which failure lacked the marker or why.

The historical summaries do not preserve enough detail to attribute every extra failure to a particular cause. No per-edit threshold or test was changed to obtain these counts.

## Mutation results

The runner exited 0. Its control passed **101/101**. All **110/110** edits caused failed expectations and **61/61** named edits failed their target cases. Each run contained 101 tests. The original 103 include all 20 public coordinate edits. The seven additions gave the following results.

| Edit | Failed expectations | Target |
| --- | ---: | --- |
| Drop original admission binding | 3 | Source removed last |
| Drop reduced admission binding | 3 | Source removed first |
| Serialize inspection facts in insertion order | 2 | Reordered coverage |
| Remove publication check | 3 | Same ID with different text |
| Ignore projected bytes | 1 | Edited selected snippet |
| Change 100 ms to 50 ms | 1 | Exact production timeout |
| Change 100 ms to 150 ms | 1 | Exact production timeout |

The original 520 ms test passed under both 50 and 150 ms edits. The new 165 ms stall alone would also be interrupted at either value. Checking the actual VM argument distinguishes all three settings without making a wall-clock duration assertion.

## Comparison with the review

| Claim | What I could reproduce |
| --- | --- |
| Original, equivalent and mismatched plans | All three failures reproduced on the starting revision. The tracked cases above now pass. |
| Replay table | I loaded the publisher and coverage files from each historical revision through the Jest transformer. The 32 cells for `24d6543` and 32 for `18d3105` matched all 64 reported decisions. Round five retained all 32 current results. The scanner spy saw no calls during these lookups. |
| Coordinate edits and mutation totals | All 20 coordinate edits and the original 103 edits were caught again. I reproduced the review's first two disputed counts on the original control. The other two counts and the limits on attribution are detailed above. |
| Reservation, 5408/23 and the widened helper | The same ten prior tests failed without reservation. The interruption costs, lengths, equal-coverage byte comparisons and helper behavior reproduced. Exact historical timings and the trigger of the original intermittent run remain unconfirmed. |
| Database and settlement | The isolated embedding suites passed concurrently. I did not establish the underlying cause of the earlier shared-directory failure. I did not reproduce the earlier 120-second settlement timeout. |
| Integration | Both directions merged without conflicts. The combined archive passed the original focused suites with the new cases included. |

I did not repeat the historical twenty-run allocation series, external pricing fixtures, unrelated cleanup, inspector and retry mutations, or older integration previews. I made no changes in another worktree. No rebase, push, dependency addition or latency benchmark was performed.

## Full serial suite and commands

The final run on Node 26.12.1 exited 0. **79 suites passed, one was skipped. 1,836 tests passed, 37 were skipped and none failed.** The 1,873 test entries include every prior name, occurrence and status in the round-four serial JSON, plus ten new passes. All 321 allocation cases, 159 settlement-contract cases, 74 cursor cases, 106 inbound cases and four embedding tests passed.

An initial attempt found a duplicate test type alias. I removed the duplicate and reused the existing type. The first completed run, during concurrent verification, had 1,835 passes and one failure at `securityI1a.test.ts:877`. The 30 ms worker transaction expired before the callback had set `resume`. That case passed on the next attempt, which I stopped after the 30 ms browser test failed at line 974 with zero close calls. I paused the mutation runner between edits while the fresh serial run executed that suite. Both tests passed. These results establish that the failures did not persist. They do not establish the precise cause of either scheduling difference. No timeout or selection changed.

I repeated the first 24 mutations after finalizing the page publication helper, along with the remaining three disputed edits. The 101-test control and all 27 checks passed again. A separate 1,000 ms edit reproduced the original blocking test failure and failed the new exact check too. It is outside the 110-edit total.

The build, type check, changed-file ESLint, Prettier, whitespace and contract comparisons passed. The main commands were run from the worktree root.

```sh
npm run build
npm run typecheck
taskset -c 4-7 npm test -- --runInBand --json --outputFile=test-results/r5/serial.json
node scripts/check-inbound-mutations.mjs
node scripts/check-inbound-mutations.mjs auto-flush literal-context delivery-copy identity-coverage
git show 073e449:src/mcp/results/contract.ts | cmp - src/mcp/results/contract.ts
git diff --check 18d3105
```

Local evidence in `test-results/r5/` includes `red.log`, `green.log`, `table.log`, `allocation.log`, `reservation.json`, `isolated-1.log`, `isolated-2.log`, `baseline.log`, `mutations.log`, `final-recheck.log`, `deadline1000.log`, `combined.json`, `serial-first.json`, `serial-second.log`, `serial.json` and `gates.log`. The first green log predates the additional edited-snippet test. The complete serial and combined results include it.
