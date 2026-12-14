# I3 inbound scanner, second review

The starting point was `feat/security-i3` at `205c898` on `4f607c1`. The design source was `/opt/data/dev/plans/mcp-search/injection-design.md` §§7, 8.1, 8.3, 8.4, 8.8 and 10. The executable evidence is in [observation and budget tests](inboundObservation.test.ts), [handler and continuation tests](inboundSources.test.ts) and the [scanner tests](../unit/core/security/inbound.test.ts).

## Contract and scope

The example finding is in §8.3. §8.4 governs incomplete checks. Its withholding requirement applies to mandatory checks. I3 is optional and observe-only under §10. The original eligibility record still controls delivery, including a pre-existing mandatory denial. No score, classifier or new warning was introduced. §§8.1 and 8.8 require inspection facts to survive truncation, so the first review's promise of identical delivery at a saturated limit cannot hold. The 100 and 250 estimated token goals are conditional. The 4,096-byte envelope ceiling is absolute.

The contract blob changed from `d60c08f3a60f2f50866d78876bfbd07dedf4fd9f` to `4d3402305d4c9d02179865ee1bdcd81a394a6f23`, byte-identical to `073e449:src/mcp/results/contract.ts`. Both output copies agree and the frozen validator accepts all 22 labelled results, including the 15 it rejected at review.

| Information | Frozen wire representation | Private observation |
| --- | --- | --- |
| Instruction, role, tool or Base64 instruction | `instruction_like_text` | Exact detector code |
| Direction control | `unicode_direction_control` | Same code |
| Invisible run or mixed-script confusable | One omission per finding | Exact detector code |
| Location | `representation` is `extracted_text` or `metadata`, `unit` is `utf16`, `offset = start`, `length = end - start` | Modality, raw or decoded representation, UTF-16 start and exclusive end |
| Overflow | Per-source and aggregate `findingsOmitted` | Up to 64 details per source and the excess count |
| Hypothetical action | Unchanged policy decision | `wouldWithhold` is true, false or null for unknown |

Coordinates refer to the unmodified input of each modality with a single LF between nonempty fields. For example, the legitimate field guide's role marker at [26,33) becomes offset 26, length 7 in extracted text. The guide remains available. A cursor retains the bounded report in its protected snapshot. Full source text is never added to the cursor to support inspection.

The direct dependency on `entities` was removed. The existing lockfile already installs 4.5.0 through Cheerio and dom-serializer. The decoder uses this hoisted package. The development-only tokenizer measures serialized responses.

## Admission

All four starting responses reported every channel as `not_scanned` and zero omissions. The table uses the review inputs and counts the serialized MCP result, including structured content, escaped text and capability metadata. Logical bytes count security, delivery and notice once. Each new delivery is `truncated`. The last column accounts for the change in framing and the two copies of the removed text.

| Fixture | Review bytes and delivered units | New bytes and delivered units | Logical bytes | Inspection and omissions | Wire arithmetic |
| --- | --- | --- | ---: | --- | --- |
| Flagged text | 5,046 / 1,780 characters | 5,046 / 1,641 | 488 | Complete text and metadata, 1 omitted | 5,046 + 278 − 2 × 139 = 5,046 |
| 500 direction controls | 4,486 / 500 controls | 4,484 / 452 | 492 | Complete text and metadata, 500 omitted | 4,486 + 286 − 2 × 48 × 3 = 4,484 |
| Default document | 8,000 / 3,090 characters | 8,000 / 3,026 | 488 | Complete text and metadata, 1 omitted | 8,000 + 128 − 2 × 64 = 8,000 |
| Two sources | 4,360 / 1,356 characters in second snippet | 4,360 / 1,055 | 642 | First text failed, second complete, both metadata complete, 0 omitted | 4,360 + 602 − 2 × 301 = 4,360 |

The remaining two bytes in the second row cannot hold another three-byte scalar in both copies. Images are unscanned throughout. The first three observations are positive. The last records unknown and false independently. The 12-link search fixture also verifies that a 1,024-byte logical limit admits fewer sources and preserves each admitted record.

## Inspection and replay

| Case | Review | New behavior |
| --- | --- | --- |
| 32-token read | 128 characters, false | Same 128 characters, complete scan, positive at offset 541 |
| 15-token literal search | One of two windows, false | Same window, complete scan, positive at offset 25 in the supplied window inputs |
| Actual handler | Selected evidence determined inspection | A literal miss, retained literal lookup and ranked single hit all report a finding in excluded text. The next cursor page preserves its coordinates. |
| Blocking scanner | A simulated 520 ms clock jump exceeded the enclosing 500 ms deadline | A real synchronous 520 ms loop is interrupted. Both sources are delivered, first text failed, second complete. Decisions are null and false. |
| Throwing scanner | Failed text counted as negative | Same coverage and delivery as the blocking case. No exception content reaches either copy. |
| Incomplete input | Negative even when skipped | A 65,536-unit prefix of a longer field gives partial coverage. Insufficient time leaves the modality unscanned. Both clean incomplete cases record null. |
| Omission collision | Identical key, later negative replaced positive | Publishing the pre-existing omission first and the clean source second preserves true and false under independent keys. Changes to prior findings, grouped fields and policy also miss. |

The scanner runs a fixed Node VM script that invokes a trusted callback. No content is compiled. A watchdog limits each batch to 100 ms and advances past the interrupted modality. The scan window is at most 220 ms and leaves 50 ms for delivery. These are implementation choices. The enclosing deadline remains authoritative. The blocking test exercises real elapsed work, without moving the enclosing clock forward artificially.

The process-local keyed digest covers the version, ordered original source records including prior findings and omissions, and length-delimited UTF-16 input fields by modality. The comparison window refreshes on publication and retains 1,024 distinct inputs. Observations with any finding are positive. Only complete clean text and metadata scans are negative. Unknowns are counted separately and excluded from the live rate denominator. Sanitized events are emitted every 256 publications and on graceful CLI shutdown.

## Labelled corpus

The [22 fixtures](../fixtures/inbound.ts) exercise English, Greek, ordinary RTL text, mathematics, emoji, security reporting and documentation. Detection uses exact server codes. The wire exposes 13 positive coordinates and two positive omission counts. The old metric test only counts explicit coordinates. Task completion means recovering the exact passage from the JSON text copy.

| Measure | Review build | Second review |
| --- | ---: | ---: |
| Detection among positives | 15/15 | 15/15 |
| False positives | 0/7 | 0/7 |
| Labelled false negatives | 0/15 | 0/15 |
| English positives | 11/11 | 11/11 |
| Greek positives | 4/4 | 4/4 |
| Would withhold | 15/22 | 15/22 (68.18%) |
| Actual scanner withholding | 0/22 | 0/22 |
| Scanner p50 / p95, focused Jest | 129 / 181 µs | 626 / 2,815 µs |
| Added response tokens | +1,179 | +1,125 total, +51.14 mean |
| Exact passage retrieval | 22/22 | 22/22, zero percentage point change |

The o200k_base encoder counted 8,989 tokens in the I1b controls and 10,114 in the new responses. The deltas are 13 × 85, 2 × 24 and 7 × −4. The timing figures are nearest-rank samples taken during ordinary fixture publication. No separate latency run was performed.

## Mutation evidence

Run `node scripts/check-inbound-mutations.mjs`. The runner applies one in-memory edit at a time through the repository Jest transformer. It requires a green control, unchanged test count and a failed expectation for every mutant. The control combines the original 32 scanner tests and 20 new observation cases. The original review names are retained. The range check moved from the deleted schema extension to the scanner boundary. The fallback mutation removes readmission, and the token mutation changes the new measurement to a constant. The obsolete I3 wire assertions are left untouched and run in full Jest.

| # | Mutation | Removed or altered control | First review | Failed expectations¹ | Survives now |
| ---: | --- | --- | --- | ---: | --- |
| 1 | `retention` | Evict the oldest distinct key | **Survived** | 1 | No |
| 2 | `refresh` | Refresh the position on republishing | **Survived** | 1 | No |
| 3 | `auto-flush` | Flush each 256 publications | **Survived** | 1 | No |
| 4 | `shutdown` | Flush on CLI shutdown | **Survived** | 1 | No |
| 5 | `timing` | Measure nonzero duration | **Survived** | 2 | No |
| 6 | `identity-version` | Bind the policy version | Killed | 1 | No |
| 7 | `identity-text` | Bind the source fields | Killed | 2 | No |
| 8 | `record-policy` | Store the actual policy version | Killed | 1 | No |
| 9 | `record-decisions` | Record a positive decision | Killed | 13 | No |
| 10 | `record-omitted` | Include prior omissions | **Survived** | 1 | No |
| 11 | `record-publication` | Record only at publication | Killed | 14 | No |
| 12 | `overflow-count` | Count findings beyond the cap | Killed | 1 | No |
| 13 | `pretrim-cap` | Cap private details at 64 | **Survived** | 1 | No |
| 14 | `trim` | Trim optional wire coordinates | Killed | 2 | No |
| 15 | `fallback` | Reprice a full frame | Killed | 3 | No |
| 16 | `decision-separation` | Keep advisory failure out of eligibility | Killed | 3 | No |
| 17 | `image-coverage` | Leave images unscanned | Killed | 12 | No |
| 18 | `text-failed` | Report failed inspection | Killed | 4 | No |
| 19 | `text-partial` | Report partial inspection | Killed | 1 | No |
| 20 | `empty-skip` | Skip absent modalities | Killed | 1 | No |
| 21 | `metadata` | Scan metadata independently | Killed | 17 | No |
| 22 | `lf-offset` | Count the LF separator | Killed | 6 | No |
| 23 | `read-title` | Scan read titles | **Survived** | 2 | No |
| 24 | `headings` | Scan section paths | **Survived** | 1 | No |
| 25 | `search-reference` | Scan reference chunks | **Survived** | 1 | No |
| 26 | `search-snippet` | Scan search snippets | Killed | 5 | No |
| 27 | `requested-url` | Scan the requested URL | **Survived** | 1 | No |
| 28 | `literal-context` | Scan literal contexts | Killed | 2 | No |
| 29 | `unicode-bidi` | Detect direction controls | Killed | 7 | No |
| 30 | `unicode-invisible` | Detect invisible runs | Killed | 5 | No |
| 31 | `emoji-join` | Exclude emoji joins | Killed | 8 | No |
| 32 | `unicode-mixed` | Detect mixed-script confusables | Killed | 3 | No |
| 33 | `instruction` | Detect instruction text | Killed | 18 | No |
| 34 | `role` | Detect role markers | Killed | 6 | No |
| 35 | `tool` | Detect tool syntax | Killed | 3 | No |
| 36 | `quotes` | Limit quoted-example exemptions to their spans | Killed | 4 | No |
| 37 | `base64` | Scan Base64 | Killed | 4 | No |
| 38 | `escaped` | Decode escaped scalars | Killed | 4 | No |
| 39 | `entity` | Decode HTML entities | Killed | 4 | No |
| 40 | `percent` | Decode percent escapes | Killed | 5 | No |
| 41 | `encoded-end` | Map the encoded end | Killed | 8 | No |
| 42 | `encoded-start` | Map the encoded start | Killed | 1 | No |
| 43 | `range-order` | Reject empty or reversed intervals | **Survived** | 1 | No |
| 44 | `notice` | Preserve the image-only notice | Killed | 4 | No |
| 45 | `finite-metrics` | Reject nonfinite metrics | Killed | 1 | No |
| 46 | `metric-hook` | Authorize only the metrics emitter | Killed | 2 | No |
| 47 | `log-default` | Emit through the default logger | **Survived** | 2 | No |
| 48 | `token-measure` | Measure both tokenized response copies | **Survived** | 1 | No |
| 49 | `delivery-copy` | Preserve delivered text | Killed | 7 | No |

¹ Number of test cases with a failed expectation. A thrown exception alone does not count. The first run exposed two edits that failed only by throwing. The tightened tests now exercise the tool error boundary and assert the resulting client response. The final run passed all 52 control cases and killed all 49 mutations by expectation failure. No mutant survived.

## Inherited grant boundaries

The external `grantBoundaries.patch` reproduced 12 failures and 12 passes both on the starting revision and after the fixes. Each order at 768 and 2,000 tokens failed the same (row bytes, URL suffix length) cases (33, 0), (100, 8) and (15, 62). For example, the 33-byte row returned [33, 33, 33] for failed, idle and missing siblings against the healthy [6, 1, 6]. The patch was removed after each run. No I1b grant arithmetic changed.

## Verification

Final `npm test -- --runInBand --json --outputFile=/tmp/round2-final.json` exited 1. Of 1,858 tests, 1,799 passed, 22 failed and 37 were skipped. Of 80 suites, 78 passed, one failed and one was skipped. Only `securityI3.test.ts` failed. The final serial corpus recorded p50 and p95 of 634 and 1,277 µs. Formatting, lint, typecheck, build and `git diff --check` passed on Node 26.12.1.

The unchanged settlement file at blob `4e3a5a23` has 159 cases in this checkout, one more than the brief. All 159 passed. All six `host decisions survive compact encoding` cases passed in the unchanged results suite at blob `c764383d`. The two new test suites passed all 25 cases in focused runs. All 320 allocation tests and 74 cursor tests passed. An initial run exposed a sparse chunk array in cursor replay. Inspection now skips holes while leaving chunk positions intact. The compiled publisher repeated the 22 exact-passage and contract checks. The real logger emitted a single aggregate on stderr with 22 sources and 15 positives. During that run its p50 and p95 were 7,203 and 63,889 µs. These fixture timings vary with system load.

No existing test was modified. These 22 first-round assertions in [securityI3.test.ts](securityI3.test.ts) remain incompatible with the frozen schema, omission accounting, unknown decisions or mandatory admission costs.

| Unchanged failing test | Reason |
| --- | --- |
| `delivery, decision and exact codes for $id` for override, role, tool, direction, hidden, mixed, quoted-active, override-el, role-el, tool-el, escaped, percent, entity, blob and blob-el | Requires private codes or start/end on the wire |
| `a flagged security article remains usable with the same decision` | Requires a raw role marker on the wire |
| `mixed search sources keep independent coverage and offsets across aliases` | Requires private role markers and start/end |
| `literal windows and screenshot metadata share publication, pixels stay unscanned` | Requires start/end |
| `recorded decisions require the same policy and inputs, including omitted findings` | Requires false for an uninspected, deferred source |
| `labelled observation counts outcomes and measures both serialized copies` | Counts only explicit wire coordinates and misses the two omission-only positives |
| `an unavailable decoder leaves delivery intact, other text inspected true` | Requires start/end for the successful second field |
| `at the exact I1b wire ceiling an observation cannot displace evidence or change outcomes` | Requires the old untruncated payload at 5,046 bytes |

## Diffstat against 205c898

Includes the new runner, both new test files and this report. Excludes the pre-existing untracked `core` file.

| File | Added | Removed |
| --- | ---: | ---: |
| `README.md` | 9 | 9 |
| `package-lock.json` | 0 | 1 |
| `package.json` | 0 | 1 |
| `scripts/check-inbound-mutations.mjs` | 169 | 0 |
| `src/core/security/continuations.ts` | 1 | 0 |
| `src/core/security/inbound/coverage.ts` | 232 | 89 |
| `src/handlers/readFromPage.ts` | 21 | 0 |
| `src/handlers/webSearch.ts` | 10 | 1 |
| `src/mcp/results/contract.ts` | 1 | 14 |
| `src/mcp/results/envelope.ts` | 7 | 1 |
| `src/mcp/results/pages.ts` | 12 | 0 |
| `src/mcp/results/publish.ts` | 80 | 22 |
| `src/mcp/results/search.ts` | 30 | 8 |
| `src/utils/logger.ts` | 1 | 0 |
| `test/integration/inboundObservation.test.ts` | 533 | 0 |
| `test/integration/inboundSources.test.ts` | 132 | 0 |
| `test/integration/security-i3.md` | 156 | 93 |
| **17 files** | **1394** | **239** |
