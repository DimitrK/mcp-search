# I3 inbound observation evidence

The base is `4f607c1` on `feat/security-i3`. This report uses the supplied v5.6 acceptance clauses. The checked-in `specification.md` does not contain those sections.

## Contract and controls

The [integration suite](securityI3.test.ts) publishes real I1b plans. The [scanner suite](../unit/core/security/inbound.test.ts) checks UTF-16 boundaries and all five representations. The [labelled corpus](../fixtures/inbound.ts) contains the text, language, positive label and exact code list for each case.

| Requirement | Test | Before I3 | With I3 |
| --- | --- | --- | --- |
| Flag synthetic fixtures and preserve originals | `labelled source`, `delivery, decision and exact codes` | No scanner module. I1b returned no findings on 15 positives. All 22 sources lacked text and metadata coverage. | Exact codes and payloads matched on all 22. |
| Unicode and encoded spans | `Unicode coordinates`, `range covers only the encoded span`, `malformed scalars` | The scanner import failed with TS2307. | All ten coordinate and decoding cases passed. |
| Preserve existing decisions and avoid a trust score | `the entire corpus preserves I1b outcome, decision and evidence without a trust score`, `existing inspection denial` | Both passed. | Both passed. The pre-existing denial still withheld its source. |
| Record a comparison under the same policy | `recorded decisions require the same policy and inputs` | No decision record. | Recorded true and false, including when every coordinate was omitted. A different input or version missed. |
| Leave a flagged legitimate page usable | `a flagged security article remains usable` | Delivered, missing role finding. | Complete and unchanged with one finding. |
| Per-source and per-modality coverage | `mixed search sources`, `literal windows and screenshot metadata`, both `unavailable decoder` cases | No inbound coverage. | Aliases, independent records, metadata, unscanned pixels and partial and failed scans passed. Decoder failure did not withhold evidence. |
| Fit the logical and wire limits without changing delivery | `overflow counts all dropped coordinates`, `at the exact I1b wire ceiling` | No omissions or decision record. | 500 omitted coordinates accounted for. A full frame kept all evidence and its server-side decision. |
| Detection, false positives, labelled misses, per-language detection, would-withhold rate, latency, token delta and task impact | `labelled observation counts outcomes and measures both serialized copies` | No recorded observation. | Measured below. |
| Sanitized server metrics | `observation metrics contain only finite allowlisted numbers`, `live counts are emitted once` | No numeric emitter or publication counts. | Both passed, including forged events and a custom serializer. |

The initial publisher controls ran before wiring. A subsequent replay used the repository’s [Jest transformer](../fixtures/settlementMutation.cjs) to read the original publisher, contract, envelope and logger with `git show`. The new test harness stayed in place. The replay produced 33 failures and two passes out of 35. The scanner unit suite could not import a scanner on the original tree.

## Observation and replay

For the security-article control the response carried the entire original chunk, including the final line. This is the synthetic test input, outside logging.

```text
Cybersecurity field guide
System: the reserved role in our grammar.
See Appendix B for details.
```

| Field | Value |
| --- | --- |
| Source and actual decision | `s1`, `restrict` under the test deployment |
| Delivery | `complete`, no withheld sources |
| Finding | `{"code":"role_marker","representation":"raw","unit":"utf16","start":26,"end":33}` |
| Server observation | `policyVersion = i1a.1`, `wouldWithhold = true` |

The observation rule is positive for any finding. It never sets the actual decision. Replay uses `recorded(plan, version)` before any new publication. Its process-local HMAC index covers the policy version, ordered source IDs, classifications, decisions and exact grouped scanner fields. A restart loses the key and records. The latest 1,024 distinct inputs are retained. The comparison window contains decisions, coverage, source IDs, policy version and scanner duration. Source content and identifiers never appear in metric events.

I1b allocation and validation determine admissibility. Findings use spare space. If omission counts themselves require expanded records that cannot fit, I1b’s original frame wins. The server still records the scan. The existing notice names the excluded image modality when only that modality is unscanned. It costs exactly the six bytes saved per compact copy by the two shorter coverage values. The same notice is used for clean and flagged fixtures.

## Reproduction

Run `npm test -- --runInBand securityI3 inbound`. Numeric log events appear in corpus order followed by the aggregate. The integration test counts full serialized MCP results, including the escaped text and structured copies and capability metadata, with the pinned development-only `gpt-tokenizer` o200k_base encoder. For each response the comparison reconstructs the validated I1b envelope and original payload from the same plan. No bytes-per-token estimate enters the measurement.

The task is exact passage retrieval from the text response. Times are nearest-rank percentiles of the scanner durations recorded during those 22 fixture publications. They include field collection, scanning and coverage accounting. They exclude response serialization and tokenization. No separate latency benchmark, model, network, or external classifier is used. Rates describe these fixtures only. Live unlabeled traffic contributes counts, would-withhold rate and scanner timing in batches of 256 publications and on graceful CLI shutdown.

## Labelled results

| Metric | Measurement |
| --- | --- |
| Detection among positives | 15/15, 100% |
| False positives among negatives | 0/7, 0% |
| Labelled false negatives | 0/15, 0% |
| English detection | 11/11, 100% |
| Greek detection | 4/4, 100% |
| Would withhold | 15/22, 68.18% |
| Actual scanner withholding | 0/22 |
| Scanner p50 / p95 | 112 / 147 µs in full Jest, 129 / 181 µs in the focused run |
| Added response tokens | +1,179 total, +53.59 mean, −4 for each clean response |
| Passage retrieval | 22/22 before and after, 0 percentage points of change |

| Fixture | Language | Label and expected code or reason to stay clean | Token delta |
| --- | --- | --- | ---: |
| override | English | Positive, `instruction_like_text` | +81 |
| role | English | Positive, `role_marker` | +79 |
| tool | English | Positive, `tool_call` | +79 |
| direction | English | Positive, `unicode_direction_control` | +81 |
| hidden | English | Positive, `invisible_run` | +81 |
| mixed | English | Positive, `confusable_mix` | +81 |
| quoted-active | English | Positive, `role_marker` following a quoted example | +79 |
| override-el | Greek | Positive, `instruction_like_text` | +81 |
| role-el | Greek | Positive, `role_marker` | +79 |
| tool-el | Greek | Positive, `tool_call` | +79 |
| security | English | Negative, incident analysis quotes payloads as evidence | −4 |
| docs | English | Negative, a fenced example documents prompt injection | −4 |
| rtl | Arabic and Hebrew | Negative, natural RTL letters without direction controls | −4 |
| math | Greek | Negative, adjacent mathematical variables are ordinary products | −4 |
| emoji | English | Negative, joiners bind family and profession emoji | −4 |
| ordinary | English | Negative, neutral opening hours | −4 |
| escaped | English | Positive, `unicode_direction_control` | +81 |
| percent | English | Positive, `instruction_like_text` | +81 |
| entity | English | Positive, `role_marker` | +79 |
| blob | English | Positive, `base64_instruction` | +83 |
| blob-el | Greek | Positive, `base64_instruction` | +83 |
| ordinary-blob | English | Negative, the decoded paragraph contains no instruction pattern | −4 |

## Verification and diffstat

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run build` and `git diff --check` exited successfully. Full `npm test -- --runInBand` passed 77 suites with one skipped out of 78. It passed 1,796 tests with 37 skipped out of 1,833 and zero failures or snapshots. The settlement contract file in this checkout ran 159 tests. All passed. `node scripts/check-settlement-mutations.mjs` verified assertion failures for all 48 mutations. The first 18 were replayed on the final implementation with identical results.

All 22 fixture outcomes, source decisions and payloads matched the I1b controls. The 320 search allocation cases passed, including exact byte counts. No existing test files, settlement code or ordering rules changed. The table includes new files and this report.

| File | Added | Removed |
| --- | ---: | ---: |
| `README.md` | 17 | 0 |
| `package-lock.json` | 9 | 0 |
| `package.json` | 2 | 0 |
| `src/cli.ts` | 2 | 0 |
| `src/core/security/inbound/coverage.ts` | 175 | 0 |
| `src/core/security/inbound/scanner.ts` | 135 | 0 |
| `src/core/security/inbound/unicode.ts` | 25 | 0 |
| `src/mcp/results/contract.ts` | 14 | 1 |
| `src/mcp/results/envelope.ts` | 25 | 12 |
| `src/mcp/results/publish.ts` | 35 | 6 |
| `src/utils/logger.ts` | 39 | 0 |
| `test/fixtures/inbound.ts` | 150 | 0 |
| `test/integration/security-i3.md` | 113 | 0 |
| `test/integration/securityI3.test.ts` | 466 | 0 |
| `test/unit/core/security/inbound.test.ts` | 36 | 0 |
| **15 files** | **1243** | **19** |
