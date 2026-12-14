# I3 round six

Starting revision `12a6cd8` on `feat/security-i3`. Changes are confined to tests, the mutation runner and this report. The contract blob remains `4d3402305d4c9d02179865ee1bdcd81a394a6f23`. The two handler conflicts still await the post-I2a rebase.

## Controlled clocks

The [worker and browser cases](securityI1a.test.ts) use Jest fake timers for both the monotonic clock and the timers that enforce deadlines. Each restores real time in a finally block.

- **cancelled worker transaction releases the lease while its callback remains pending** lets acquisition and BEGIN complete at virtual time zero. It checks that the callback has installed its resume function and the worker is still live. Advancing 30 ms must expire the call and retire the worker once. A second transaction must win the existing 300 ms race while the first callback remains blocked. The read variant shares the same test.
- **browser close is acknowledged beyond the former cleanup cutoff** checks that the delayed launch has started before advancing time. The 30 ms page deadline expires during a 650 ms launch. At 649 ms the call must still be pending with zero closes. At 650 ms it must reject with the timeout and have closed the browser exactly once.

The 45 ms skip and replay paths in [inbound observations](inboundObservation.test.ts) use a controlled clock too. They still exercise the 50 ms delivery reserve. Both real watchdog checks retain their original VM assertions. The VM prototype spy is active only inside the first inbound batch and restores on interruption. The allocation override stays at 1,000 ms for batches requesting exactly 100 ms.

## Tracked regressions and mutation evidence

- **rejected inspections preserve the empty and populated publication ledger** checks a stale inspection before any charge, then a successful publication with five distinct meter calls, exact result bytes, one recording and one aggregate. Changing hidden text, field grouping or metadata must leave every counter unchanged with no meter call, scan, recording or aggregate. The `rejection-ledger` edit charged one byte on rejection. Only this test failed.
- **same-cap replay refreshes both identities after removing source at index 0, 2 or 5** republishes at 1,152 envelope bytes. The two published objects, the pre-publication clone, a fresh clone and the five-source reconstruction must resolve to the same new frozen observation. Each publication contributes one aggregate with five sources and one positive. Skipping replacement of an existing reduced admission in `admission-refresh` failed exactly these three cases.

The [runner](../../scripts/check-inbound-mutations.mjs) prints a mutation ID and a JSON object per line. `failedCases` retains full assertion names. `timeoutCases` and `otherFailures` hold the remaining names separately. `kill` describes the named target when present. Only an assertion kill satisfies the gate. The control checks the presence of named targets.

The control passed 105/105. The nine selected mutations all failed by assertion. The admission-refresh edit failed three assertions and the rejection-ledger edit failed one. Refresh, auto-flush, literal context, delivery copy and identity coverage failed 1, 1, 3, 40 and 3 assertions. Delivery copy also produced one other failure. The 50 ms and 150 ms edits each failed only the exact watchdog assertion.

A separate local probe advanced the fake clock by 45 ms immediately after the ambiguous-clone publication inside the call. The actual deadline check threw. The runner exited 1. This probe is outside the nine edits. The following lines show the two outcomes.

```text
rejection-ledger {"passed":104,"failed":1,"assertions":1,"timeouts":0,"kill":"assertion","target":"rejected inspections preserve the empty and populated publication ledger","targetFailed":true,"first":"rejected inspections preserve the empty and populated publication ledger","failedCases":["rejected inspections preserve the empty and populated publication ledger"],"timeoutCases":[],"otherFailures":[]}
clock-expiry-probe {"passed":104,"failed":1,"assertions":0,"timeouts":1,"kill":"timeout","target":"direct publications retain their own inspection when a clone is ambiguous","targetFailed":false,"failedCases":[],"timeoutCases":["direct publications retain their own inspection when a clone is ambiguous"],"otherFailures":[]}
```

## Verification

I ran the full suite serially with `taskset -c 6-7 npm test -- --runInBand --json --outputFile=...`. An initial pass had 1,840 passes and 37 skips. The next invocation had 1,839 passes, 37 skips and one failure. **permutation invariance across 2048 generated settlements** exceeded its 120-second limit during high CPU contention. I left that test and its limit unchanged. Both 30 ms cases passed in both attempts.

After the mutation checks I waited for lower CPU contention and started a fresh sequence. Every run below exited 0 with 79 suites passed and one skipped.

| Consecutive run | Passed | Skipped | Failed | Total | Jest time |
| --------------- | -----: | ------: | -----: | ----: | --------: |
| 1               |  1,840 |      37 |      0 | 1,877 | 604.938 s |
| 2               |  1,840 |      37 |      0 | 1,877 | 522.400 s |
| 3               |  1,840 |      37 |      0 | 1,877 | 584.213 s |

I compared each run against the round-five serial JSON by test file, full name, multiplicity and status. Every prior case matched. Only the four new passes were added. The settlement case passed all three times. Its sensitivity to host load remains unresolved.

The helper cleanup alone changed four test files with 104 insertions and 56 deletions. It narrows the VM spy, shares the allocation fixture setup between the clean control and both provider orders, and adds explicit return types. Project type checking, changed-file ESLint, Prettier, whitespace and contract comparisons passed. Local logs and JSON are in `test-results/r6/`.

The selected mutation command was

```sh
node scripts/check-inbound-mutations.mjs admission-refresh rejection-ledger refresh deadline-50 deadline-150 auto-flush literal-context delivery-copy identity-coverage
```
