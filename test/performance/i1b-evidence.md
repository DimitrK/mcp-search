# I1b implementation and release checks

The comparison starts at `47beb0b` on `feat/security-i1b` in the dedicated I1b worktree. The design reference is injection-design.md v5.1. The changes do not modify outbound code, the I1a policy, acquisition limits, gate, capabilities or diagnostics. They introduce no durable content store or scanner.

## Release status

**The §11.1 cached latency gate failed.** The final series against 47beb0b completed 12 of 12 tasks in 12 first-pass calls in every pair. The largest ordinary envelope was 90 estimated tokens. The final median paired p95 increase was 32.93%, above the 15% threshold. The preceding two comparisons measured 51.71% and 38.79%. All series are retained in the [benchmark record](i1b-offline.md).

Remaining I1b work is to reduce cached end-to-end latency and rerun the frozen five-pair benchmark. In the pair corresponding to the final median change, baseline p95 was 0.312674 ms and I1b was 0.415635 ms. At that baseline the target is 0.359575 ms, a gap of about 56 microseconds. Profiling highlighted schema validation and serialization. This implementation keeps the final validator and per-call budget checks on every response. It reuses immutable server fields without introducing a cache of client responses or query arguments.

## Implementation by file

Paths in this table are relative to `src/`.

| File | Design | Change |
| --- | --- | --- |
| `config/constants.ts` | §§8, 11 | Describes the new wire contract and tool-specific behavior in discovery. |
| `config/environment.ts` | §9 | Accepts a positive evidence allowance up to 2,400 tokens. |
| `core/content/findOnPage.ts` | §11.1 | Uses bounded native literal search for short ASCII patterns on small pages. Keeps the Unicode fallback, overlapping matches and original UTF-16 offsets. |
| `core/errors/index.ts` | §8.9 | Defines fixed codes and recovery classes, preserves them in minimal errors and retires the standalone error serializer. |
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
| Count UTF-8 bytes rounded up at four bytes per token. Serialize the entire MCP result for text capacity and subtract only base64 data. | Approximating from unescaped payload characters | Both representations, escaping, notices, capability metadata and image descriptions consume space. Count the logical envelope separately once. |
| Keep the existing MCP protocol error for bad parameters and unknown tools, with fixed recovery data. | Treat malformed MCP calls as successful tool invocations | Preserves protocol error handling. Every emitted tool result, including tool failures, uses the permanent envelope. |

## Fixture costs

The measured logical object contains security, delivery including the estimate itself, and notice. Ordinary success used 356 UTF-8 bytes or 89 estimated tokens. A deferred source used 605 bytes or 152 tokens. Eight source records with one finding each used 2,529 bytes or 633 tokens. The latter preserves required information within 4,096 bytes. The cap tests vary each dimension independently because 2,000 estimated tokens normally binds before 24 KiB. End-to-end tests also exercise actual serialized results.

## Verification

The required commands were run from the worktree root on Node 26.12.1. All five exited successfully.

| Check | Result |
| --- | --- |
| `npm run format:check` | All matched files passed |
| `npm run lint` | No errors or warnings |
| `npm run typecheck` | Both TypeScript checks passed |
| `npm run build` | JavaScript bundle and declaration generation passed |
| `npm test -- --runInBand` | 61 suites passed, one skipped, 62 total. 754 tests passed, 37 skipped, 791 total. Zero failed and zero snapshots. |

Both HTTP 200 and HTTP 503 streaming 40 MiB cases returned bounded limit errors without a cursor. The compressed eligible read reached the final marker in one HTTP fetch across multiple cursor-only calls. Negative cases include argument widening, tampering, revocation, staleness, disabled retention and failed inspection. The tests compare the parsed first text block to structured content.

The [mutation table](i1b-mutations.md) reports all 90 targeted failures across 89 distinct production changes. The [offline comparison](i1b-offline.md) includes every paired p95, completion count, first-pass call count and ordinary envelope maximum. Browser integration checks are opt-in. The local Chromium sandbox probe failed, so live browser behavior remains unverified on this machine. No unsandboxed fallback was used.
