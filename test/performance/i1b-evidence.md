# I1b implementation and release checks

The comparison starts at `47beb0b` on `feat/security-i1b` in the dedicated I1b worktree. The design reference is injection-design.md v5.4. The changes do not modify outbound code, the I1a policy, acquisition limits, gate, capability policy or diagnostics. They introduce no durable content store or scanner.

## Release status

**Latency remains uncertified. This gate cannot be certified while other work is running on the host.** The [five round 1 pairs](i1b-offline.md#round-1-descriptive-comparison) gave a descriptive median of +2.394675% under a superseded protocol. The shared process, fixed order, missing raw samples and missing control preclude release conclusions. Both revisions completed all twelve tasks in twelve calls in those runs. The largest ordinary candidate envelope was 90 estimated tokens. See the [v5.2 protocol](i1b-offline.md#protocol-for-v52) and [publication costs](i1b-offline.md#round-1-response-costs).

## Round 10 allocation (§9)

The [search selector](../../src/mcp/results/search.ts) ranks all nonempty offers from eligible links before measuring affordability. The [allocator](../../src/mcp/results/allocation.ts) keeps the measured reservation lengths separate from subsequent score growth. For each provider tie the selector holds earlier winners and any remaining protected text in other queries. It tries reference openings in rank order with that set and the link's preceding fields. If the order changes, it measures the allocation again before resolving the next tie. A provisional reservation can use any source, including a contested one, only when one real opening per missing query fits with the selected prefixes. The joint trial charges every URL, shares normalized source allowances and checks both wire representations. Provisional openings are discarded after the check.

See the [round 10 generator, controls and mutation results](i1b-mutations.md#round-10).

## Round 8 allocation (§9)

The handler retains caller query positions, provider limits, fetch order and the three-link enrichment window. At `src/handlers/webSearch.ts:185` it passes the complete set of candidates to `selectSearch`. A later denial still excludes all occurrences of the same normalized source.

The selector in `src/mcp/results/search.ts` renders trial plans from the chosen text prefixes. It measures the first complete code point with its URL, source, retrieval fields and any reference container in both output representations. Provider ties use the best reference that can open after that link's higher-scoring title and snippet. Score and caller position precede ID length and lexicographic ID. Link and provider fields resolve remaining ties.

The 400-byte preference still uses the shared allocator. At the first byte a provisional choice must contain affordable text, and a normalized source offered to multiple queries cannot be assigned provisionally to one of them. Actual selections of that source share its allowance and pay for every returned URL. URL-only items can use leftover space after text allocation. Only retained references compete for headings. Display priority uses the best retained reference across a link, falling back to the provider when none survived. Omitted text and paths still count toward truncation.

The [round 8 property and mutation results](i1b-mutations.md#round-8) include the failing seed/index pairs at `49ee6cc`, the scope of permutation invariance, six measured regressions and five isolated changes.

## Round 7 allocation (§9)

The previous handler admitted one link per query and reserved its evidence before considering the other links. A failed opening could give its sibling priority over a better reference elsewhere. The handler now gathers every eligible reference, title and snippet before allocating. It orders them by descending score, ascending query position, then ascending UTF-16 ID length and lexicographic ID. A trial adds the link, source and coverage on first use and measures the complete response. Undoing the last field removes those costs. Headings and display labels compete only after evidence, with display labels ranked by the best surviving reference or, if none survived, the provider score.

```ts
const ranked = eligibleLinks.flatMap(offersForLink).sort(compareByScoreQueryAndId);
const lengths = allocate(plan, groupByQuery(ranked), { sources, fitsPreference });
attachHeadingsAndDisplayFieldsInRankOrder(lengths);
```

For multi-query searches the shared preference still targets up to 400 UTF-8 bytes of text per successful query. At a zero-byte boundary, the fit check temporarily includes an empty item with the shortest URL for each unrepresented query if the combined items fit. Probes are removed before the next trial. Actual winners pay their own measured cost. The preference can fall short when the available evidence, source budget, or remaining serialized capacity is smaller. Section 9 permits this. The example 700/100 split depends on remaining capacity and scores.

See the [round 7 reversals and mutations](i1b-mutations.md#round-7) for the serialized results.

## Round 6 allocation (§9)

For #24, `compareOffers` in `src/handlers/webSearch.ts` compares each eligible link's sorted offers until the first difference. Tied titles and snippets therefore leave the best references to decide which link is tried first, before admission and reservation. A longer list wins when one list is an exact prefix of the other. The handler assigns source IDs by sorted unique normalized URL so reversing the links also preserves the IDs in both representations. Fetches retain their original order.

For #25, the handler sorts optional headings after evidence allocation and before trying any paths against the remaining capacity. Both paths use `compareRanked` for descending score, ascending query position, then ascending UTF-16 ID length and lexicographic value. Links compete within a query. Headings compete across queries.

The [round 6 reversals and mutations](i1b-mutations.md#round-6) compare complete serialized responses, including source IDs.

## Round 5 allocation (§9)

For #23, `reserve` in `src/mcp/results/allocation.ts` prices each new reference at its first complete code point, including earlier winners. On the first failed opening it removes only that reference from the reservation candidates and recomputes the shared allowance. The fallback thus competes before any later rejection. The original offers remain available for score growth and omission reporting. Any missing or partial reference keeps delivery `truncated`.

For #24, search references rank by descending score, ascending original query position, ascending ID length in UTF-16 code units, then ascending lexicographic ID in UTF-16 code units. Equal IDs identify the same reference. Query position takes precedence over ID length. Within a query, `compareWithinQuery` in `src/handlers/webSearch.ts` applies the ID order both within a page and across links. Tied provider fields follow references, with title before snippet.

The [round 5 regressions and mutations](i1b-mutations.md#round-5) measure both copies of each response at the existing limits. Eligibility, admission checks, the 100-token preference and all ceilings are unchanged.

## Round 2 findings

The [mutation log](i1b-mutations.md#round-2) names the individual substitutions. Paths below refer to the round 2 candidate.

| Finding | Change | Regression |
| --- | --- | --- |
| #6 / #17 | Withdrew the old claim. `test/performance/paired.mjs:3–60` runs alternating comparison and control pairs in separate processes, keeps the ordered samples and checks the comparison median against the control spread. `test/performance/i1a-offline.mjs:17–44,227–241` handles retention and smoke cleanup. | `test/performance/paired.test.ts:6–79` uses synthetic observations to check order, launch count, raw data, p95, median, control spread, gate and smoke behavior. |
| #9 / #14 | `src/handlers/webSearch.ts:255–264` admits one affordable link per query, then holds joint reservations during additional admissions. `src/mcp/results/allocation.ts:30–71` tries a shared UTF-8 allowance against the actual result, with provider text as fallback if reference containers do not fit. Score growth uses what remains. | `test/unit/handlers/webSearch.test.ts:906,955–1007` covers extra links, four 500-byte chunks, two 176-byte snippets plus two 24-byte links in 100 tokens, and fallback under high framing costs. |
| #15 | `src/handlers/webSearch.ts:175–190,265–274` adds paths only after evidence fits and reports omitted paths. `src/mcp/results/allocation.ts:94–103` keeps independent search fields eligible while preserving page cursor order. | `test/unit/handlers/webSearch.test.ts:1008–1055` varies an oversized path and an independently unaffordable chunk. |
| #16 | The production caches in `src/mcp/results/publish.ts:126–152` are unchanged. | `test/unit/mcp/results.test.ts:293–309` checks both schema calls and fixed-object serialization on a second literal publication. |
| #13 | `src/core/security/limits.ts:39–43,62–66,85–88` validates the settings and combinations. `src/core/security/budget.ts:13–24` selects the active budget. `src/mcp/results/publish.ts:100–117` applies it to trials and final output. See [supported settings](../../README.md#060-result-contract) and `.env.example`. | `test/unit/mcp/results.test.ts:350–420` checks each reduced boundary, caller precedence, startup rejection and every fixed failure at minimum capacity. |
| #1 | `src/core/security/continuations.ts:246` is unchanged. | `test/unit/mcp/cursors.test.ts:90–99` preserves an authenticated entry with the same hash and session while retiring its generation. |
| Agent test | `test/unit/scripts/runAgent.test.ts:14–29,80–97` checks the executable fixture before launch and gives the child 30 seconds and Jest 45 seconds. Rejections include both streams and process status. | The success case checks the watchdog directly. Both rejection cases check stdout and stderr in the message as well as status. |

## Round 2 verification

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` exited successfully. `npm test -- --runInBand` passed 62 suites, skipped one and failed none out of 63. Of 838 tests, 801 passed, 37 were skipped and none failed. There were zero snapshots. The live browser suite remains opt-in.

All 21 round 2 mutations (114–134) failed their named tests. The agent mutations used a disposable copy on an executable filesystem. A preliminary copy on a non-executable mount could not launch the fixture and was excluded. The test now checks the fixture before launching.

The discarded `I1B=1 node test/performance/i1a-offline.mjs --smoke` completed all five comparison and five control pairs with two warmups and five measured calls per process. The harness exited zero and removed its output directory. No latency verdict was computed. The final v5.2 measurement awaits an idle host.

## Round 1 findings

The following historical line references use the round 1 tree at `0090388`. Production paths start at `src/`. Test paths start at `test/`. The integration suite is `integration/securityI1b.test.ts`, the search suite is `unit/handlers/webSearch.test.ts` and the other suites are under `unit/mcp/`. IDs refer to the [mutation table](i1b-mutations.md).

| # | Contract and implementation | Regression and isolated variable | Mutation |
| ---: | --- | --- | --- |
| 1 | Reads capture a generation before waiting. A purge retires it even with zero handles. Issuance and replay require the current generation. `handlers/readFromPage.ts:162`, `core/security/continuations.ts:83,98,201,246` | Integration 202 varies the purge point between 0% and 100% progress. A new read can continue. Cursors 83 and 172 hold the URL and content constant across purge and check both replay and released quota. | 34, 91, 92 omit entry removal, the issuance generation check or generation retirement. |
| 2 | The document hash includes Markdown and title. `handlers/readFromPage.ts:300` | Integration 215 changes only an anchor destination. The refreshed chain returns the new link and the old one reports `cursor_stale`. | 93 uses plain text in the hash. |
| 3 | Preflight uses distinct chunk IDs, with one count per extracted chunk. `core/security/continuations.ts:123,129,162` | Integration 228 holds the limit at one with two queries matching one chunk. Cursors 144 varies actual IDs under the same limit. | 94 counts query occurrences, 95 skips the chunk ceiling. |
| 4 | Store and charge UTF-8 bytes for the title, each text occurrence and its headings. `core/security/continuations.ts:120–129,163,254` | Cursors 154 uses 10,000 é characters. The same state requires 20,000 bytes for admission and for replay. A 10,336-byte allowance is insufficient. | 96 removes the byte preflight, 97 substitutes storage size, 37 removes the charge. |
| 5 | Each provider link consumes the same source allowance as other provider strings. `mcp/results/publish.ts:62–70` | Allocation 101 and 176 check duplicate items and a 3,201-byte link plus nine bytes of text. The latter costs 803 tokens and cannot publish intact. | 98 omits the link. |
| 6 | Frozen server fields are validated once per identity. Every literal payload passes its strict schema and source linkage. One JSON traversal supplies both representations and their exact escaped size. `core/security/capabilities.ts:10`, `mcp/results/contract.ts:145`, `mcp/results/publish.ts:129–208` | Results 270, 293, 301 and 308 vary escaping, nested fields, source ID and provider authorization independently after a warm call. The test independently serializes the whole returned object. | 17, 74, 99, 100, 112 and 113 change copy accounting, parity, traversal count, strictness, linkage or capability refresh. |
| 7 | Drop optional findings in reverse source order until the entire result fits, retaining per-source and aggregate omissions. `mcp/results/envelope.ts:211`, `mcp/results/publish.ts:241` | Results 247 keeps the logical envelope below 4 KiB while 30 findings exceed the combined budget. Results 134 covers logical overflow separately. | 101 checks only logical size, 15 and 76 remove counts. |
| 8 | Only source failures set `source_unavailable`. Local limits retain typed query or item errors and partial delivery. `handlers/webSearch.ts:64,75,186,232`, `mcp/results/publish.ts:264` | Integration 274 allows one page for three results. Search 883 isolates provider budget exhaustion. Integration 174 retains the HTTP failure control. | 102 and 103 label local errors as source failures, 63 drops the HTTP condition. |
| 9 | After eligibility, reserve ranked evidence per query before admitting more links. Chunks compete with provider text by score. `handlers/webSearch.ts:210–251`, `mcp/results/allocation.ts:18,52–59` | Search 892 holds the snippet at 0.5 and supplies a 0.99 chunk. Search 905 puts ten candidates in each of two queries and checks both receive enriched text. | 104 removes the reservation, 105 lowers chunk priority. |
| 10 | Admit atomic literal windows before optional paths and title. `mcp/results/pages.ts:25–47` | Allocation 193 limits evidence to three tokens. A twelve-byte title cannot displace a match and its context. | 106 keeps the title during admission. |
| 11 | Provider eligibility follows the search disclosure decision. Document classification applies to enrichment. `handlers/webSearch.ts:46,101,146`, `mcp/results/envelope.ts:32` | Integration 286 and 295 hold document classification at confidential and vary enrichment. Discovery and execution agree, with zero page fetches. | 107 adds a document gate to provider search, 108 removes separate handling of unavailable enrichment. |
| 12 | Continuation requires truncation, recovery and a current handle issued for the read. Unavailable continuation carries a reason instead. `mcp/results/contract.ts:93`, `mcp/results/publish.ts:184`, `core/security/continuations.ts:180` | Results 237 varies condition, cursor and truncation. Allocation 107 combines a real resumable handle, withholding and partial semantic coverage. | 109 removes delivery consistency, 110 removes issuance verification, 27 drops partial coverage. |
| 13 | Round 1 exposed only the evidence pool. Round 2 supersedes this choice with four additional operator settings. `README.md:814`, `mcp/results/envelope.ts:8`, `config/environment.ts:16` | Results 258 reduces the evidence pool to one. The existing boundary table varies each independent ceiling. | 111 couples source capacity to the evidence setting. Rows 1–6 check each ceiling separately. |

Three existing fixtures needed corrections. The duplicate title and snippet fixture omitted its two 20-byte links, so the correct cost is 14 tokens for 56 bytes. The co-occurrence fixture supplied an arbitrary string with retention disabled. It now enables retention in a scoped public configuration, mints a handle for a real remaining suffix, checks both representations and resumes at the expected offset.

The I1a title test at `integration/securityI1a.test.ts:910` assumed the optional title would survive even when 16 default contexts exceeded delivery capacity. Its initial round 1 run failed when required windows took priority. It still checks the original acquisition and replay limits, now checks the full title in the stored snapshot, and uses zero surrounding context to verify the delivered 500-character title alongside all 16 matches. The default-context read separately checks truncation. No test was removed.

## Implementation by file

Paths in this table are relative to `src/`.

| File | Design | Change |
| --- | --- | --- |
| `config/constants.ts` | §§8, 11 | Describes the new wire contract and tool-specific behavior in discovery. |
| `config/environment.ts`, `core/security/limits.ts` | §9 | Validate response, envelope, per-source and evidence allowances together at startup. |
| `core/content/findOnPage.ts` | §11.1 | Uses bounded native literal search for short ASCII patterns on small pages. Keeps the Unicode fallback, overlapping matches and original UTF-16 offsets. |
| `core/errors/index.ts` | §8.9 | Defines fixed codes and recovery classes, preserves them in minimal errors and retires the standalone error serializer. |
| `core/security/capabilities.ts` | §§8.6, 9 | Freezes capability metadata and refreshes it when deployment, browser status or endpoint authorization changes. |
| `core/security/budget.ts` | §9 | Adds result, text, envelope and evidence counters to the parent-aware I1a meter. |
| `core/security/continuations.ts` | §6.6 | Authenticates positions and encrypted snapshots, binds them to transport/session, document, input, method, policy, scope, representation and expiry. Enforces quotas and eligibility and charges replay. |
| `core/vector/store/chunks.ts` | §6.6 | Invalidates handles on chunk changes and deletions. |
| `core/vector/store/documents.ts` | §6.6 | Invalidates replaced versions and purged document handles. |
| `core/vector/store/meta.ts` | §6.6 | Revokes handles on whole-index replacement. |
| `utils/databaseCleaner.ts` | §6.6 | Revokes handles during bulk cleanup. |
| `handlers/readFromPage.ts` | §§6.6, 8.4–8.7, 9 | Reconstructs cursor-only calls. Loads typed eligible pages, projects evidence, converts DuckDB timestamps, computes semantic and lexical coverage, and handles partial indexing. |
| `handlers/webSearch.ts` | §§8, 9 | Projects provider items, enriches from typed pages, groups normalized aliases, applies later denials to every alias and admits evidence by measured cost. |
| `handlers/screenshot.ts` | §§6.7, 8, 9 | Publishes typed image descriptions with source linkage and validated JPEG content. Keeps image accounting in the existing budget. |
| `handlers/screenshotOverlays.ts` | §8.3 | Narrows the overlay warning to a server-defined literal. |
| `mcp/invalidToolArguments.ts` | §8.9 | Adds advisory narrowing to invalid-parameter protocol errors. |
| `mcp/mcpServer.ts` | §§6.6–6.7, 8, 11 | Exposes mutually exclusive read and continuation schemas, derives the session identity and returns only results issued by the validated renderer. |
| `mcp/schemas.ts` | §§8.3, 11 | Rejects additional arguments at runtime and exports strict payload schemas. |
| `mcp/results/contract.ts` | §§8.1–8.9 | Defines closed security, delivery, method, capability, error, source, evidence and image-description schemas. |
| `mcp/results/envelope.ts` | §§6.7, 8.1–8.8 | Aggregates classification across withheld and returned sources, chooses compact or expanded encoding, accounts for omitted findings and computes notice and logical cost. Only immutable standard page fields are reused, selected by current classification. |
| `mcp/results/publish.ts` | §§6.7, 8, 9 | Validates the final body and links, builds text from that same body, checks serialized sizes and charges emitted output. |
| `mcp/results/pages.ts` | §§6.6, 8.7, 9 | Fits literal windows and paginates ordered or ranked chunks. Probes capacity for another code point before issuing a handle. |
| `mcp/results/allocation.ts` | §9 | Gives each successful query a preference, then grows the best remaining eligible stream within actual escaped wire capacity and source caps. |

### Tests and documentation

| File or files | Design | Evidence |
| --- | --- | --- |
| `.env.example`, `README.md`, `RELEASE.md` | §§8–11 | Configuration, response fields, migration examples, cursor uses and recovery mapping. |
| `test/fixtures/tools-baseline.json`, `test/unit/mcp/toolParity.test.ts` | §11 | Frozen tool schemas and strict runtime inputs. |
| `test/integration/securityI1a.test.ts` | §§9–10 | Checks bounded errors for streamed 40 MiB bodies, including no cursor. Adapts the existing controls to the new shapes. |
| `test/integration/securityI1b.test.ts` | §§6.6–6.7, 8–10 | Uses local gzip fixtures and MCP transport for continuation, tampering, replay, policy, invalidation, coverage, outcomes and parity. |
| `test/unit/mcp/results.test.ts` | §§6.7, 8–9 | Compares normalized host decisions, measures envelope costs and isolates cap, schema, linkage, omission and recovery rules. |
| `test/unit/mcp/cursors.test.ts` | §6.6 | Checks scope, position, expiry, version, invalidation, retention, replay and quotas. |
| `test/unit/mcp/allocation.test.ts` | §§8–9 | Covers floor, score, duplicate sources, escaping, output and image accounting, and simultaneous conditions. |
| `test/unit/handlers/readFromPage.test.ts`, `test/integration/readFromPage.test.ts` | §§8.4–8.7 | Verify typed read output, metadata exclusion, degraded search and full lexical retrieval outside the 30 of 186 embedded chunks. |
| `test/unit/handlers/webSearch.test.ts`, `test/unit/core/search/providers/tavilySearchProvider.test.ts` | §§8.3–8.7, 9 | Check typed enrichment, aliases, failed inspections, provider projection, finite scores and dynamic admission. |
| `test/unit/handlers/find.test.ts`, `test/unit/mcp/find.test.ts` | §§8, 9, 11.1 | Preserve literal matching and UTF-16 behavior while reporting truncation. |
| `test/unit/handlers/screenshot.test.ts`, `test/browser/screenshot.browser.test.ts` | §§8–9 | Read image details through the permanent envelope. Real browser checks are opt-in. |
| `test/unit/mcp/errorsBoundary.test.ts`, `test/integration/httpRedirects.test.ts`, `test/unit/core/content/httpContentFetcher.test.ts` | §§6.7, 8.9 | Exercise the unified failure path, safe details and text parity. |
| `test/performance/i1a-offline.mjs`, `test/performance/i1b-offline.md` | §11.1 | Preserve the frozen scenarios and compare Git objects against the worktree using each revision's own worker. |
| `test/performance/i1b-mutations.md` | §§10–11 | Records each tested mutation and the specific test that detected it. |
| `test/performance/i1b-evidence.md` | §§10–11 | Maps the changes, release checks and open work. |

## Choices where the design allowed alternatives

| Choice | Alternative considered | Reason |
| --- | --- | --- |
| A 43-character HMAC-SHA256 handle names a server-held AES-256-GCM snapshot with a fixed five-minute lifetime. | A self-contained token with encrypted arguments | Keeping all arguments and document text server-side allows immediate revocation, stable replay and a short fixed token. A restart loses the keys and state. |
| 256 handles and 16 MiB encrypted bytes per scope, 1,024 handles and 32 MiB globally. Pages in a chain share one snapshot. | Evicting live chains to serve new requests | Quota exhaustion yields explicit continuation unavailability and leaves existing eligible handles usable. The counts bound handle overhead separately from ciphertext. |
| Transport identity plus server session ID when available, data directory, configuration generation and fixed policy and representation versions | Caller-supplied scope or a URL alone | Only server context can authorize continuation. Configuration reload revokes earlier decisions even if values later match. Bulk purges with no reliable URL revoke all handles conservatively. |
| Chunk index and UTF-16 offset per query, cut only at code-point boundaries | Whole-chunk pages only | A single chunk can exceed the remaining delivery budget. This permits progress without changing the chunk ID or replaying options. Literal windows remain atomic. Search, literal windows and images report explicit truncation when they have no continuation. |
| Keep `includeMetadata` as a deprecated no-op. Use fixed warning text and a typed projection. | Returning the prior provider or metadata object, or immediately removing the argument | Existing callers retain the input shape without leaking provider or DOM data. |
| Report I1a policy identity and `not_scanned` for modalities without a scanner. Use a conditions array and independent coverage fields. | Inferring successful inspection from retrieval or choosing one primary condition | Retrieval cannot establish inspection coverage. A miss can coexist with a partial semantic index. |
| Count UTF-8 bytes rounded up at four bytes per token. Measure the serialized body in both positions, including outer string expansion and framing, and subtract only base64 data for the text limit. | Approximating from unescaped payload characters | Both representations, escaping, notices, capability metadata and image descriptions consume space. Count the logical envelope separately once. |
| Keep the existing MCP protocol error for bad parameters and unknown tools, with fixed recovery data. | Treat malformed MCP calls as successful tool invocations | Preserves protocol error handling. Every emitted tool result, including tool failures, uses the permanent envelope. |

## Fixture costs

The measured logical object contains security, delivery including the estimate itself, and notice. Ordinary success used 356 UTF-8 bytes or 89 estimated tokens. A deferred source used 605 bytes or 152 tokens. Eight source records with one finding each used 2,529 bytes or 633 tokens. The latter preserves required information within 4,096 bytes. The cap tests vary each dimension independently because 2,000 estimated tokens normally binds before 24 KiB. End-to-end tests also exercise actual serialized results.

## Round 1 verification

The required commands were run from the worktree root on Node 26.12.1. All five exited successfully.

| Check | Result |
| --- | --- |
| `npm run format:check` | All matched files passed |
| `npm run lint` | No errors or warnings |
| `npm run typecheck` | Both TypeScript checks passed |
| `npm run build` | JavaScript bundle and declaration generation passed |
| `npm test -- --runInBand` | 61 suites passed, one skipped, 62 total. 779 tests passed, 37 skipped, 816 total. Zero failed and zero snapshots. |

Both HTTP 200 and HTTP 503 streaming 40 MiB cases returned bounded limit errors without a cursor. The compressed eligible read reached the final marker in one HTTP fetch across multiple cursor-only calls. The suite also checks argument consistency, handle validity, revocation, replacement, retention and inspection status. The tests compare the parsed first text block to structured content.

The [mutation table](i1b-mutations.md) reports 113 detected targets across 112 distinct production changes. The [offline comparison](i1b-offline.md) includes every paired p95, completion count, first-pass call count and ordinary envelope maximum. The opt-in live browser suite was skipped. The previous Chromium sandbox probe on this machine was unsuccessful.
