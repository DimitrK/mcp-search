# I3 round seven

## Direct admission

At `937e2ad`, direct publication at 1,000 tokens removed s6 and shortened the s5 snippet from 280 to 50 characters. The original plan, a clone made before publication and the five retained source records with their full fields all returned one frozen observation. The same records with the delivered payload returned `undefined`. After the fix all four lookups return the same object.

The [publisher](../../src/mcp/results/publish.ts) passes the validated payload to the recorder when direct admission replaces the plan. The [replay store](../../src/core/security/inbound/replay.ts) computes the delivered key from the retained source records and the delivered fields, without substituting the original inspection digests. It keeps a distinct key only when those fields differ from the retained original fields. The original extraction and the inspection facts remain part of the slot identity. The delivered key can resolve a reconstruction without authorizing a supplied inspection.

Both [new regressions](inboundAdmission.test.ts) failed by assertion against the unchanged production code at `937e2ad`. Both received `undefined` for the first delivered reconstruction. They now pass.

- **Removal and clipping.** Republishing the same plan refreshes every view. All views remain available after 1,023 subsequent distinct publications and disappear on the next one. An edited snippet and a mismatched inspection both miss.
- **Ambiguity.** The two inputs differ only in the hidden end of s5. The first publication establishes a unique match. After publication of the second, the delivered payload is identical and the shared reconstruction has no unique match. Each full input still resolves to its own observation.

## Reply and ledger comparison

I compared the complete serialized responses and all budget counters before and after the change at 768, 800, 875, 900, 925, 975, 1,000, 1,050, 1,100, 1,200, 1,500 and 2,000 tokens. The two files were byte-identical. Six cases removed sources without clipping, four did both and two retained every source. Only the four mixed cases had missed. All four now resolve.

| Limit in tokens | s5 characters | Result bytes | Result text bytes | Result tokens | Envelope bytes | Evidence tokens |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 975 | 5 | 3,900 | 3,900 | 975 | 1,115 | 49 |
| 1,000 | 50 | 4,000 | 4,000 | 1,000 | 1,115 | 64 |
| 1,050 | 150 | 4,200 | 4,200 | 1,050 | 1,115 | 89 |
| 1,100 | 250 | 4,400 | 4,400 | 1,100 | 1,115 | 114 |

All 24 allocation measurements matched the archived rulings. The 53 focused review cases passed, including 36 removal combinations. Their meter values and recording counts matched the review. The field checks distinguished all 2,118 arrangements. The contract blob remains `6e01f8bbb1b37d3cef900a9d14d7484ccb121612`.

## Timing and fixture 74/11

Production requests up to 100 ms per VM batch within a 220 ms inspection window and reserves 50 ms for delivery. The [watchdog tests](inboundObservation.test.ts) verify the 100 ms request, interruption of a 165 ms scan and a 36 ms request with 86 ms remaining.

The [allocation helper](../unit/handlers/searchAllocation.test.ts) allows 1,000 ms only in the six 512-pair allocation seeds and the 5408/23 control, and only for requests of exactly 100 ms. Shorter budgets and the seed 14056 settlement sweep use the ordinary timing rules.

I could not reproduce the 74/11 discrepancy in the sweep or in 20 repetitions of all six provider orders. If a permutation diverges, the sweep now prints the baseline and first differing variant for that fixture and pool, including returned items, delivery, scanner time, coverage and reports with digests omitted. The original failure assertion remains in place. In a separate diagnostic check, I changed the envelope estimate of two synthetic deliveries. Both differences registered and the diagnostic captured only the first pair.

## Mutation audit

I ran the [mutation driver](../../scripts/check-inbound-mutations.mjs) in two groups with a fresh Jest process for every edit. Both controls passed 107/107. The original 112 IDs and their named targets were preserved. Edits to moved code now target the field extraction and replay modules.

| Set | Killed by assertion | Named targets hit by assertion | Failed expectations | Timeouts | Other errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| Previous edits | 112/112 | 63/63 | 908 | 0 | 11 |
| New edits | 2/2 | 2/2 | 9 | 0 | 0 |
| Total | 114/114 | 65/65 | 917 | 0 | 11 |

Of the 114 edits, 111 caused assertion failures alone. Three also caused ordinary errors, with one from `trim`, nine from `fallback` and one from `delivery-copy`. The two new tests account for the two additional `fallback` errors. No error or timeout earned credit. Disabling delivered lookup failed both new tests. Returning the first ambiguous match failed seven tests, including the shared-prefix regression.

The previous edits caused 25 additional failed expectations in the new tests. On the prior tests, `record-policy` failed 25 more expectations because the replay index now reads the version from the stored observation. The `pretrim-cap` edit failed three expectations. I could not reproduce the review's intermittent fourth failure in “partial and skipped analysis do not count as clean scans”.

## Full serial verification

On Node 26.12.1, the completed Jest run with `--runInBand` passed **2,164** cases with **38 skipped and zero failed** out of 2,202. Of 90 suites, 89 passed and one was skipped. The initial attempt stopped on a type error in the new diagnostic. After checking that the Jest spy returned a value, I restarted the full run with the existing configuration and deadlines.

I compared the results with the review at `937e2ad` by file, full test name and occurrence. All 2,200 previous cases retained their status, including both occurrences of the duplicate name. Only the two passing admission tests were added. All 321 allocation cases, 88 owner prefixes, 16 ranked pages, 56 paid prefixes, 24 grant boundaries and 56 persistence cases passed.

Build, typecheck, lint, formatting and whitespace checks passed. The manifest and lockfile match the starting revision. No latency benchmark was run.

Local evidence is in `.tmp/r7/`. The standalone logs are `before.log` and `after.log`. The two regression failures are in `red2.log`. The reply and counter captures are `before.jsonl` and `after.jsonl`. The completed serial run is in `full.json` and `full.log`, with the comparison in `cases.csv`. The mutation logs are `mut-a.log` and `mut-b.log`, with the per-edit comparison in `mutations.csv`.
