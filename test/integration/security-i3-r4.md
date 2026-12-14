# I3 inbound observations, round 4

The starting revision was `24d6543`. The [third review](security-i3.md) maps all 22 replacement cases. The validator remains byte-identical to `073e449`, blob `4d3402305d4c9d02179865ee1bdcd81a394a6f23`.

## Replay

[The private index](../../src/core/security/inbound/coverage.ts) uses two keyed digests. The first covers the policy version, ordered source records and length-delimited extracted fields. The second covers each admitted source's effective modality coverage, ordered findings with coordinates, and omission count. An absent report has its own marker. Timing stays out of the key. Equivalent facts refresh the same entry in the 1,024-entry window.

An explicit inspection always looks up its full key. [Direct publication](../../src/mcp/results/publish.ts) also associates the original plan with its successful publication through a weak reference, including when admission creates a different plan. A lookup rechecks the input digest. A reconstructed plan with no inspection can recover a unique retained observation. An ambiguous lookup misses. Replay never invokes the scanner.

The [regression](inboundObservation.test.ts) uses identical fields for four scans under one policy. The first field contains an instruction. In the partial scan only the second field fails. In the failed scan both text fields fail. The skipped scan has less time available than the delivery reserve. A partial scan without a finding remains unknown. Each order uses a different suffix on the second field to start with an empty replay history for that input.

Each cell below lists **complete, partial, failed, skipped**, in that order. The actual decisions were **true, true, null, null**. A dash means no record was returned. `null` means a published observation with an unknown decision. These are measurements from both revisions using the real publisher and replay lookup.

| Publication order | Just published | Before | After |
| --- | --- | --- | --- |
| Forward | Complete | true, true, true, true | true, –, –, – |
| Forward | Partial | true, true, true, true | true, true, –, – |
| Forward | Failed | null, null, null, null | true, true, null, – |
| Forward | Skipped | null, null, null, null | true, true, null, null |
| Reverse | Skipped | null, null, null, null | –, –, –, null |
| Reverse | Failed | null, null, null, null | –, –, null, null |
| Reverse | Partial | true, true, true, true | –, true, null, null |
| Reverse | Complete | true, true, true, true | true, true, null, null |

The tests also check coverage after each publication, which distinguishes two positive inspections and two unknown ones. A separate pair of direct publications keeps a complete negative and a skipped unknown apart. At identical coverage, one test varies the retained spans, then holds all 64 retained findings fixed and adds one omission.

## Public coordinates

[The publication checks](securityI3.test.ts) use the fixture's hand-counted spans to build the full expected array of public findings. They read neither scanner output nor saved observations to calculate coordinates. The private checks still verify the original codes, spans and analysis representations.

| Fixture | Prefix and marker | Offset | Length | Unit | Representation |
| --- | --- | ---: | ---: | --- | --- |
| Field guide | Heading and LF, then `System:` | 26 | 7 | utf16 | extracted_text |
| Alias s1 | `hello` and LF, then `<\|system\|>` | 6 | 10 | utf16 | extracted_text |
| Alias s2 | Title begins with `System:` | 0 | 7 | utf16 | metadata |
| Partial decoder | Four characters in `&lt;` and LF, then the instruction | 5 | 28 | utf16 | extracted_text |
| Literal context | `x` and LF, then the instruction | 2 | 28 | utf16 | extracted_text |

All four mutations per row failed an expectation in the named case. In particular, changing the article offset to 27, the alias offset to 7, or the partial decoder offset to 6 now fails the public finding comparison. Rows 84–103 below give the individual results.

## Allocation under changing coverage

Seed 5408, fixture 23 reproduced an evidence difference with an interrupted scanner. A controlled stall in the first text field of s1 triggered the real VM watchdog. The other 13 sources completed text and metadata inspection. All images were unscanned.

| Run | Scanner µs | s1 text | Envelope tokens | Reference lengths in UTF-16 units |
| --- | ---: | --- | ---: | --- |
| Complete | 13,325 | complete | 113 | 2, 208, 212, 2, 2, 2, 207 |
| Interrupted | 103,554 | failed | 283 | 2, 77, 81, 2, 76 |

Failing s1 in both provider orders restored byte equality. Interrupting the excluded s3 left the complete reply unchanged. The product must account for the larger mandatory reports when coverage differs across admitted sources. Changing the evidence budget in that situation is expected. The original intermittent run lacked inspection data, so its specific trigger remains unconfirmed.

The [allocation test](../unit/handlers/searchAllocation.test.ts) now allows the VM batch up to one second in the permutation fixtures to tolerate scheduling pauses. It still runs the detector for each request and compares the entire serialized reply. The six-seed sweep additionally fails on incomplete text or metadata coverage, even when both replies agree. Diagnostics include the seed, index, scanner microseconds, per-source coverage, envelope tokens and reference lengths on each side. A separate 5408/23 regression injects the same field failure by URL in both orders, requires partial metadata coverage, checks that the larger envelope changes evidence and requires identical replies. The production 100 ms watchdog and its blocking test are unchanged.

On the tenth preliminary run the clean control in that separate regression was still using the production watchdog. It consumed 283 tokens and the expected increase disappeared. The first aggregate counted three unknowns instead of the two deliberately injected. Both tests now use the same timing and diagnostic helper. The clean control also requires complete text and metadata. The 20-run count restarted after this change.

A diagnostic check deliberately failed the first text field on just one side of fixture 23. The test identified seed 5408, index 23, s1 text partial versus complete, 2,329 versus 2,205 µs and 283 versus 113 envelope tokens. Both sides reported their reference lengths. This check ran outside the green sequence.

**20 consecutive serial allocation runs passed.** The sequence covered the six provider permutation tests and the matching interruption regression. Each run compared 512 fixtures for each of seeds 24, 26, 27, 28, 29 and 5408. Across all runs that amounts to 61,440 complete pairs plus 20 controlled interruption cases. The fix is confined to the test because varying inspection coverage changes mandatory costs. Equal coverage produced identical replies in both orders.

```sh
for n in $(seq 1 20)
do
  node_modules/.bin/jest --runInBand --silent --runTestsByPath \
    test/unit/handlers/searchAllocation.test.ts \
    -t 'allocation is byte-identical across provider permutations|seed 5408/23' \
    >"test-results/r4/permutations-$n.log" 2>&1 || exit 1
done
```

Each log from `test-results/r4/permutations-1.log` through `permutations-20.log` contains seven named passes and the same summary. The name filter excludes 314 unrelated cases for this repetition only.

```text
Test Suites: 1 passed, 1 total
Tests:       314 skipped, 7 passed, 321 total
```

## Integration

The merge preview used `git merge-tree --write-tree` and `git archive` to combine the patched I3 code with I1b. Both `69a8882` and its successor `a9286ec` merge cleanly, including the shared publisher. Both archives have the frozen contract blob.

All **335 of 335** focused checks passed on both revisions. That includes the original 331 and the four new replay cases. The current I1b revision adds 88 owner-prefix tests, bringing the combined result to **423/423**. Both archives used the existing dependencies.

| Suite | Passed |
| --- | ---: |
| Scanner | 32 |
| Inbound sources | 5 |
| Observations, including replay | 24 |
| I3 publications | 35 |
| Settlement contract | 159 |
| Grant boundaries | 24 |
| Paid prefixes | 56 |
| Owner prefixes, added in `a9286ec` | 88 |

```sh
node_modules/.bin/jest --runInBand --silent --json --outputFile=../combined.json --runTestsByPath \
  test/unit/core/security/inbound.test.ts test/integration/inboundSources.test.ts \
  test/integration/inboundObservation.test.ts test/integration/securityI3.test.ts \
  test/integration/settlementContract.test.ts test/integration/grantBoundaries.review.test.ts \
  test/integration/paidPrefixes.review.test.ts test/integration/ownerPrefixes.review.test.ts
```

I2a `5b8c1ad` still needs reconciliation. A direct merge preview against I3 has ten conflicting files. The focused archive above contains I1b and I3 only.

| File | What to preserve when reconciling I2a |
| --- | --- |
| `src/handlers/readFromPage.ts` | Keep provenance, quarantine checks and the committed index generation separate from continuation invalidation. Retain the full extraction for fresh reads and cached or fresh literal lookups, and all verified chunks and heading paths on a 304 before ranking. Associate those fields with the actual payload. Carry verified embedded counts through I1b selection and attach the generation claim to the exact published result. |
| `src/handlers/webSearch.ts` | Use the typed page state, carry the full extraction alongside each provider item, inspect eligible aliases before settlement and pass that inspection through selection. Preserve the retrieval outcome, partial semantic coverage, actual counts and first-hit preference without reparsing a projected JSON reply. |
| `README.md` | Keep the frozen literal result shape with `sourceId`, the response limits and the inbound coverage and replay descriptions. Add I2a's deployment scope, provenance, quarantine and partial embedding explanation. Distinguish retrieval coverage from inspection coverage. The persisted scanner version `none` describes the persistence decision, while I3 observes delivery. Keep examples within the frozen vocabulary. |

The other conflicts involve `.env.example`, limits, chunk and document stores, MCP publication, cleanup and boundary tests. No reconciliation changes were applied to those branches.

## Inbound family

The four I3 suites passed **96/96**. The first four rows of the integration table give their individual totals. The 91 tests in the mutation control exclude only the separate five handler source tests.

```sh
taskset -c 4-7 node_modules/.bin/jest --runInBand --silent --json --outputFile=test-results/r4/verified-family.json --runTestsByPath \
  test/unit/core/security/inbound.test.ts test/integration/inboundSources.test.ts \
  test/integration/inboundObservation.test.ts test/integration/securityI3.test.ts
```

```text
Test Suites: 4 passed, 4 total
Tests:       96 passed, 96 total
```

## Mutation results

`node scripts/check-inbound-mutations.mjs` passed the 91-test control and killed **103/103** mutations. The [runner](../../scripts/check-inbound-mutations.mjs) uses a fresh Jest process for each edit. It requires the same test total and at least one failing expectation. For named mutations it also requires a failing expectation in the specified case. Rows 1–79 retain the existing checks. Rows 80–83 isolate the replay inputs and the direct publication binding.

The four offset edits move 26 to 27, 6 to 7, 2 to 3 and 5 to 6. The second alias also moves 0 to 1. Each fixture additionally checks a one-unit length increase, a change to `ocr_text` and a switch to `utf8`. The frozen validator rejects any other unit before publication, so the unit edits corrupt the validated array immediately before comparison. This tests the coordinate assertion directly. Some other fixtures share offsets, so an edit can fail more than one test.

The counts show tests with failed expectations during the full mutation run. An isolated `node scripts/check-inbound-mutations.mjs auto-flush` recheck confirmed that row 3 failed the 256-publication batching assertion alone, after two extra failures in the original run.

| # | Edit | Failed expectations | Result |
| ---: | --- | ---: | --- |
| 1 | `retention` | 1 | Killed |
| 2 | `refresh` | 1 | Killed |
| 3 | `auto-flush` | 3 | Killed |
| 4 | `shutdown` | 1 | Killed |
| 5 | `timing` | 2 | Killed |
| 6 | `identity-version` | 2 | Killed |
| 7 | `identity-text` | 33 | Killed |
| 8 | `record-policy` | 30 | Killed |
| 9 | `record-decisions` | 39 | Killed |
| 10 | `record-omitted` | 1 | Killed |
| 11 | `record-publication` | 48 | Killed |
| 12 | `overflow-count` | 4 | Killed |
| 13 | `pretrim-cap` | 3 | Killed |
| 14 | `trim` | 4 | Killed |
| 15 | `fallback` | 3 | Killed |
| 16 | `decision-separation` | 4 | Killed |
| 17 | `image-coverage` | 43 | Killed |
| 18 | `text-failed` | 7 | Killed |
| 19 | `text-partial` | 4 | Killed |
| 20 | `empty-skip` | 3 | Killed |
| 21 | `metadata` | 51 | Killed |
| 22 | `lf-offset` | 9 | Killed |
| 23 | `read-title` | 2 | Killed |
| 24 | `headings` | 1 | Killed |
| 25 | `search-reference` | 1 | Killed |
| 26 | `search-snippet` | 6 | Killed |
| 27 | `requested-url` | 1 | Killed |
| 28 | `literal-context` | 4 | Killed |
| 29 | `unicode-bidi` | 12 | Killed |
| 30 | `unicode-invisible` | 7 | Killed |
| 31 | `emoji-join` | 14 | Killed |
| 32 | `unicode-mixed` | 5 | Killed |
| 33 | `instruction` | 28 | Killed |
| 34 | `role` | 13 | Killed |
| 35 | `tool` | 6 | Killed |
| 36 | `quotes` | 8 | Killed |
| 37 | `base64` | 7 | Killed |
| 38 | `escaped` | 6 | Killed |
| 39 | `entity` | 8 | Killed |
| 40 | `percent` | 7 | Killed |
| 41 | `encoded-end` | 12 | Killed |
| 42 | `encoded-start` | 1 | Killed |
| 43 | `range-order` | 1 | Killed |
| 44 | `notice` | 28 | Killed |
| 45 | `finite-metrics` | 2 | Killed |
| 46 | `metric-hook` | 33 | Killed |
| 47 | `log-default` | 2 | Killed |
| 48 | `token-measure` | 1 | Killed |
| 49 | `delivery-copy` | 36 | Killed |
| 50 | `decision-override` | 3 | Killed in named case |
| 51 | `decision-role` | 3 | Killed in named case |
| 52 | `decision-tool` | 3 | Killed in named case |
| 53 | `decision-direction` | 3 | Killed in named case |
| 54 | `decision-hidden` | 3 | Killed in named case |
| 55 | `decision-mixed` | 3 | Killed in named case |
| 56 | `decision-quoted-active` | 3 | Killed in named case |
| 57 | `decision-override-el` | 3 | Killed in named case |
| 58 | `decision-role-el` | 3 | Killed in named case |
| 59 | `decision-tool-el` | 3 | Killed in named case |
| 60 | `decision-escaped` | 3 | Killed in named case |
| 61 | `decision-percent` | 3 | Killed in named case |
| 62 | `decision-entity` | 3 | Killed in named case |
| 63 | `decision-blob` | 3 | Killed in named case |
| 64 | `decision-blob-el` | 3 | Killed in named case |
| 65 | `decision-article` | 1 | Killed in named case |
| 66 | `decision-alias-text` | 2 | Killed in named case |
| 67 | `decision-alias-metadata` | 1 | Killed in named case |
| 68 | `decision-literal` | 2 | Killed in named case |
| 69 | `decision-screenshot` | 1 | Killed in named case |
| 70 | `decision-overflow` | 3 | Killed in named case |
| 71 | `decision-deferred` | 1 | Killed in named case |
| 72 | `decision-metrics` | 16 | Killed in named case |
| 73 | `decision-partial` | 3 | Killed in named case |
| 74 | `decision-ceiling` | 2 | Killed in named case |
| 75 | `wire-decision` | 37 | Killed in named case |
| 76 | `wire-omissions` | 9 | Killed in named case |
| 77 | `trim-omissions` | 6 | Killed in named case |
| 78 | `unknown-rate` | 1 | Killed in named case |
| 79 | `metric-omissions` | 1 | Killed in named case |
| 80 | `identity-coverage` | 3 | Killed in named case |
| 81 | `identity-findings` | 1 | Killed in named case |
| 82 | `identity-omissions` | 1 | Killed in named case |
| 83 | `identity-direct` | 2 | Killed in named case |
| 84 | `offset-article` | 1 | Killed in named case |
| 85 | `length-article` | 1 | Killed in named case |
| 86 | `representation-article` | 1 | Killed in named case |
| 87 | `unit-article` | 1 | Killed in named case |
| 88 | `offset-alias` | 2 | Killed in named case |
| 89 | `length-alias` | 2 | Killed in named case |
| 90 | `representation-alias` | 2 | Killed in named case |
| 91 | `unit-alias` | 1 | Killed in named case |
| 92 | `offset-literal` | 2 | Killed in named case |
| 93 | `length-literal` | 2 | Killed in named case |
| 94 | `representation-literal` | 2 | Killed in named case |
| 95 | `unit-literal` | 1 | Killed in named case |
| 96 | `offset-partial` | 1 | Killed in named case |
| 97 | `length-partial` | 1 | Killed in named case |
| 98 | `representation-partial` | 1 | Killed in named case |
| 99 | `unit-partial` | 1 | Killed in named case |
| 100 | `offset-alias-metadata` | 12 | Killed in named case |
| 101 | `length-alias-metadata` | 12 | Killed in named case |
| 102 | `representation-alias-metadata` | 12 | Killed in named case |
| 103 | `unit-alias-metadata` | 10 | Killed in named case |

## Verification

The checkout already contained the round-four patch and its focused results. The six changed code and test files match the tested snapshot byte for byte. All 20 allocation logs contain the seven required test names and passes. In `test-results/r4/mutations.log`, every edit ran 91 tests and failed at least one expectation. All named targets failed in their own cases. All 231 non-Markdown files in the tested I1b archive match the new merge preview. The inbound family was rerun separately.

An early full run exceeded the settlement test's 120-second limit. A later attempt ended without a Jest summary. In a fresh run, the paused full-page cases at `readFromPage.test.ts:488` exceeded 30 seconds in thread and process modes. That run was stopped after those failures. For the retry, `taskset` confined the Jest process and its children to the host's four higher-capacity cores. Thread and process cases passed in 9.895 and 10.753 seconds. The 2,048-settlement comparison passed in 107.552 seconds. The timeout settings and test selection stayed unchanged.

```sh
taskset -c 4-7 npm test -- --runInBand --json --outputFile=test-results/r4/serial.json
```

The typecheck, lint, formatting and whitespace checks all exited 0. The comparison with the frozen contract also exited 0.

```sh
taskset -c 4-7 npm run typecheck
taskset -c 4-7 node_modules/.bin/eslint $(git diff --name-only 24d6543 -- '*.ts' '*.mjs')
taskset -c 4-7 node_modules/.bin/prettier --check $(git diff --name-only 24d6543 -- '*.ts' '*.mjs')
git diff --check 24d6543
git show 073e449:src/mcp/results/contract.ts | cmp - src/mcp/results/contract.ts
```

The full serial run exited 0 on Node 26.12.1. The JSON confirms all 321 allocation cases, 159 settlement contract cases, 74 cursor cases and 96 inbound cases passed. No separate latency benchmark ran.

```text
Test Suites: 1 skipped, 79 passed, 79 of 80 total
Tests:       37 skipped, 1826 passed, 1863 total
Snapshots:   0 total
Time:        755.681 s, estimated 976 s
Ran all test suites.
Test results written to: test-results/r4/serial.json
```

Local artifacts under `test-results/r4/` include `table.log`, `probe-red.log`, `diagnostic.log`, `permutations-1.log` through `permutations-20.log`, `verified-family.json`, `mutations.log`, `auto-flush.log`, `combined.json`, `verified-full.log` for the interrupted attempt and `serial.json` for the completed run.

## Diffstat against 24d6543

This includes the new report and excludes the pre-existing untracked `core` file and ignored test artifacts.

| File | Changed lines in the new version | Added | Removed |
| --- | --- | ---: | ---: |
| `README.md` | 791–793 | 3 | 1 |
| `scripts/check-inbound-mutations.mjs` | 25–60, 83, 182, 191, 210–242 | 72 | 7 |
| `src/core/security/inbound/coverage.ts` | 136, 150, 160–188, 320, 342–344 | 34 | 4 |
| `src/mcp/results/publish.ts` | 394, 425 | 2 | 1 |
| `test/integration/inboundObservation.test.ts` | 19–24, 318–400 | 89 | 1 |
| `test/integration/securityI3.test.ts` | 142–155 | 14 | 0 |
| `test/unit/handlers/searchAllocation.test.ts` | 2–4, 215–352 | 136 | 17 |
| `test/integration/security-i3-r4.md` | 1–289 | 289 | 0 |
| **8 files** | | **639** | **31** |
