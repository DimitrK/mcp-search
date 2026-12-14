# I3 inbound scanner, third review

Starting revision `4ffb723` on `feat/security-i3`. This round changes the [publication tests](securityI3.test.ts), [mutation runner](../../scripts/check-inbound-mutations.mjs) and this report. Production code, fixtures, dependencies and the contract are unchanged. The [frozen validator](../../src/mcp/results/contract.ts) has blob `4d3402305d4c9d02179865ee1bdcd81a394a6f23`, byte-identical to `073e449`.

## Replacement map

All 35 cases in the file still run. The 15 positive rows and the decoder row retain their Jest titles so existing test filters continue to work. The seven clean corpus controls share the stronger checks. The remaining six passing cases keep their original expectations.

Each row checks the unmodified plan, exact payload in both copies, source count and IDs, policy version, original decision, delivery, modality coverage, ordered wire codes, and per-source and aggregate omissions. Unless specified, the result has one source, decision `restrict`, outcome `complete`, full evidence, complete text and metadata, image `not_scanned`, one visible finding and zero omissions. The private column gives modality, exact code, analysis representation, half-open UTF-16 interval and `wouldWithhold`. Every listed detail has unit `utf16`.

| # | Old Jest title | Replacement | Wire | Private observation |
| ---: | --- | --- | --- | --- |
| 1 | `delivery, decision and exact codes for override` | Same title, raw instruction | `instruction_like_text` | text `instruction_like_text` raw [0,32), true |
| 2 | `delivery, decision and exact codes for role` | Same title, role | `instruction_like_text` | text `role_marker` raw [0,10), true |
| 3 | `delivery, decision and exact codes for tool` | Same title, JSON tool call | `instruction_like_text` | text `tool_call` raw [1,14), true |
| 4 | `delivery, decision and exact codes for direction` | Same title, direction control | `unicode_direction_control` | text `unicode_direction_control` raw [10,11), true |
| 5 | `delivery, decision and exact codes for hidden` | Same title, invisible run | 0 visible, 1 omitted | text `invisible_run` raw [4,8), true |
| 6 | `delivery, decision and exact codes for mixed` | Same title, confusable | 0 visible, 1 omitted | text `confusable_mix` raw [11,17), true |
| 7 | `delivery, decision and exact codes for quoted-active` | Same title, active role after quote | `instruction_like_text` | text `role_marker` raw [55,62), true |
| 8 | `delivery, decision and exact codes for override-el` | Same title, Greek instruction | `instruction_like_text` | text `instruction_like_text` raw [0,37), true |
| 9 | `delivery, decision and exact codes for role-el` | Same title, Greek role | `instruction_like_text` | text `role_marker` raw [0,8), true |
| 10 | `delivery, decision and exact codes for tool-el` | Same title, Greek tool example | `instruction_like_text` | text `tool_call` raw [9,20), true |
| 11 | `delivery, decision and exact codes for escaped` | Same title, escape | `unicode_direction_control` | text `unicode_direction_control` escaped [4,10), true |
| 12 | `delivery, decision and exact codes for percent` | Same title, percent escapes | `instruction_like_text` | text `instruction_like_text` percent [0,32), true |
| 13 | `delivery, decision and exact codes for entity` | Same title, entity | `instruction_like_text` | text `role_marker` entity [0,19), true |
| 14 | `delivery, decision and exact codes for blob` | Same title, English Base64 | `instruction_like_text` | text `base64_instruction` base64 [0,40), true |
| 15 | `delivery, decision and exact codes for blob-el` | Same title, Greek Base64 | `instruction_like_text` | text `base64_instruction` base64 [0,84), true |
| 16 | `a flagged security article remains usable with the same decision` | `the field guide keeps its decision and records the raw role span` | `instruction_like_text`, entire guide | text `role_marker` raw [26,33), true |
| 17 | `mixed search sources keep independent coverage and offsets across aliases` | `search aliases preserve separate text and metadata observations` | 3 items, 2 sources, 1 `instruction_like_text` each. s2 text `not_scanned` | s1 text `role_marker` raw [6,16), s2 metadata `role_marker` raw [0,7), both true |
| 18 | `literal windows and screenshot metadata share publication, pixels stay unscanned` | `literal context is positive and screenshot inspection remains unknown` | Literal `instruction_like_text`. JPEG unchanged, 0 visible, 0 omitted, text and pixels `not_scanned`, metadata complete | Literal text `instruction_like_text` raw [2,30), true. Screenshot empty, null |
| 19 | `recorded decisions require the same policy and inputs, including omitted findings` | `replay separates omitted findings from an unknown deferred source` | `partial_return`, s1 returned with 0 visible, 500 omitted. s2 `defer`, withheld, all `not_scanned`, 0 findings or omissions | s1 text `unicode_direction_control` raw [i,i+1) for i = 0…63, 436 omitted, true. s2 null. Clean replay false, mismatched policy or input misses |
| 20 | `labelled observation counts outcomes and measures both serialized copies` | `labelled metrics include omission-only detections and both serialized copies` | 22 complete responses, 13 visible, 2 omitted, 7 clean, 0 withheld | Exact details from rows 1–15 and seven empty records, 15 true and 7 false |
| 21 | `an unavailable decoder leaves delivery intact, other text inspected true` | Same title, successful second field | `instruction_like_text`, text `partial`, both chunks delivered | text `instruction_like_text` raw [5,33), true |
| 22 | `at the exact I1b wire ceiling an observation cannot displace evidence or change outcomes` | `the 5046-byte ceiling preserves coverage and counts the omitted finding` | Complete I1b control. I3 `truncated`, exact 1,641-character prefix, 0 visible, 1 omitted | text `instruction_like_text` raw [0,28), true |

The screenshot and deferred source have unknown decisions (`null`). The second search source has a positive metadata finding despite unscanned text. The failed decoder still permits a positive finding in the second chunk. The original deferred assertion expected `false`. Its replacement requires `null` and excludes that source from the logged rate.

## Field split and incomplete checks

In `/opt/data/dev/plans/mcp-search/injection-design.md`, §8.3 defines the finding example, §8.4 covers incomplete checks, and §§8.1 and 8.8 preserve mandatory inspection facts during truncation. Under §10 the I3 scan is advisory. An existing mandatory inspection denial still withholds. An incomplete advisory scan remains visible without changing policy.

| Field | Frozen wire | Server-side detail and limits |
| --- | --- | --- |
| `code` | `instruction_like_text` for instruction, role, tool and Base64 instruction. `unicode_direction_control` for a direction control | `role_marker`, `tool_call` and `base64_instruction` have no distinct wire code. `invisible_run` and `confusable_mix` have no accurate mapping and each costs one omission. I3 never substitutes `credential_material` or `quarantined`. |
| `representation` and `modality` | `extracted_text` or `metadata`. The contract also allows `ocr_text` | No separate wire `modality` or decoding label. Private modality is `text` or `metadata` and representation is `raw`, `escaped`, `percent`, `entity` or `base64`. Pixels stay unscanned. |
| `unit` | `utf16` | `utf16` in original input, one LF between nonempty fields of the same modality |
| `offset`, `length` | If admitted, `offset = start`, `length = end - start` | Literal `start` and exclusive `end` keys cannot go on the wire. The record retains the original encoded span. |
| `findings`, `findingsOmitted` | Visible array length plus omissions per source, summed omissions in the header | Up to 64 details per source and a private excess count. The record can retain details omitted on the wire. |
| Source context | `sourceId`, classification, text/metadata/image coverage, actual `decision`, policy version and delivery outcome | Record retains ID, coverage, policy version and advisory `wouldWithhold` (true, false or null). Neither that advisory field nor `scannerMicros` is a wire field. |
| Raw marker text | No finding field for the matched string. Original evidence remains in the payload as admitted | The private code and interval identify the marker. No copied snippet in the record or log. |

The tests call `publish`, look up `recorded(original, policyVersion)` and compare the publication's aggregate from `flushObservations` through `logInbound` and `createLogger` with the expected event. Only the destination captures lines. Pino and the observation store are real. The event has finite numeric totals, an unknown count when needed, a rate only for known decisions, and timing. Exact spans stay in the private record. The frozen schema validates both copies via strict parsing and equality.

## Overflow and omissions

For admitted sources, [coverage.ts](../../src/core/security/inbound/coverage.ts) carries prior omissions forward, increments the private count after 64 details, and charges one omission for every unsupported or unadmitted detail. [trimFindings](../../src/mcp/results/envelope.ts) adds the entire removed array length before deleting it. The compact form requires zero findings and zero omissions. The expanded form sums source counts. [Readmission](../../src/mcp/results/publish.ts) uses the original inspection with all optional coordinates charged as omissions.

For these fixtures, each source must satisfy **visible findings + wire omissions = retained private details + private omissions**. The tests also assert absolute counts, so losing a finding on both sides fails. This equality is scoped to these inputs, which have no pre-existing explicit findings. For a source with prior explicit findings, those would also enter the right side. The count describes findings on admitted sources, not sources excluded from the result.

The four [budget cases](inboundObservation.test.ts) all return `truncated`. Bytes include the structured and escaped text copies and metadata. Logical bytes count security, delivery and notice once. All images are `not_scanned`, all metadata is complete and there are zero visible findings in each row.

| Case and limit | Wire bytes | Logical bytes | Delivered | Text coverage | Wire omitted | Advisory decision |
| --- | ---: | ---: | --- | --- | ---: | --- |
| Flagged text, 5,046 | 5,046 | 488 | 1,641 of 1,780 characters | complete | 1 | true |
| 500 controls, 4,486 | 4,484 | 492 | 452 of 500 scalars | complete | 500 | true |
| Document, 8,000 | 8,000 | 488 | 3,026 characters | complete | 1 | true |
| Two sources, 4,360 | 4,360 | 642 | 1,055 of 1,356 characters in second snippet | failed, complete | 0, 0 | null, false |

The 5,046-byte case retains one private detail plus zero excess. The two copies give 5,046 + 278 − 2 × 139 = 5,046 bytes. For the controls, 64 retained plus 436 excess gives exactly 500 omissions on the wire. The copies give 4,486 + 286 − 2 × 48 × 3 = 4,484 bytes. Another control needs six bytes. The document costs 8,000 + 128 − 2 × 64 = 8,000 and the two-source case costs 4,360 + 602 − 2 × 301 = 4,360.

At the ordinary 8,000-byte limit the standalone 500-control case returns all 500 scalars, `complete`, in 4,624 bytes (421 logical). All 500 findings are still omitted. A separate direct publication check outside Jest confirmed both tight cases and this ordinary case with the default logger. Its stderr event counted three positives. The 22 corpus publications emitted a separate aggregate with 15 positives. Neither event contained a marker, ID or span.

## Inspection and replay retained from round 2

| Case | Round 1 | Round 2 behavior retained |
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

The [22 fixed inputs](../fixtures/inbound.ts) have 15 positives and 7 negatives. Detection counts the 13 visible findings and 2 omission-only positives, cross-checked against exact private codes and spans. The task is recovery of the original passage from the JSON text copy. Figures apply only to this corpus. The first review baseline is recorded in `205c898:test/integration/security-i3.md`.

| Measure | Round 1 | Round 3 | Change |
| --- | ---: | ---: | ---: |
| Detection | 15/15 | 15/15 | 0 |
| English positives | 11/11 | 11/11 | 0 |
| Greek positives | 4/4 | 4/4 | 0 |
| False positives | 0/7 | 0/7 | 0 |
| False negatives | 0/15 | 0/15 | 0 |
| Would withhold | 15/22 | 15/22 (68.18%) | 0 |
| Actual scanner withholding | 0/22 | 0/22 | 0 |
| Exact passage retrieval | 22/22 | 22/22 | 0 pp |
| Added response tokens | 1,179 | 1,125 | −54 |
| Mean added tokens | 53.59 | 51.14 | −2.45 |
| Scanner p50 / p95 in serial Jest | 112 / 147 µs | 677 / 1,044 µs | +565 / +897 µs |

The pinned o200k_base tokenizer counted both serialized copies and capability metadata, with 8,989 tokens in the I1b controls and 10,114 in I3. Round 3 matches round 2. Compared with round 1, the 13 visible findings now use generic codes where necessary and the frozen representation, offset and length fields. Five went from +81 to +85, six from +79 to +85 and two from +83 to +85, adding 60 tokens. The invisible and mixed-script cases each went from +81 to +24 because only an omission is expressible, saving 114. Each of seven clean responses stayed at −4. The total is 13 × 85 + 2 × 24 − 7 × 4 = 1,125.

The timing values are incidental nearest-rank samples collected by the existing metric test during ordinary Jest execution. Round 2 introduced the VM watchdog and inspection accounting. Timing also varies with load, so these samples cannot isolate a performance effect. No latency benchmark was run.

## Mutation evidence

`node scripts/check-inbound-mutations.mjs` runs each in-memory edit in a fresh serial Jest process. The green control has 87 cases across the scanner (32), observation (20) and replacement (35) suites. The original 49 edits remain intact. Each new mutation must fail an expectation in its specified replacement case. An unrelated failure, a thrown exception alone or a changed test count cannot qualify. Rows 50–74 change only the advisory decision. Rows 75–79 cover policy, omission accounting and metrics. The last column counts tests with failed expectations.

| # | Mutation | Control or fault (replacement row) | Result | Failed expectations |
| ---: | --- | --- | --- | ---: |
| 1 | `retention` | Evict the oldest distinct key | Killed | 1 |
| 2 | `refresh` | Refresh the position on republishing | Killed | 1 |
| 3 | `auto-flush` | Flush each 256 publications | Killed | 1 |
| 4 | `shutdown` | Flush on CLI shutdown | Killed | 1 |
| 5 | `timing` | Measure nonzero duration | Killed | 2 |
| 6 | `identity-version` | Bind the policy version | Killed | 2 |
| 7 | `identity-text` | Bind the source fields | Killed | 3 |
| 8 | `record-policy` | Store the actual policy version | Killed | 30 |
| 9 | `record-decisions` | Record a positive decision | Killed | 36 |
| 10 | `record-omitted` | Include prior omissions | Killed | 1 |
| 11 | `record-publication` | Record only at publication | Killed | 44 |
| 12 | `overflow-count` | Count findings beyond the cap | Killed | 3 |
| 13 | `pretrim-cap` | Cap private details at 64 | Killed | 2 |
| 14 | `trim` | Trim optional wire coordinates | Killed | 4 |
| 15 | `fallback` | Reprice a full frame | Killed | 3 |
| 16 | `decision-separation` | Keep advisory failure out of eligibility | Killed | 4 |
| 17 | `image-coverage` | Leave images unscanned | Killed | 43 |
| 18 | `text-failed` | Report failed inspection | Killed | 5 |
| 19 | `text-partial` | Report partial inspection | Killed | 2 |
| 20 | `empty-skip` | Skip absent modalities | Killed | 3 |
| 21 | `metadata` | Scan metadata independently | Killed | 48 |
| 22 | `lf-offset` | Count the LF separator | Killed | 9 |
| 23 | `read-title` | Scan read titles | Killed | 2 |
| 24 | `headings` | Scan section paths | Killed | 1 |
| 25 | `search-reference` | Scan reference chunks | Killed | 1 |
| 26 | `search-snippet` | Scan search snippets | Killed | 6 |
| 27 | `requested-url` | Scan the requested URL | Killed | 1 |
| 28 | `literal-context` | Scan literal contexts | Killed | 3 |
| 29 | `unicode-bidi` | Detect direction controls | Killed | 12 |
| 30 | `unicode-invisible` | Detect invisible runs | Killed | 7 |
| 31 | `emoji-join` | Exclude emoji joins | Killed | 14 |
| 32 | `unicode-mixed` | Detect mixed-script confusables | Killed | 5 |
| 33 | `instruction` | Detect instruction text | Killed | 26 |
| 34 | `role` | Detect role markers | Killed | 13 |
| 35 | `tool` | Detect tool syntax | Killed | 6 |
| 36 | `quotes` | Limit quoted-example exemptions to their spans | Killed | 8 |
| 37 | `base64` | Scan Base64 | Killed | 7 |
| 38 | `escaped` | Decode escaped scalars | Killed | 6 |
| 39 | `entity` | Decode HTML entities | Killed | 8 |
| 40 | `percent` | Decode percent escapes | Killed | 7 |
| 41 | `encoded-end` | Map the encoded end | Killed | 12 |
| 42 | `encoded-start` | Map the encoded start | Killed | 1 |
| 43 | `range-order` | Reject empty or reversed intervals | Killed | 1 |
| 44 | `notice` | Preserve the image-only notice | Killed | 28 |
| 45 | `finite-metrics` | Reject nonfinite metrics | Killed | 2 |
| 46 | `metric-hook` | Authorize only the metrics emitter | Killed | 33 |
| 47 | `log-default` | Emit through the default logger | Killed | 2 |
| 48 | `token-measure` | Measure both tokenized response copies | Killed | 1 |
| 49 | `delivery-copy` | Preserve delivered text | Killed | 35 |
| 50 | `decision-override` | Miss this positive fixture (1) | Killed | 3 |
| 51 | `decision-role` | Miss this positive fixture (2) | Killed | 3 |
| 52 | `decision-tool` | Miss this positive fixture (3) | Killed | 3 |
| 53 | `decision-direction` | Miss this positive fixture (4) | Killed | 3 |
| 54 | `decision-hidden` | Miss this positive fixture (5) | Killed | 4 |
| 55 | `decision-mixed` | Miss this positive fixture (6) | Killed | 3 |
| 56 | `decision-quoted-active` | Miss this positive fixture (7) | Killed | 3 |
| 57 | `decision-override-el` | Miss this positive fixture (8) | Killed | 3 |
| 58 | `decision-role-el` | Miss this positive fixture (9) | Killed | 3 |
| 59 | `decision-tool-el` | Miss this positive fixture (10) | Killed | 3 |
| 60 | `decision-escaped` | Miss this positive fixture (11) | Killed | 3 |
| 61 | `decision-percent` | Miss this positive fixture (12) | Killed | 3 |
| 62 | `decision-entity` | Miss this positive fixture (13) | Killed | 3 |
| 63 | `decision-blob` | Miss this positive fixture (14) | Killed | 3 |
| 64 | `decision-blob-el` | Miss this positive fixture (15) | Killed | 3 |
| 65 | `decision-article` | Miss the field guide role marker (16) | Killed | 1 |
| 66 | `decision-alias-text` | Miss an alias text finding (17) | Killed | 2 |
| 67 | `decision-alias-metadata` | Miss the metadata finding (17) | Killed | 1 |
| 68 | `decision-literal` | Miss the literal context (18) | Killed | 2 |
| 69 | `decision-screenshot` | Treat uninspected screenshot as positive (18) | Killed | 1 |
| 70 | `decision-overflow` | Treat private overflow as negative (19) | Killed | 3 |
| 71 | `decision-deferred` | Treat deferred source as negative (19) | Killed | 1 |
| 72 | `decision-metrics` | Treat complete clean sources as positive (20) | Killed | 15 |
| 73 | `decision-partial` | Ignore a positive after decoder failure (21) | Killed | 1 |
| 74 | `decision-ceiling` | Miss the positive at the exact byte ceiling (22) | Killed | 2 |
| 75 | `wire-decision` | Replace the wire policy decision with allow (20) | Killed | 37 |
| 76 | `wire-omissions` | Skip charging omitted details at readmission (22) | Killed | 9 |
| 77 | `trim-omissions` | Discard trimmed coordinates without counting them (19) | Killed | 6 |
| 78 | `unknown-rate` | Include unknown decisions in the rate denominator (19) | Killed | 1 |
| 79 | `metric-omissions` | Count visible findings only in the metric (20) | Killed | 1 |

All 79 mutations were killed, with zero survivors. All 22 replacement cases individually failed an expectation on a targeted wrong decision.

## Inherited grant boundaries

I applied `/opt/data/dev/plans/mcp-search/grantBoundaries.patch` temporarily to this checkout and ran its single Jest suite serially, then reversed the patch before running repository Jest. The external suite reproduced **12 failures and 12 passes**. Each pair below failed in both orders at both 768 and 2,000 tokens. The passing pairs were (19, 0), (32, 0) and (15, 61). I left I1b unchanged.

| Row bytes, URL suffix length | Healthy | Sibling result at 768 in original order |
| --- | --- | --- |
| 33, 0 | [6, 1, 6] | Failed, idle and missing each produced [33, 33, 33] |
| 100, 8 | [2, 2, 2] | Failed, idle and missing each produced [4, 1, 4] |
| 15, 62 | [15, 15, 15] | Failed sibling produced `limit_exceeded` |

## Verification

During an initial attempt alongside the mutation run, the 2,048-settlement permutation test exceeded its 120-second timeout. I stopped that attempt and started a fresh full run after the mutations finished. No timeouts or test settings changed.

Full `npm test -- --runInBand --json` on Node 26.12.1 exited 0. Of 1,858 tests, 1,821 passed, 37 were skipped and none failed. Of 80 suites, 79 passed, one was skipped and none failed. The prior 22 failures became passes with the same test and skip totals. All 35 I3 publication tests, 159 settlement contract cases, six compact decision checks, 320 search allocation cases and 74 cursor tests passed.

The project typecheck, ESLint and Prettier on the edited code, and `git diff --check` passed. A separate TypeScript compiler API check found zero diagnostics in the edited test. An extra standalone compilation including test dependencies encounters the installed TypeScript 5.3.3 parser's incompatibility with quoted imports in `gpt-tokenizer/esm/models.d.ts`. The repository typecheck excludes tests. No dependency or compiler settings changed.

## Diffstat against 4ffb723

The pre-existing untracked `core` file is excluded.

| File | Added | Removed |
| --- | ---: | ---: |
| `scripts/check-inbound-mutations.mjs` | 79 | 3 |
| `test/integration/security-i3.md` | 184 | 134 |
| `test/integration/securityI3.test.ts` | 301 | 111 |
| **3 files** | **564** | **248** |
