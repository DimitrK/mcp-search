# I1b mutation evidence

The clean round 1 run detected all **113 of 113** mutation and test pairs across 112 distinct changes. Rows 4 and 26 exercise the same allowance at different levels. The original 90 controls keep their IDs. Rows 17, 37 and 74 follow the new measurement and rendering expressions. Row 34 checks immediate quota release because the generation check can independently refuse an obsolete handle.

Each target used a fresh source copy, one substitution, the repository test setup and mocks, and the indicated Jest title filter with isolated TypeScript transpilation. The run checked each copy against the original plus that substitution and inspected Jest JSON for the named failed test. Row 101 failed with the expected publication error `limit_exceeded`. All other rows produced assertion failures. Row 109 exercises two inconsistent cases. No compilation, setup or timeout failure counted. Earlier scratch attempts with incomplete test dependencies were discarded in full.

Tests marked `integration` are in `test/integration/securityI1b.test.ts`. The two handler suites live in `test/unit/handlers`. The remaining suites live in `test/unit/mcp`. Production file paths are relative to `src` and omit the TypeScript extension.

| ID | Control in production | Single mutation | Suite | Failing test |
| ---: | --- | --- | --- | --- |
| 1 | `mcp/results/publish` | `envelopeBytes <= caps.envelope` → `true` | `results` | `logical cap ±1` |
| 2 | `mcp/results/publish` | `textBytes <= caps.text` → `true` | `results` | `text cap ±1` |
| 3 | `mcp/results/publish` | `totalBytes <= caps.total` → `true` | `results` | `serialized cap ±1` |
| 4 | `mcp/results/publish` | `evidenceTokens <= getEnvironment().MAX_EVIDENCE_TOKENS` → `true` | `results` | `pool cap ±1` |
| 5 | `mcp/results/publish` | `peak <= caps.source` → `true` | `results` | `source cap ±1` |
| 6 | `mcp/results/publish` | `estimated <= caps.tokens` → `true` | `results` | `tokens cap ±1` |
| 7 | `mcp/results/envelope` | `s.classification === first.classification` → `true` | `results` | `no inheritance across {"classification":"public"}` |
| 8 | `mcp/results/envelope` | `s.decision === first.decision` → `true` | `results` | `no inheritance across {"decision":"allow"}` |
| 9 | `mcp/results/envelope` | `s.coverage.text === first.coverage.text` → `true` | `results` | `no inheritance across {"coverage":{"text":"complete","metadata":"not_scanned","image":"not_scanned"}}` |
| 10 | `mcp/results/envelope` | `s.coverage.image === first.coverage.image` → `true` | `results` | `no inheritance across {"coverage":{"text":"not_scanned","metadata":"not_scanned","image":"complete"}}` |
| 11 | `mcp/results/envelope` | `s.coverage.metadata === first.coverage.metadata` → `true` | `results` | `no inheritance across {"coverage":{"text":"not_scanned","metadata":"complete","image":"not_scanned"}}` |
| 12 | `mcp/results/envelope` | `!s.findings?.length &&` → `true &&` | `results` | `no inheritance across {"findings":[{"code":"instruction_like_text","representation":"extracted_text","unit":"utf16","offset":5,"length":6}]}` |
| 13 | `mcp/results/envelope` | `!s.findingsOmitted` → `true` | `results` | `no inheritance across {"findingsOmitted":1}` |
| 14 | `mcp/results/envelope` | `sources.map(s => s.classification)` → `sources.filter(eligible).map(s => s.classification)` | `results` | `withheld classification contributes to aggregate` |
| 15 | `mcp/results/envelope` | `source.findingsOmitted += source.findings.length;` → deleted | `results` | `optional finding overflow keeps omission count` |
| 16 | `mcp/results/envelope` | `decision: first.decision` → `decision: 'allow'` | `results` | `host decisions survive compact encoding 0` |
| 17 | `mcp/results/publish` | `bothCopies(json) +` → `Buffer.byteLength(json) +` | `results` | `escaped UTF-8 bytes include both representations` |
| 18 | `mcp/results/publish` | `!linked(plan, parsed.data.payload)` → `false` | `results` | `closed validator rejects {"sourceId":"s2"}` |
| 19 | `mcp/results/contract` | `read = z.strictObject` → `read = z.object` | `results` | `closed validator rejects {"raw":"private"}` |
| 20 | `mcp/results/envelope` | `!Object.values(s.coverage).includes('failed')` → `true` | `results` | `no evidence linked to a failed inspection` |
| 21 | `mcp/results/publish` | `total - (image?.data.length ?? 0)` → `total` | `allocation` | `image bytes count only against the serialized limit` |
| 22 | `mcp/results/allocation` | `caps.floor * 4` → `0` | `allocation` | `floor survives competition from the first query` |
| 23 | `mcp/results/allocation` | `b[0].score - a[0].score` → `0` | `allocation` | `score wins remaining capacity even in second position` |
| 24 | `mcp/results/allocation` | `!allowed.has(offer.sourceId)` → `false` | `allocation` | `failed inspection never enters selection` |
| 25 | `mcp/results/publish` | `bySource.get(id) ?? 0` → `0` | `allocation` | `duplicate evidence across queries shares one source cap` |
| 26 | `mcp/results/publish` | `evidenceTokens <= getEnvironment().MAX_EVIDENCE_TOKENS` → `true` | `allocation` | `configured evidence allowance beats the preference` |
| 27 | `mcp/results/envelope` | `conditions.add('semantic_coverage_partial')` → `void 0` | `allocation` | `coexisting method coverage and delivery conditions survive both channels` |
| 28 | `core/security/continuations` | `s.scope !== scopeId(session)` → `false` | `cursors` | `opaque handle reconstructs only the original session state` |
| 29 | `core/security/continuations` | `configurationGeneration(),` → `0,` | `cursors` | `revocation survives restoration of identical settings` |
| 30 | `core/security/continuations` | `if (!flows().retain) return;` → deleted | `cursors` | `retention permission is necessary at issuance` |
| 31 | `core/security/continuations` | `if (snapshot.expires <= now)` → `if (false)` | `cursors` | `expiry is absolute even across replays` |
| 32 | `core/security/continuations` | `replacementHash !== snapshot.hash` → `false` | `cursors` | `refresh rejects superseded content of the same normalized document` |
| 33 | `core/security/continuations` | `document && document !== snapshot.document` → `false` | `cursors` | `a different document cannot invalidate this handle` |
| 34 | `core/security/continuations` | `remove(key, replacementHash ? 'cursor_stale' : 'cursor_revoked')` → `void 0` | `cursors` | `purge releases the full handle quota immediately` |
| 35 | `core/security/continuations` | `.update(JSON.stringify(position))` → deleted | `cursors` | `a different position needs its own authenticator` |
| 36 | `core/security/continuations` | `budget.charge('chunks', s.chunks);` → deleted | `cursors` | `replay charges work each time` |
| 37 | `core/security/continuations` | `budget.charge('textBytes', s.textBytes);` → deleted | `cursors` | `replay charges work each time` |
| 38 | `core/security/continuations` | `count >= 256` → `false` | `cursors` | `scope handle quota` |
| 39 | `core/security/continuations` | `entries.size >= 1024` → `false` | `cursors` | `global handle quota` |
| 40 | `core/security/continuations` | `local + extra > 16 * 1024 * 1024` → `false` | `cursors` | `per-scope byte quota is independent of handle count` |
| 41 | `core/security/continuations` | `total + extra > 32 * 1024 * 1024` → `false` | `cursors` | `global byte quota across scopes` |
| 42 | `core/errors/index` | `cursor_revoked: 'none',` → `cursor_revoked: 'invalid',` | `results` | `cursor_revoked recovery` |
| 43 | `core/errors/index` | `cursor_stale: 'narrow_request',` → `cursor_stale: 'invalid',` | `results` | `cursor_stale recovery` |
| 44 | `core/errors/index` | `classification_deferred: 'requires_operator',` → `classification_deferred: 'invalid',` | `results` | `classification_deferred recovery` |
| 45 | `core/errors/index` | `credential_detected: 'none',` → `credential_detected: 'invalid',` | `results` | `credential_detected recovery` |
| 46 | `core/errors/index` | `blocked_address: 'none',` → `blocked_address: 'invalid',` | `results` | `blocked_address recovery` |
| 47 | `core/errors/index` | `endpoint_denied: 'none',` → `endpoint_denied: 'invalid',` | `results` | `endpoint_denied recovery` |
| 48 | `core/errors/index` | `capability_unavailable: 'use_alternative',` → `capability_unavailable: 'invalid',` | `results` | `capability_unavailable recovery` |
| 49 | `core/errors/index` | `embedding_unavailable: 'use_alternative',` → `embedding_unavailable: 'invalid',` | `results` | `embedding_unavailable recovery` |
| 50 | `core/errors/index` | `limit_exceeded: 'narrow_request',` → `limit_exceeded: 'invalid',` | `results` | `limit_exceeded recovery` |
| 51 | `core/errors/index` | `network_error: 'retry_later',` → `network_error: 'invalid',` | `results` | `network_error recovery` |
| 52 | `core/errors/index` | `rate_limited: 'retry_later',` → `rate_limited: 'invalid',` | `results` | `rate_limited recovery` |
| 53 | `handlers/webSearch` | `const url = normalizeUrl(raw.link);` → `const url=raw.link;` | `webSearch` | `normalized duplicates share one evidence allowance` |
| 54 | `handlers/webSearch` | `if (!fits(plan)) { items.pop();` → `if (false) { items.pop();` | `webSearch` | `source overflow stops admission and reports truncation` |
| 55 | `handlers/webSearch` | `link: raw.link,` → `link:raw.link,security:raw.security,` | `webSearch` | `provider cannot inject a decision` |
| 56 | `handlers/readFromPage` | `if (classification() === 'confidential')` → `if (false)` | `integration` | `confidential source withheld before lexical fallback` |
| 57 | `handlers/readFromPage` | `ContinuationInput.safeParse(args)` → `ContinuationInput.strip().safeParse(args)` | `integration` | `cursor plus a new URL is rejected before fetching` |
| 58 | `core/security/continuations` | `retired.get(key) ?? 'invalid_cursor'` → `'cursor_stale'` | `integration` | `tampering does not trigger a fallback fetch` |
| 59 | `mcp/results/pages` | `if (flows().retain) plan.cursor` → `if (false) plan.cursor` | `integration` | `compressed below both transport ceilings continues from a cursor alone` |
| 60 | `mcp/results/publish` | `budget.meter('envelopeBytes', bytes);` → deleted | `integration` | `ranked replay preserves query and charges page and output again` |
| 61 | `mcp/results/publish` | `budget.meter('evidenceTokens', cost.tokens);` → deleted | `integration` | `ranked replay preserves query and charges page and output again` |
| 62 | `mcp/results/publish` | `budget.meter('resultBytes', total);` → deleted | `integration` | `ranked replay preserves query and charges page and output again` |
| 63 | `mcp/results/publish` | `conditions: unavailable ? ['source_unavailable'] : []` → `conditions: []` | `integration` | `HTTP failure is source_unavailable` |
| 64 | `mcp/results/pages` | `conditions: payload.queries.some(q => q.outcome) ? ['no_relevant_content'] : []` → `conditions: []` | `integration` | `only an eligible miss is no_relevant_content` |
| 65 | `handlers/readFromPage` | `embeddedChunks: 0` → `embeddedChunks: 1` | `integration` | `partial semantic coverage coexists with full lexical retrieval` |
| 66 | `handlers/readFromPage` | `partial.embeddedChunks = candidates.length;` → `partial.embeddedChunks = 1;` | `readFromPage` | `lexical evidence survives outside the 30 of 186 embedded chunks` |
| 67 | `handlers/readFromPage` | `const matches = results.map(c => linked.get(c.id) ?? c);` → `const matches = results.filter(c=>linked.has(c.id));` | `readFromPage` | `lexical evidence survives outside the 30 of 186 embedded chunks` |
| 68 | `handlers/webSearch` | `Object.assign(source, record(sourceId, error.code));` → `void 0;` | `webSearch` | `a later failed inspection withholds every alias but leaves independent evidence` |
| 69 | `core/security/continuations` | `replacementHash ? 'cursor_stale' : 'cursor_revoked'` → `'cursor_revoked'` | `integration` | `stale cursor retrieves nothing after a replacement` |
| 70 | `mcp/results/envelope` | `recovery: recovery.more_available` → `recovery: undefined` | `integration` | `compressed below both transport ceilings continues from a cursor alone` |
| 71 | `mcp/results/envelope` | `conditions.add('more_available')` → `void 0` | `integration` | `compressed below both transport ceilings continues from a cursor alone` |
| 72 | `mcp/results/envelope` | `conditions.add('withheld')` → `void 0` | `integration` | `confidential source withheld before lexical fallback` |
| 73 | `mcp/results/envelope` | `'Untrusted web data.'` → `''` | `integration` | `compressed below both transport ceilings continues from a cursor alone` |
| 74 | `mcp/results/publish` | `header.prefix + json + '}' : json` → `header.prefix + json + '}' : JSON.stringify({...body,notice:'divergent'})` | `results` | `escaped UTF-8 bytes include both representations` |
| 75 | `mcp/results/publish` | `budget.meter('resultTextBytes', textBytes);` → deleted | `results` | `escaped UTF-8 bytes include both representations` |
| 76 | `mcp/results/envelope` | `findingsOmitted: sources.reduce<number>((sum, s) => sum + s.findingsOmitted, 0)` → `findingsOmitted: 0` | `results` | `optional finding overflow keeps omission count` |
| 77 | `core/errors/index` | `invalid_cursor: 'none',` → `invalid_cursor: 'invalid',` | `results` | `invalid_cursor recovery` |
| 78 | `core/errors/index` | `inspection_failed: 'none',` → `inspection_failed: 'invalid',` | `results` | `inspection_failed recovery` |
| 79 | `mcp/results/publish` | `budget.meter('resultTokens', tokens(textBytes));` → deleted | `integration` | `ranked replay preserves query and charges page and output again` |
| 80 | `core/security/continuations` | `replacementHash !== snapshot.hash` → `true` | `cursors` | `unchanged content remains eligible on refresh` |
| 81 | `core/security/continuations` | `let id = sessions.get(transport);` → `let id = "shared";` | `cursors` | `stdio transport replacement rotates session` |
| 82 | `mcp/results/envelope` | `!plan.conditions?.length &&` → `true &&` | `results` | `ordinary page fields cannot mask {"conditions":["no_relevant_content"]}` |
| 83 | `mcp/results/envelope` | `!plan.truncated &&` → `true &&` | `results` | `ordinary page fields cannot mask {"truncated":true}` |
| 84 | `mcp/results/envelope` | `plan.retrieval?.semanticCoverage !== 'partial'` → `true` | `results` | `ordinary page fields cannot mask {"retrieval":{"method":"hybrid","semanticCoverage":"partial","lexicalCoverage":"complete","totalChunks":2,"embeddedChunks":1}}` |
| 85 | `mcp/results/envelope` | `!plan.error &&` → `true &&` | `results` | `ordinary page fields cannot mask {"error":{"code":"timeout","message":"The request timed out.","recovery":"retry_later"}}` |
| 86 | `mcp/results/publish` | `payload.matches.every(m => m.sourceId === payload.sourceId)` → `true` | `results` | `literal windows cannot switch source` |
| 87 | `mcp/results/publish` | `+ Buffer.byteLength(m.context);` → `;` | `results` | `literal evidence includes repeated context, heading and title` |
| 88 | `mcp/results/publish` | `for (const heading of m.sectionPath) bytes += Buffer.byteLength(heading);` → deleted | `results` | `literal evidence includes repeated context, heading and title` |
| 89 | `mcp/results/publish` | `payload.title ? Buffer.byteLength(payload.title) : 0` → `0` | `results` | `literal evidence includes repeated context, heading and title` |
| 90 | `mcp/results/publish` | `Buffer.byteLength(m.text) +` → deleted | `results` | `literal evidence includes repeated context, heading and title` |
| 91 | `core/security/continuations` | `current.id !== snapshot.generation \|\|` → `false \|\|` | `cursors` | `purge releases the full handle quota immediately` |
| 92 | `core/security/continuations` | `else if (!replacementHash) generations.delete(document);` → `else if (!replacementHash) void 0;` | `integration` | `purge during progress 100 prevents late issuance` |
| 93 | `handlers/readFromPage` | `extraction.markdownContent, metadata.title` → `extraction.textContent, metadata.title` | `integration` | `href-only replacement invalidates the old Markdown chain` |
| 94 | `core/security/continuations` | `ids.add(chunk.id);` → `ids.add(String(ids.size));` | `integration` | `two query occurrences of one extracted chunk resume under MAX_CHUNKS one` |
| 95 | `core/security/continuations` | `ids.size > limits.chunks` → `false` | `cursors` | `two distinct chunks cannot be issued against a one-chunk replay limit` |
| 96 | `core/security/continuations` | `work > limits.textBytes` → `false` | `cursors` | `UTF-8 reconstruction work governs both issuance and replay` |
| 97 | `core/security/continuations` | `budget.charge('textBytes', s.textBytes);` → `budget.charge('textBytes', s.encrypted.length);` | `cursors` | `UTF-8 reconstruction work governs both issuance and replay` |
| 98 | `mcp/results/publish` | `item.link,` → deleted | `allocation` | `a provider link alone can exceed the source ceiling` |
| 99 | `mcp/results/publish` | `const textBytes = total -` → `JSON.stringify(output); const textBytes = total -` | `results` | `cached literal publication serializes evidence once and meters every escaped byte` |
| 100 | `mcp/results/contract` | `matches: z.array( z.strictObject` → `matches: z.array( z.object` | `results` | `ordinary literal path rejects undeclared nested fields after a valid call` |
| 101 | `mcp/results/publish` | `trimFindings(plan, () => assemble(plan, false, image).ok)` → `trimFindings(plan)` | `results` | `combined response cost trims findings below the logical cap` |
| 102 | `handlers/webSearch` | `if (sourceUnavailable(error.code))` → `if (true)` | `integration` | `local page exhaustion is partial retrieval without source unavailability` |
| 103 | `handlers/webSearch` | `reportFailure(error);` → `conditions.push('source_unavailable');` | `webSearch` | `provider budget error is local even if no query succeeded` |
| 104 | `handlers/webSearch` | `allocate(plan, [offers], true);` → `void 0;` | `webSearch` | `admission reserves enriched evidence for both queries before more links` |
| 105 | `handlers/webSearch` | `c.score ?? 0.5` → `0.1` | `webSearch` | `a stronger chunk outranks a long provider snippet` |
| 106 | `mcp/results/pages` | `payload.title = null;` → `payload.title = title;` | `allocation` | `literal match and context outrank the optional title` |
| 107 | `handlers/webSearch` | `if (!flows().search)` → `if (!flows().search \|\| classification() === 'confidential')` | `integration` | `advertised provider-only search stays available for confidential documents` |
| 108 | `handlers/webSearch` | `if (enrich && confidential)` → `if (false)` | `integration` | `confidential enrichment is withheld without fetching the document` |
| 109 | `mcp/results/contract` | `return ( more === !!d.cursor` → `return true \|\| ( more === !!d.cursor` | `results` | `inconsistent or unissued continuation rejected {"conditions":["more_available"]}`, `inconsistent or unissued continuation rejected {"truncated":true,"conditions":["more_available"]}` |
| 110 | `mcp/results/publish` | `!issuedForRead(plan.cursor, body.payload.url)` → `false` | `results` | `inconsistent or unissued continuation rejected {"truncated":true,"cursor":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}` |
| 111 | `mcp/results/publish` | `peak <= caps.source` → `peak <= getEnvironment().MAX_EVIDENCE_TOKENS` | `results` | `the wire and per-source ceilings stay fixed when the evidence pool is reduced` |
| 112 | `mcp/results/publish` | `!linked(plan, parsed.data)` → `false` | `results` | `ordinary literal publication rechecks match linkage on every call` |
| 113 | `core/security/capabilities` | `state.provider !== provider` → `false` | `results` | `cached framing follows current provider authorization and exact byte cost` |

## Round 2

The first 113 entries describe the prior round. The following substitutions were tested individually against the round 2 candidate. The benchmark tests use synthetic observations and mock the process launcher. No mutation test runs a release measurement.

| ID | Finding | Single mutation | Regression |
| ---: | --- | --- | --- |
| 114 | #1 | Remove only `generations.get(s.document)?.id !== s.generation` from `resume`. | `cursors` keeps the authenticated entry and changes its generation. |
| 115 | #16 | Delete `literalHeaders.set(result, header)`. | `results` checks warm literal header validation and serialization. |
| 116 | #16 | Delete `framing.set(meta, bytes)`. | `results` checks warm capability framing validation and serialization. |
| 117 | #13 | Replace `env.MAX_ENVELOPE_BYTES` with `ceilings.envelopeBytes`. | `results` checks the reduced logical envelope boundary. |
| 118 | #13 | Replace `env.MAX_RESPONSE_BYTES` with `ceilings.resultTextBytes`. | `results` checks the reduced text byte boundary. |
| 119 | #13 | Replace `env.MAX_RESPONSE_TOKENS` with `ceilings.resultTokens`. | `results` checks the reduced text token boundary. |
| 120 | #13 | Replace `env.MAX_SOURCE_TOKENS` with `ceilings.sourceTokens`. | `results` checks the reduced aggregate source boundary. |
| 121 | #9 / #14 | Replace joint reservation with a map combining successive `reserve(plan, [group])` results. | `webSearch` rejects unequal four-query shares and loss of either 176-byte snippet. |
| 122 | #9 | Use an empty reservation map during extra link admission. | `webSearch` requires both enriched queries to retain at least 400 bytes when ten links compete per query. |
| 123 | #14 | Disable the provider fallback when the shared reference trial fails. | `webSearch` checks four expensive reference containers with affordable provider evidence. |
| 124 | #15 | Put `sectionPath` back into the trial chunk. | `webSearch` requires the seven-byte match, title and snippet despite the 3,200-byte heading. |
| 125 | #15 | Remove the `!offer.searchField` condition when ending a queue. | `webSearch` requires a smaller chunk, title and snippet after an unaffordable chunk. |
| 126 | #6 / #17 | Always run reference first. | `paired.test.ts` checks alternating process arguments. |
| 127 | #6 / #17 | Use the baseline as the control reference. | `paired.test.ts` checks ten candidate processes for the control. |
| 128 | #6 / #17 | Save only p95 alongside the variant identifiers. | `paired.test.ts` checks the stored ordered warmups and samples. |
| 129 | #6 / #17 | Report a pass inside the control spread. | `paired.test.ts` expects an inconclusive result for the synthetic in-range median. |
| 130 | #6 / #17 | Request the former `--pair` child mode. | `paired.test.ts` checks each of 20 independent variant launches. |
| 131 | #6 / #17 | Remove the smoke return before computing the timing report. | `paired.test.ts` checks that smoke returns only functional status. |
| 132 | Agent test | Set the wrapper timeout to 5,000 ms. | The round 2 assertion covered the wrapper argument only. See the corrected round 3 run below. |
| 133 | Agent test | Remove captured stdout from the message. | `runAgent` expects the startup message on rejected calls. |
| 134 | Agent test | Remove captured stderr from the message. | `runAgent` expects the child diagnostic on rejected calls. |

## Round 3

All five isolated mutations failed their named Jest assertions. Each substitution was restored before the next run. The corrected #132 checks the options received by the real promisified child launcher. The documentation check reads Markdown only.

| ID | Finding | Single mutation | Regression |
| ---: | --- | --- | --- |
| 135 | #18 | Stop after the first shared limit by replacing `!caps.includes(preference)` with `shared < preference`. | `webSearch.test.ts:999` received 1/60/0/0 snippet bytes instead of 1/20/20/20. |
| 136 | #19 | Replace `filter(o => o !== next)` with `filter(o => o.searchField !== 'chunk')`. | `webSearch.test.ts:1014` lost the best match at both 8,000 and 7,444 bytes. |
| 137 | #19 | Replace `blocked.length ? blocked :` with `false ? blocked :`. | `webSearch.test.ts:1039` lost the three affordable sibling matches when one reference was too large. |
| 132 | #20 | Change only `timeout: childTimeout` to `timeout: 5_000` in the child options. | `runAgent.test.ts:115` received 5,000 ms where it expected 30,000 ms after the child succeeded. |
| 138 | #21 | Restore only the final paragraph of `i1a-offline.md` from `88caf4a`. | `i1a-offline.test.ts:7` rejected the unqualified +8.59% gate claim. |

## Round 4

At a shared reservation boundary, try higher scores first and break ties by original query position. Within a query, keep the existing offer order for equal scores. Each trial includes earlier successful references and the first complete UTF-8 character of a new reference. Only failed openings move to the next offer. The original groups retain omitted offers so delivery reports truncation.

The handler fixtures use four 300-byte links, 500-byte snippets and 64-character IDs unless noted. Each row gives the actual serialized response size before and after the fix. The four counts in each cell are UTF-8 bytes in query order. Both output representations agreed. All these responses reported truncation.

| Case | Serialized bytes | At `3899628` | Round 4 |
| --- | ---: | --- | --- |
| #19, all IDs 64 characters | 7,444 | 0.99 matches 3/3/3/3, snippets 10/10/10/10 | Unchanged |
| #19, only the first ID extended to 142 characters | 7,444 | 0.99 matches 0/0/0/0, snippets 244/244/244/244 | 0.99 matches 3/3/3/0, snippets 49/48/48/51 |
| #22, four-byte `best` before three-byte `hit` | 7,444 | 0.999 matches 4/4/4/4, snippets 8/8/8/8 | Unchanged |
| #22, same offers below the four-reference minimum | 7,352 | 0.999 matches 0/0/0/0, 0.99 matches 2/2/1/1, snippets 0/0/0/0 | 0.999 matches 4/4/4/0, 0.99 matches 3/0/0/0, snippets 22/25/24/28 |

The longer ID costs 156 extra bytes across the two representations. Four full #19 matches would take 7,520 bytes before snippets. For #22 the test also checks the 7,356-byte minimum for one byte of each top match. At 7,352 bytes the extra 0.99 match in query one shares an existing container. A fourth top reference needs a new one.

Two earlier fixtures had assumed the entire tie would be dropped. At 8,000 bytes the four 0.99 matches now coexist with two complete 0.95 matches and 16/16/19/19 snippet bytes. With 600-character IDs, three queries retain 30/29/29 match bytes and the fourth receives 29 snippet bytes.

Each substitution below was applied alone to `src/mcp/results/allocation.ts` and restored before the next run. All five produced assertion failures in `test/unit/handlers/webSearch.test.ts` using `npm test -- --runInBand --runTestsByPath test/unit/handlers/webSearch.test.ts -t '<title filter>'`.

| ID | Finding | Single mutation | Failing assertion |
| ---: | --- | --- | --- |
| 139 | #19, #22 | Replace `deferred.push(entry)` with `deferred.push(...active.filter(a => a.opening && a.next.score === entry.next.score))`. | Both `a longer first ID` and `a tied first choice` reproduced the pre-fix losses shown above. |
| 140 | #19, #22 | Reverse the tiebreak from `a.i - b.i` to `b.i - a.i`. | Both tests lost the first query's top match and kept the fourth instead. |
| 141 | Score priority | Replace the score comparator and tiebreak with `a.i - b.i` alone. | `a higher score wins even` lost the last query's 0.999 match to the third query's 0.99 match. |
| 142 | UTF-8 ordering | Replace `value = first` with `value = ''` in the first-code-point trial. | `a higher score wins even` lost the four-byte character before score comparison. |
| 143 | Omission reporting | Replace `const candidates = groups.slice()` with `const candidates = groups`. | `an omitted tied reference` received `complete` when all four 10-byte snippets fit but one 142-character reference did not. |

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` exited successfully. The restored code passed `npm test -- --runInBand` with 63 suites passed and 1 skipped out of 64, 810 tests passed and 37 skipped out of 847, zero failures and zero snapshots. The offline latency measurement was not run.

## Round 5

The [round 5 order](i1b-evidence.md#round-5-allocation-9) supersedes round 4's use of offer order within a query. The handler tests use four 300-byte links, 500-byte snippets and three-byte `hit` matches. Each response below serialized to 7,444 bytes, with matching text and structured bodies, `budgetTruncated: true`, outcome `truncated` and reason `continuation_unavailable`. Counts are UTF-8 bytes in query order.

| Case | At `0ebaae0` | Round 5 |
| --- | --- | --- |
| #23, match scores | 0.999 / 0.99 / none / 0.98 | 0.999 / 0.99 / none / 0.99 |
| #23, ID bytes | 207 / 64 / 0 / 64 | 207 / 64 / 0 / 142 |
| #23, match bytes | 3 / 3 / 0 / 3 | 3 / 3 / 0 / 3 |
| #23, snippet bytes | 32 / 32 / 35 / 31 | 13 / 12 / 15 / 12 |
| #24, equal 0.99 scores, 64 copies of `a` or `b` per ID | Each query kept the first ID, `a` forward and `b` reversed | Each kept `a` in both orders |
| #24, match and snippet bytes in either order | 3 / 3 / 3 / 3 and 10 / 10 / 10 / 10 | Unchanged |

For #23, after Q1 reserves its 0.999 match, Q2's 467-byte ID at 0.999 no longer fits. Q2's 64-byte alternative at 0.99 takes priority over Q3's 207-byte ID at 0.99. Q4's 142-byte ID at 0.99 then fits. The extra 78 ID bytes replace 78 snippet bytes, or 156 bytes across both representations.

Each mutation ran alone against the three new tests in `test/unit/handlers/webSearch.test.ts` with `npm test -- --runInBand --runTestsByPath test/unit/handlers/webSearch.test.ts -t 'repricing an earlier|equal scores within|tied references on different'`. All three passed after restoration.

| ID | Finding | Single mutation | Failing assertion |
| ---: | --- | --- | --- |
| 144 | #23 | In `reserve`, change the `break` after `deferred = true` to `continue` to process the remaining openings before repricing. | `repricing an earlier fallback` reproduced the 0.98 fourth match and the old snippet sizes. |
| 145 | #24 | In `compareWithinQuery`, return only the ID length difference for tied references. | `equal scores within a query` and `tied references on different links` kept the 64-character `b` ID when offered first. |
| 146 | #24 | Remove only the ID length comparison, retaining lexicographic order. | `equal scores within a query` kept 65 zeroes over 64 copies of `a`, reducing every snippet from 10 to 9 bytes. |
| 147 | #24 | Sort ranked links only by the score of their first offer. | `tied references on different links` reserved the `b` link first. Both single-link cases still passed. |

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` passed. The first full `npm test -- --runInBand` run passed 63 suites with 1 skipped out of 64, and 813 tests with 37 skipped out of 850. There were zero failures and zero snapshots. The I1a integration suite passed on that run with no timeout or retry. The latency measurement was not run.

## Round 6

The [round 6 handler](i1b-evidence.md#round-6-allocation-9) tests reverse the same two Tavily links. Each has title `T`, snippet `S` and a 0.99 match containing `hit`. The IDs are 64 copies of `a` or `b`. Both links keep their titles and snippets. Each measurement counts the entire serialized response in UTF-8 bytes.

| Case | At `394222b`, forward / reversed | Round 6, forward / reversed | Bytes per response in all four runs |
| --- | --- | --- | ---: |
| #24, sole match with 1,223-byte links, provider scores of 1 and a 1,861-token result limit | a / b | a / a | 7,444 |
| #25, sole 256-byte heading with 26-byte links and a 100-token evidence pool | a / b | a / a | 3,594 |

Both references survive in `a`, `b` order for #25. The tests require byte-for-byte equality across each reversal, matching text and structured bodies, and delivery marked `truncated` with `budgetTruncated: true` and reason `continuation_unavailable`.

Each mutation ran alone in `src/handlers/webSearch.ts` with `npm test -- --runInBand --runTestsByPath test/unit/handlers/webSearch.test.ts -t 'tied provider|optional headings'`. The original code was restored after each run.

| ID | Change | Failing assertions | Failed / passed |
| ---: | --- | --- | ---: |
| 148 | Compare only the first offer of each link. | #24 kept the reversed link's `b` match. Both heading tests passed. | 1 / 2 |
| 149 | Remove the heading sort. | #25 kept the reversed link's `b` heading. The cross-query case kept Q1 at 0.98 ahead of Q2 at 0.99. | 2 / 1 |
| 150 | Remove the sort of unique normalized URLs before assigning source IDs. | Both reversals kept the correct evidence but swapped source IDs, failing response equality. | 2 / 1 |

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` passed. The first full `npm test -- --runInBand` run passed 63 suites with 1 skipped out of 64, and 816 tests with 37 skipped out of 853. There were zero failures and zero snapshots. The offline latency measurement was not run.

## Round 7

The [round 7 allocation](i1b-evidence.md#round-7-allocation-9) tests measure the entire serialized response in UTF-8 bytes. A/B and B/A denote the order of the two provider links. Letters stand for 64-character IDs. Each reproduction kept both titles and snippets. All three reported `truncated`, `budgetTruncated: true` and `continuation_unavailable`, with matching text and structured bodies. The fixed responses are byte-identical across each reversal.

| Case | `6295772` A/B | `6295772` B/A | Fixed A/B | Fixed B/A |
| --- | --- | --- | --- | --- |
| #24, retained reference | b · 7,444 | b · 7,444 | a · 7,444 | a · 7,444 |
| #26, retained references | a,c · 7,690 | a,c · 7,690 | a,b · 7,872 | a,b · 7,872 |
| #27, display fields | A · 3,756 | B · 3,756 | A · 3,756 | A · 3,756 |

For #24 the 307-token source allowance covers 1,228 bytes. After the 1,223-byte URL and one byte each for title and snippet, three bytes remain. The four-byte apple cannot open. At equal scores, a precedes b. In #26 the extra reference container costs 182 bytes more than retaining c beside a. The full response still fits under 8,000 bytes. In #27 both matches and A's heading survive. The 100-token pool permits one pair of display fields with default `minimal`.

Two additional tests cover a 0.999 opening followed by a 0.90 sibling competing with a 0.99 reference. One fails on the first code point and the other on a 4,000-byte ID. In the latter test even two empty items would exceed the result budget. The winning link must be able to displace the other URL and source record.

Each mutation ran separately with `npm test -- --runInBand --runTestsByPath test/unit/handlers/webSearch.test.ts -t 'global evidence selection|lock in the cost'` for 151–152 and `-t 'repricing an earlier'` for 153. The files were restored after each run.

| ID | Change | Detected by | Failed / passed |
| ---: | --- | --- | ---: |
| 151 | Restore the reservation and allocation paths from `6295772`, retaining the display sort. | #24 kept b, #26 kept a,c and both fallback tests kept the lower-scoring sibling. | 4 / 1 |
| 152 | Remove the display sort. | #27 reversed the display winner. | 1 / 4 |
| 153 | Omit the other queries' temporary item costs at the shared boundary. | The four-query repricing test lost an entire item. | 1 / 0 |

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` exited successfully. After restoration, `npm test -- --runInBand` passed on the first full run with zero failures. The offline latency measurement was skipped.

```text
Test Suites: 1 skipped, 63 passed, 63 of 64 total
Tests:       37 skipped, 821 passed, 858 total
Snapshots:   0 total
Time:        233.804 s
Ran all test suites.
```

## Round 8

The [handler property](../unit/handlers/searchAllocation.test.ts) uses xorshift32 with six seeds and zero-based indices 0 through 511 per seed. The seed and index initialize each fixture independently. Each fixture has 2–4 queries with 1–4 provider links each. It varies ties, ID lengths up to 4,000, multibyte openings, empty items, repeated URLs across queries and three budget limits. A page lookup uses the query and URL, independent of fetch order. The property compares the complete `JSON.stringify` result for the baseline and a seeded permutation of the provider query records and links. Every case gets one permutation, for 3,072 fixtures and 6,144 responses. No output fields are removed or sorted for the assertion.

Caller query position still determines both wire order and ties. Provider query records can arrive in any order for distinct queries. When enrichment is enabled, permutations keep the fourth link outside the three-link fetch window. When disabled, they include all four links. Changing the caller's query order, moving a link across the fetch cutoff or changing which duplicate query occurrence supplies a result can change the response.

Across 9,226 query groups and 22,949 link occurrences, all 3,072 fixtures changed provider query order. The 2,996 fixtures with at least one multi-link query also changed link order. The remaining 76 have only singleton link lists. In overlapping categories, 2,709 fixtures had a within-query provider score tie, 2,842 had distinct scores within a query, 2,379 had an item with no text, 1,653 repeated a URL, and 1,207 included a 4,000-character ID inside the enrichment window.

### Baseline at `49ee6cc`

The initial property run and a repeat with the point regressions gave the same 347 mismatches out of 3,072. The table records every failing index by the first difference. The diagnostic compares per-query sets with multiplicity after a wire mismatch. It checks returned links first (137), then provider text and references (20), then display labels (9). The remaining 181 differ in ordering with those values unchanged. A consistently wrong winner can pass this property, so the point tests also assert absolute winners and sizes.

| Seed | Links | Evidence | Display | Ordering |
| --- | --- | --- | --- | --- |
| 24 | 20, 23, 69, 92, 105, 138, 151, 171, 174, 195, 205, 221, 223, 227, 335, 368, 400, 458, 489 | 10, 45, 304, 455 | — | 32, 77, 112, 131, 148, 150, 204, 234, 246, 257, 296, 297, 341, 362, 375, 382, 396, 430, 445, 476, 484, 492 |
| 26 | 10, 12, 52, 84, 87, 126, 142, 171, 192, 196, 238, 257, 310, 313, 327, 336, 394, 435, 443, 446, 455, 477, 496, 501 | 264, 356, 447 | — | 25, 38, 48, 61, 82, 83, 90, 106, 113, 137, 144, 158, 176, 194, 210, 224, 259, 281, 284, 294, 295, 302, 329, 375, 381, 391, 393, 416, 425, 438, 508 |
| 27 | 4, 10, 24, 48, 50, 68, 95, 118, 119, 120, 131, 164, 247, 271, 279, 302, 323, 438, 439, 463, 487, 494, 495 | 2, 60, 152, 327, 483 | 80, 107 | 17, 30, 38, 63, 75, 83, 134, 139, 142, 156, 158, 172, 173, 224, 236, 249, 252, 307, 337, 343, 356, 366, 376, 384, 393, 401, 415, 455, 500, 506, 508 |
| 28 | 6, 30, 40, 58, 61, 89, 91, 111, 117, 123, 125, 147, 183, 200, 247, 287, 313, 367, 377, 430, 462, 476, 497 | 301, 441 | 312, 372, 398 | 7, 11, 19, 35, 52, 64, 86, 98, 118, 122, 149, 169, 180, 189, 229, 235, 256, 258, 262, 263, 266, 267, 388, 400, 414, 418, 423, 436, 444, 465, 474, 488, 494, 510 |
| 29 | 43, 80, 119, 143, 147, 215, 217, 275, 281, 287, 296, 308, 316, 320, 333, 407, 414, 438, 467, 497 | 203, 393 | 61, 300 | 16, 64, 81, 84, 88, 98, 122, 123, 127, 128, 132, 166, 174, 189, 214, 224, 233, 234, 289, 309, 328, 329, 331, 350, 355, 370, 387, 398, 417, 441, 452, 462, 465, 488, 509, 510 |
| 5408 | 24, 27, 101, 107, 127, 144, 156, 196, 215, 221, 253, 264, 265, 298, 329, 331, 338, 349, 362, 381, 411, 413, 424, 438, 453, 459, 488, 506 | 8, 15, 410, 415 | 477, 494 | 1, 46, 47, 48, 57, 72, 80, 106, 137, 158, 159, 190, 210, 218, 242, 255, 281, 292, 302, 310, 343, 352, 384, 446, 471, 496, 500 |

### Point regressions and isolated mutations

Run the property and all six point regressions with `npm test -- --runInBand --runTestsByPath test/unit/handlers/searchAllocation.test.ts`. Adding `-t '#2'` selects the six point tests. Each compares both channels, the complete response size and the truncation signal against a feasible control. The original handler regressions, including #25 on optional headings, remain in [webSearch.test.ts](../unit/handlers/webSearch.test.ts).

| Finding | At `49ee6cc` | Fixed | UTF-8 bytes before / after |
| --- | --- | --- | ---: |
| #24 | b | a | 4,642 / 4,642 |
| #26 | a,c | a,b | 7,716 / 7,898 |
| #27 | x labels at 0.985, references b,a,c | a labels at 0.999, references a,b,c | 3,628 / 3,628 |
| #28 | 500/300 text bytes | 400/400 text bytes | 4,858 / 4,858 |
| #29, four-byte opening | b,d | a,d | 3,168 / 3,170 |
| #29, shorter ID in the later query | b,c | a,d | 3,078 / 3,146 |

Each change below ran separately in `src/mcp/results/search.ts` with the six-test filter. After each run the source was restored and compared byte for byte with the original. All failures were assertion failures. Counts omit the six filtered-out property tests.

| ID | Finding and lines | Mutation | Observed failure | Failed / passed |
| ---: | --- | --- | --- | ---: |
| 154 | #24, 79–94 | Return the first nonempty reference without its fit check. | b displaced a at 4,642 bytes. | 1 / 5 |
| 155 | #26, 139–147 | Replace the first complete code point with an empty string in `opening`. | a,c at 7,716 bytes. #28 also fell to 500/300. | 2 / 4 |
| 156 | #27, 231–238 | Use `chunks[0]` as the display winner. | Reversing the page's references awarded x both labels at 3,628 bytes. | 1 / 5 |
| 157 | #28, 200–206 | Build provisional minima from all offers and price them with empty field maps. | 500/300 at 4,858 bytes. #26 also returned a,c. | 2 / 4 |
| 158 | #29, 179 | Remove the shared-source filter from fallback choices. | The equal-score test returned b,c at 3,078 bytes. The separate four-byte case still passed because its impossible opening was already filtered. | 1 / 5 |

### Verification

The restored selector passed all 3,072 generated comparisons with zero mismatches, all six point regressions and the existing search handler suite. On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` each exited 0. No latency run was performed. The first full `npm test -- --runInBand` exited 0 with zero failures.

```text
Test Suites: 1 skipped, 64 passed, 64 of 65 total
Tests:       37 skipped, 833 passed, 870 total
Snapshots:   0 total
Time:        335.886 s
Ran all test suites.
```

## Round 10

### Generator and baseline

The [handler property](../unit/handlers/searchAllocation.test.ts) retains the six original seeds, 512 indices per seed and complete response comparison. The additional generator checks the expected reference IDs in **each** response as well as equality of the complete serialized responses. A consistently wrong choice passes a permutation comparison alone.

The new streams use the tie score times 1,000 as the seed (990, 995 or 999). Each seed has 790 indices. For indices 0–629, cost is one plus the integer part of index divided by two. Even indices sweep a score-1 provider's text from 1 through 315 tokens plus its six-token URL against 314 tokens. Odd indices move that provider to another query and move the cost into the URL, leaving the opening affordable and the text within the shared preference. The other links tie at the seed score. For costs 1–300 the provider fields leave three bytes for a reference. At cost 301 the shortest fixture URL leaves two bytes, enough for a prefix. The four-byte apple cannot open in either case. At higher costs neither tied link can return text.

Indices 630–789 vary URL padding in four-byte increments from 0 to 124 bytes and share one URL across two to four queries. The earlier query wins a score tie. Its eight-token choice leaves six tokens for the next query, plus seven for each additional query before padding. When additional queries score 1 they keep their own matches. When they tie with the earlier queries the final query can use its six-token alias to let an earlier query keep a seven-token match. These fixtures check both unused and winning aliases.

| Category | Fixtures | Wrong winners at `a24fab1` | Wire differences on permutation |
| --- | ---: | ---: | ---: |
| Original six seeds | 3,072 | No absolute winner assertion | 0 |
| Apple with a fallback on the same link | 945 | 903 | 0 |
| Apple alone, affordable reference on a sibling link | 945 | 903 | 0 |
| Unused low-scoring alias | 288 | 288 | 0 |
| Contested alias needed by a later query | 192 | 192 | 0 |
| Total | 5,442 | 2,286 | 0 |

The combined generator covers 13,597 query groups and 32,171 link occurrences. All 4,497 multi-query fixtures changed provider query order. All 5,366 fixtures with a multi-link group changed link order within the existing enrichment window. The other 76 fixtures have only singleton link lists.

### Point regressions

Each cell gives forward and reversed IDs and UTF-8 bytes for the entire response. Both controls retained their expected IDs at the same sizes in both orders. `49ee6cc` is the production parent before the previous search allocation change.

| Case | `49ee6cc` | `a24fab1` | Fixed |
| --- | --- | --- | --- |
| #24, score-1 provider and a four-byte reference | b / b · 5,200 | b / b · 5,200 | a / a · 5,200 |
| #29, additional 0.70 alias for X | a,x / a,x · 3,148 | c,d / c,d · 3,148 | a,x / a,x · 3,148 |

A further #24 test puts the seven-token provider in a second query at score 0.5. Its protected text counts against the pool. At 314 tokens only a survives. At 315 tokens the apple opens and b follows it.

### Scope of permutation checks

Caller query order still determines score ties. A provider reorder that crosses the requested results limit or the first three enrichment positions can change the candidate set. The test only permutes links within those boundaries.

Two separate review probes outside the repository suite still fail their stronger invariance assertions. In #30, duplicate links with a missing score and an explicit 0.5 tie on all comparison keys. Stable input order decides which representation is used first. The serialized score costs space, leaving 1,038 versus 1,025 snippet bytes at the same 4,000-byte result size. In #31 the same inspection and HTTP failures produce the same two conditions, `withheld` and `source_unavailable`, in fetch order.

### Mutation gate

Each run used an isolated archive of `984cc0f` and the complete 18-test allocation file. Both substitutions were in `src/mcp/results/search.ts`. The two sets of generated failures are disjoint. Their union equals the pre-fix failure indices for every seed.

| Substitution | Original permutation failures | Extended winner failures | Point failures | Jest failed / passed |
| --- | ---: | ---: | --- | ---: |
| #24, pass an empty selection to `tieWinner` instead of the measured prefixes | 0 | 1,806 | Earlier provider and lower-scored reservation both gave b | 5 / 13 |
| #29, filter every source offered to another query out of provisional choices | 0 | 480 | Unused alias gave c,d at 3,148 bytes | 4 / 14 |
| Unmodified selector | 0 | 0 | None | 0 / 18 |

The extended property alone catches both substitutions at all three scores. Neither substitution changes the wire across permutations. Absolute winners are essential to this check.

### Verification

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` exited 0. Prettier also passed on the allocation test. All 3,072 original generator outputs, including permutations, matched the generator at `a24fab1` byte for byte. The full `npm test -- --runInBand` exited 0. No latency run was performed.

```text
Test Suites: 1 skipped, 64 passed, 64 of 65 total
Tests:       37 skipped, 839 passed, 876 total
Snapshots:   0 total
Time:        516.833 s
```

## Round 11

### Allocation and reporting

[Search](../../src/mcp/results/search.ts) builds the list after all eligibility decisions. The comparator is `rank(a, b, a.link.group - b.link.group) || byLink(a.link, b.link)`. The key compares descending score (default 0.5), caller query position, reference before provider, ID length, ID, text, section path and deterministic link content. Equal provider copies preserve multiplicity. A title precedes its snippet. The implicit and explicit neutral score both use the compact omitted form.

[Allocation](../../src/mcp/results/allocation.ts) advances one cursor per query through that ranking. While queries compete for their first 400 UTF-8 bytes, the least served queries have the next available allowance, with score and query position deciding among them. This can put a lower-scored query's first scalar ahead of another query's second scalar. After the preference, score and query position alone govern growth. Prefix sizing batches increments on already admitted fields. A failed opening advances the cursor without spending any bytes. Paged reads stop at the first incomplete prefix.

The reference container allowance is computed once from the complete list. It subtracts minimum serialized item framing per active query and security records common to all its candidates from the text ceiling. This structural bound applies to reference containers only. Every actual selection must also pass the ordinary publication checks, including escaping, both copies, per-source rounding and all shared-source limits. Identical higher-ranked provider text is associated with a matching admitted reference when rendering, so a failed opening cannot give its sibling that text.

Removed `reserve`, its trial resets, caps and deferred fallback loop, the `reserved` map and second growth queues in `allocateOffers`. Removed `first`, `opening`, `openings`, recursive `canComplete`, `preferenceOpenings`, `preceding`, `tieWinner`, and the reranking, splicing and repeated allocation in `allocateRanked`. Budget-withheld fields cause `truncated`. Under v5.4 §8.7 the wire condition `withheld` and source counts still describe policy decisions. Conditions are sorted after deduplication.

### Generator

The [handler property](../unit/handlers/searchAllocation.test.ts) retains the original generators and assertions byte for byte from the independent streams through the last round 10 test. Each fixture compares two full responses. New fixtures vary URL padding in eight four-byte steps, one-token changes on either side of the boundary, and provider titles T, π and 界. The intervention scores are 0.991 through 0.994 between 0.995 providers and 0.99 references. The opening widths run from one through four UTF-8 bytes. The neutral pairs sweep 999 through 1,022 result tokens and check exact snippet lengths as well as equality.

| Category | Fixtures | Failures at `69da2a0` | Failures after |
| --- | ---: | ---: | ---: |
| Six permutation seeds | 3,072 | 0 | 0 |
| Original winner boundaries | 2,370 | 0 | 0 |
| Intervening provider | 288 | 96 | 0 |
| Title and reference opening | 288 | 128 | 0 |
| Absent and explicit neutral scores | 72 | 72 | 0 |
| Total | 6,090 | 296 | 0 |

For #32 the 29-byte URL and 界 occupy eight tokens. Without U, X used the other six. Adding U at the parent left just A and S, nine tokens at 2,104 bytes. The fixed A and X use 14 tokens at 2,900 bytes. For #24 the 0.994 provider costs seven tokens. At 314 tokens both directions changed from a to b on addition of the apple at the parent. Both now retain a at 5,208 bytes. For #30 the 4,000-byte responses formerly held 1,038 and 1,025 snippet bytes. Both now hold 1,038.

The original baseline is recorded in round 10. The six new tests failed before production changes. The duplicate-ID test returned z before a when offered in that order. The #31 case reversed the same two conditions depending on whether inspection failure or HTTP 503 came first. The fixed wire has `["source_unavailable","withheld"]` in both orders.

### Mutations

Each mutation ran separately through a temporary Jest transform in the assigned worktree. No source tree copy was needed. Counts below are assertion failures. The title filter was `one-token|#24|#29|#30|#31|#32`, plus `budget boundaries` for the two original gates. Only those two gates ran the original 2,370 winner checks. An initial transform compilation error was discarded.

| Finding | Mutated behavior | Original winner failures | New generator failures | Jest failed / passed / skipped |
| --- | --- | ---: | ---: | ---: |
| #24 | Bind the provider tie to the highest reference in isolation even if its opening failed | 1,806 | 96 | 9 / 6 / 9 |
| #29 | Remove sources also offered to another query | 480 | 96 | 8 / 7 / 9 |
| #30 | Serialize an explicit provider score of 0.5 | — | 72 | 2 / 10 / 12 |
| #31 | Emit conditions in insertion order | — | 0 | 1 / 11 / 12 |
| #32 | Leave multibyte growth out of the query's consumed byte count | — | 128 | 2 / 10 / 12 |
| Equal IDs | Drop the reference text comparison | — | 0 | 1 / 11 / 12 |

Both original mutations fail the property alone at all three scores. Per score the first loses 301 sibling and 301 sole-provider cases. The second loses 96 unused and 64 contested aliases. The neutral-score mutation consistently returns 1,025 bytes in both orders. That result motivated the added absolute snippet oracle.

### Verification

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck`, and `npm run build` exited 0. Prettier also checked the test file. No offline latency run was performed.

The first `npm test -- --runInBand` passed the allocation and handler suites. Another Jest process held the shared DuckDB file during four embedding tests. The unmodified SPA heading-marker timing assertion also failed, measuring 59.71 ms against a 37.00 ms cutoff.

```text
Test Suites: 2 failed, 1 skipped, 62 passed, 64 of 65 total
Tests:       5 failed, 37 skipped, 840 passed, 882 total
Snapshots:   0 total
Time:        598.64 s
```

The full rerun used `npm test -- --runInBand --setupFilesAfterEnv '<rootDir>/test/setup.ts' '<rootDir>/tmp/r11-data.cjs'`. The temporary second setup assigned only `process.env.DATA_DIR = process.env.R11_DATA_DIR` with a fresh worktree-local directory. Test selection, thresholds and timeouts were unchanged.

```text
Test Suites: 1 skipped, 64 passed, 64 of 65 total
Tests:       37 skipped, 845 passed, 882 total
Snapshots:   0 total
Time:        325.029 s, estimated 574 s
Ran all test suites.
```

## Round 12

### Greedy allocation

[Search](../../src/mcp/results/search.ts) filters ineligible sources, sorts references with their full paths, and builds the ranked candidates once. The admission key omits display labels and paths. Equal references within one link retain the order of the full references. The heading pass compares the originals before attempting the optional paths. Labels for identical copies are sorted only during display.

When identical, higher-scoring provider fields lead multiple links in a query, the distinguishing evidence is their reference. Each reference opens with its own title and snippet. If that opening fails it costs nothing. Standalone copies follow the last reference in that tie. A failed or partial title blocks its snippet. URL-only items use remaining capacity after text. Omitted evidence and paths mark the plan truncated. Policy withholding still has separate source counts and conditions.

[Allocation](../../src/mcp/results/allocation.ts) takes the next whole scalar from the least served query within 400 UTF-8 bytes. Score then caller position break ties. A scalar crossing 400 competes at ordinary rank. The first scalar pays for the actual item, source and field through [publication](../../src/mcp/results/publish.ts). Subsequent scalars pay the escaped delta in both copies and the change in each shared source's rounded tokens. Final publication still validates the entire response.

Removed `referenceAllowance`, `remainingTextBytes`, the reference-container budget and minimum item and common-source charges. Removed `bindProviders` from trial and final rendering. Removed `maximum`, surrogate backtracking in `prefix`, `nextScalar`, both midpoint searches, peer batches, growth trials and rollback. No unadmitted query has a framing allowance.

[Page reads](../../src/mcp/results/pages.ts#L105-L148) copy the incoming positions. Issuance requires more data, returned text, a strictly greater chunk index or offset for a query that returned text, and a usable next scalar. Positions retain JavaScript string indices for the existing replay API. The apple costs four bytes and advances the offset by two. [Cursor tests](../unit/mcp/cursors.test.ts#L193-L256) assert the exact offset, strict progress through resumption, reconstructed text and absence of an empty or terminal cursor.

### Reproductions

The supplied patch was committed unchanged in `419f912`. Both files retain it byte for byte. All eight tests failed by assertion against `20098e8`. A temporary Jest transform loaded production files from `69da2a0` using Git objects. Five passed there. Both #35 tests count separately. All eight pass at `d471920`.

| Finding | Observed at `20098e8` | `69da2a0` | Result after the change |
| --- | --- | --- | --- |
| #33 | An impossible 879-byte URL removed a. At 880 bytes a returned. | Passed | a survives both sizes and orders. |
| #34 | c lost T and S when the unreturned URL grew to 1,223 bytes. | Passed | b wins with its own fields and c retains T and S. |
| #35 | The reference lost 🍏 before three or four trailing bytes. The one-token page returned no results. | Both passed | Both retain 🍏. The page resumes at offset 2. |
| #36 | The lower score crossed the preference, producing 400 and 403 bytes. | Passed | The higher score takes the remaining token, yielding 404 and 399. |
| #37 | The higher score kept xx while the lower score kept six bytes. | Failed | The higher score retains xx🍏 in both field layouts. |
| #38 | A hidden label switched 1,017 bytes and a miss condition to 1,189 bytes without it. | Failed | Suppressed labels leave evidence and conditions unchanged. |
| #39 | The surviving path changed from zz to aa under reversal. | Failed | aa wins both directions. |

### Generator

The existing 3,072 permutation comparisons, 2,370 winner comparisons and 648 admission steps all pass. The 277 new fixtures bring the total to 6,367. Each new fixture has a separate Jest assertion case. The eight review tests and two extra checks for visible duplicate labels and a withheld title are outside that count.

| Axis | Fixtures | Failed at `20098e8` | Failed after |
| --- | ---: | ---: | ---: |
| #33 impossible URL, 875 through 883 bytes | 9 | 5 | 0 |
| #34 competing URL, 1,195 through 1,223 in four-byte steps | 8 | 7 | 0 |
| URL, title, snippet, reference and path at consecutive token boundaries, 6 through 12 tokens | 28 | 0 | 0 |
| #35 four-byte prefixes across three fields and six suffix lengths | 72 | 6 | 0 |
| #35 paged prefixes at offsets 0 and 4, plus two empty reads | 50 | 4 | 0 |
| #36 one to four bytes remaining before 400, four scalar widths in three fields | 48 | 18 | 0 |
| #37 four equal prefix lengths, four widths, split and joined fields | 32 | 9 | 0 |
| #38 three enrichment positions against position four, two hidden fields and three result ceilings | 18 | 18 | 0 |
| #39 equal IDs and text with four widths and three path depths | 12 | 12 | 0 |
| Total new | 277 | 79 | 0 |

### Mutations

Each mutation ran in isolation through a temporary Jest transform against the two allocation and cursor test files. The title filters selected each finding by number. The two original gates also ran the winner and one-token properties. Counts below are Jest tests. No compilation or setup failure counted.

| Finding | Substitution | Failed | Passed | Skipped |
| --- | --- | ---: | ---: | ---: |
| #24 | Give the highest reference's provider priority even if the reference cannot open | 8 | 0 | 322 |
| #29 | Remove sources also offered to another query | 7 | 0 | 323 |
| #33 | Restore the previous reference allowance as an opening limit | 6 | 4 | 320 |
| #34 | Restore the previous provider binding in projections | 8 | 1 | 321 |
| #34 | Resolve identical providers by URL alone | 9 | 0 | 321 |
| #35 | Reject four-byte openings | 32 | 92 | 206 |
| #35 | Issue the incoming position again | 48 | 76 | 206 |
| #36 | Check only bytes already consumed against 400 | 19 | 30 | 281 |
| #37 | Prefer the narrower next scalar at equal consumption | 25 | 8 | 297 |
| #38 | Compare display metadata before link evidence | 19 | 1 | 310 |
| #39 | Remove the section path comparison | 13 | 0 | 317 |

At each of 0.99, 0.995 and 0.999, #24 lost 301 sibling and 301 sole-provider comparisons. #29 lost 96 unused and 64 contested aliases at each score. The totals remain 1,806 and 480. Each mutation also failed 96 of the 648 one-token steps, respectively intervening providers and multibyte openings.

### Legacy expectation

[Repricing an earlier fallback preserves the best affordable fourth match](../unit/handlers/webSearch.test.ts#L1048-L1060) remains unchanged and fails. Round 7 mutation 153 explicitly required advance charges for missing items. In a separate trace the first three ranked openings used 3,460, 5,660 and 7,338 cumulative wire bytes against 7,444. The fourth query's two reference openings required 8,886 and 8,730. Even its first snippet scalar required 8,268. The test expects the second query's affordable 467-byte ID to be replaced by its 64-byte fallback and the third query's reference to be omitted. A greedy walk accepts both earlier openings. The helper dereferences the absent fourth item before comparing scores.

### Verification

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` exited 0. Prettier also checked both edited tests. No offline latency run was performed.

The full run used `npm test -- --runInBand --setupFilesAfterEnv '<rootDir>/test/setup.ts' /tmp/round12data.cjs`. The temporary second setup assigned only `process.env.DATA_DIR = process.env.ROUND12_DATA` with a fresh temporary directory. Test selection, thresholds and timeouts were unchanged. The command exited 1 with the single failure above.

```text
Test Suites: 1 failed, 1 skipped, 63 passed, 64 of 65 total
Tests:       1 failed, 37 skipped, 1131 passed, 1169 total
Snapshots:   0 total
Time:        311.061 s
Ran all test suites.
```

## Round 13

### Tests first

Commit `d2fbe63` applied the eight supplied cases unchanged. Commit `f0e3b80` changed the fixture to consume one response per query and URL occurrence, removed the temporary duplicate-URL mock override, and added 19 field checks and one sparse replay check. The regular fixture now exercises both duplicate responses. No existing expectation changed.

At `7535b36`, the eight supplied cases, #44, sparse replay and seven cap checks failed. The focused run used identity functions for the two new field helpers so the tests could execute before implementation. It recorded 17 failed, 13 passed and 397 skipped in four suites, including the #37 control. The cap cases exercise ASCII plus a four-byte scalar immediately below, at and above the limit, including a split across path components.

The two parent columns below use production files loaded from Git objects with a temporary Jest transform. A pass in either parent and failure at `7535b36` is a regression relative to that parent. The two #39 assertions and the two #43 assertions are separate.

| Finding | Before at 7535b36 | 20098e8 | 69da2a0 | After at b39ba52 |
| --- | --- | --- | --- | --- |
| #37 | Both layouts already returned 6/2 | Fail | Fail | Split and joined both keep `xx🍏` and `xx` in both orders. |
| #39 path | Reversal changed the surviving heading | Pass | Fail | Both orders keep aa. |
| #39 label | The duplicate labels switched owners | Pass | Pass | zz retains A and aa retains Z. |
| #40 | Adding Z replaced A with C | Pass | Pass | A wins with or without Z, in both orders. |
| #41 | Query two won 0/1 | Pass | Pass | Query one wins 1/0 in both orders. |
| #42 | 1,189 snippet bytes | Fail | Fail | All 1,264 bytes fit in exactly 4,000 wire bytes. |
| #43 continuation | Lost the cursor after a | Fail | Fail | Offset 1 resumes at 🍏, then ends without a cursor. |
| #43 title | The only scalar was missing | Fail | Fail | Null title, 🍏 and no cursor. |
| #44 | 16/16/15/absent, helper failed at line 1041 | Pass | Pass | 13/12/15/12, 7,444 bytes, reference ID lengths 207/64/none/142. |
| #45 | Evidence measurement threw on a hole | Fail | Fail | Empty and sparse inputs advance to offset 2 at original indices 1 and 2. |

### Cost and tradeoffs

[Field limits](../../README.md#evidence-field-limits) derive from 800 × 4 bytes. One quarter gives 800 bytes for a title or short label, half gives 1,600 for a provider URL, formatted URL or snippet, and the full 3,200 applies to a reference or combined heading path. The source total still includes repeated URLs and evidence across queries. The original URL identifies the source.

[Search](../../src/mcp/results/search.ts) compares canonical scores directly and includes the path in both reference and duplicate ordering. A complete delivery uses its own exact frame. When omissions require truncation, the allocator starts with that delivery cost. Each bounded field has a UTF-8 price and a price for both escaped representations. The first field on a link pays the item, URL, source and envelope delta. The first reference pays its container and later references pay their own comma and object. An admitted provider copy can carry an admitted reference from an equivalent occurrence only for identical paid fields, metadata, URL byte cost, item wire cost and source ID width. A failed debit changes no counters. Optional headings and display labels follow evidence.

The shared source charge for b additional bytes after n bytes is `ceil((n+b)/4) - ceil(n/4)`. Field content determines its own raw and escaped byte counts. Incremental charges depend on what was actually admitted, including a shared source's rounding remainder and whether its item or reference container is open. No unserved provider contributes preceding bytes. The [allocator](../../src/mcp/results/allocation.ts) debits whole fields outside preference competition when they fit. In a competitive or tight budget it calculates a scalar-aligned allowance and installs the resulting string once. A failed search opening permits a lower ranked fallback. Paging stops at the first missing prefix.

**Unresolved contract conflict.** Fixed caps alone and stopping a query at its first unaffordable field cannot preserve the required assertions. #35 requires four bytes of fields of length five through ten. #37 needs two bytes of a six-byte title as well as a complete six-byte title. #42 requires a snippet maximum of at least 1,264, while #44 requires four different lengths from identical 500-byte snippets. The implementation preserves those results, so strict all-or-nothing admission and unconditional query stop remain unmet.

**#44.** Round 12 spent the budget on the first three reference openings before accounting for query four's item. The first three used 7,338 of 7,444 bytes, leaving 106 bytes. When every active query has one destination and those URLs fit together, the new allocator admits the actual items before charging reference containers. The 467-byte second ID then cannot fit. Its 64-byte fallback fits, the third query retains its item and the fourth keeps its higher-ranked reference. The measured result uses 316 evidence tokens with a peak of 79 per source.

[Page reads](../../src/mcp/results/pages.ts) test the terminal response without a cursor, including after dropping optional title and headings. A nonterminal page uses the constant 43-byte handle width from the 32-byte digest. Dense output arrays preserve original indices for replay. Only a response with actual progress and a usable successor can advertise a cursor.

**Outstanding #26.** The unchanged test `#26 b beats a lower score sharing the open container on a` in [webSearch.test.ts](../unit/handlers/webSearch.test.ts#L1186-L1190) requires truncation with two matches at 7,872 bytes. A separate measurement of both the publisher's accounting and `Buffer.byteLength(JSON.stringify(output))` gave 7,968 bytes for all three matches under the 8,000-byte limit. The envelope is 361 bytes, the pool costs 615 tokens and the peak is 308. Precharging a 150-byte truncation delta would make the third match unaffordable and reintroduce #42. The assertion remains unchanged and failing. The independent #26 URL comparison still passes.

A separate strict variant charged each entire capped search field and stopped its query on the first failure. The focused run selected #24, #29, #34–#37, the field-stop case, the one-token sweep, the supplied #42 case, the #26 web search case and #44. Of 335 tests, 176 failed, 158 were skipped and only #42 passed. This includes the existing #26 conflict. The failures included all 73 selected #35 cases, 49 #36 cases and 33 #37 cases. The split #37 layout returned 2/6 and #44 returned 7,002 wire bytes. This variant was diagnostic only.

### Mutations

A temporary Jest transform changed production code in memory, one variant per invocation. The table counts Jest cases in the named suite. Each filter used the named case or the finding number, with the winner and one-token properties added for the two original gates. No transform, initialization or compiler failure counted. The #44 and sparse #45 mutations threw in their named cases.

| Finding | Substitution | Failed | Passed | Skipped |
| --- | --- | ---: | ---: | ---: |
| #24 | Commit provider order using the first offered reference even if it cannot open | 8 | 0 | 276 |
| #29 | Remove every source offered to another query | 7 | 0 | 277 |
| #37 | Prefer the narrower next scalar at equal consumption | 25 | 8 | 251 |
| #39 | Remove path from reference comparison | 13 | 2 | 269 |
| #39 | Remove path from duplicate identity only | 1 | 1 | 282 |
| #39 | Remove both duplicate identity and candidate path keys | 2 | 13 | 269 |
| #40 | Replace tied provider scores with top reference scores | 1 | 0 | 283 |
| #41 | Add two phantom bytes to an unserved query with a tied score on distinct sources | 1 | 0 | 283 |
| #42 | Measure the full response using a truncated frame | 1 | 0 | 283 |
| #43 | Require another cursor on the terminal successor | 1 | 0 | 73 |
| #43 | Retain the optional title during the terminal check | 1 | 0 | 73 |
| #44 | Skip admission of jointly affordable single-destination items | 1 | 0 | 50 |
| #45 | Stop at the first empty chunk | 1 | 0 | 73 |
| #45 | Dereference holes while saving replay state | 1 | 0 | 73 |
| Caps | Double the fixed field maxima | 7 | 12 | 265 |

The #24 mutation lost 301 sibling and 301 sole-provider comparisons at each of 0.99, 0.995 and 0.999, for 1,806 total. The #29 mutation lost 96 unused and 64 contested alias comparisons per score, for 480 total. Each also lost 96 one-token steps. An initial #41 control penalized both queries equally for having multiple fields and passed. Penalizing the tied providers alone reproduced the regression. The #42 mutation returned 1,189 bytes again.

### Verification

The 3,072 permutation comparisons, 2,370 winner comparisons, 648 one-token steps and 277 round 12 fixtures passed, totaling 6,367. The four focused suites ran 427 tests with 426 passing and the unchanged #26 failure. Node 26.12.1 ran `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` successfully. No latency run was performed.

The full command was `npm test -- --runInBand --setupFilesAfterEnv '<rootDir>/test/setup.ts' '<rootDir>/tmp/r13.cjs'`. The second setup contained only `process.env.DATA_DIR = process.cwd() + '/tmp/round13-data';` to isolate test storage. No test filters or timeout changes were applied.

```text
Test Suites: 1 failed, 1 skipped, 63 passed, 64 of 65 total
Tests:       1 failed, 37 skipped, 1159 passed, 1197 total
Snapshots:   0 total
Time:        371.298 s, estimated 451 s
Ran all test suites.
```

Jest exited 1 with the single #26 failure above. The full log is in `tmp/r13-full.log` in the verification worktree.

## Round 14

Before editing production code at `757a9da`, seed 14056 swept 64 settlements and 2,734 fixture/pool pairs, each in both caller orders. A temporary Jest transform observed the existing sorted array immediately after sorting and replaced group indices with query strings in the observation only. The property failed on 1,754 distinct pairs. Overlapping counts were 1,746 inconsistent rank traces under caller reversal, 712 changed deliveries, 666 missed first openings, 37 missed affordable reference openings on identical provider copies and eight incomplete deliveries where all evidence fit. The parent log is `tmp/r14-legacy.log`.

The separate finding run had 10 failed and one passed. The crossed-title #52 test passed on the parent and failed with the candidate path comparison removed. The #48 control with the explicit 0.99 score used 4,000 bytes before adding the heading. The logs are `tmp/r14-red.log` and `tmp/r14-crossed.log`.

### Ordering and admission

The [ranker](../../src/mcp/results/searchOrder.ts) has no imports. Its signature is

```ts
export function rankSearch(candidates: readonly SearchKey[]): SearchKey[]
```

All keys contain only scalar values. A provider key excludes the page, its reference list, headings, display strings and budget. A reference adds its own ID, text, score and crawl identity. The key carries the query string. The occurrence number distinguishes otherwise identical copies locally and keeps each provider's title and snippet together. The returned array index is the priority used by [partition](../../src/mcp/results/allocation.ts) when consumed preference bytes tie. Page allocation also uses query identity for score ties.

[Admission](../../src/mcp/results/search.ts) prices a URL, source, item and reference container on the first successful debit. When every query has one fixed destination and real provider text can open on every one, §9's preference protects the minimum serialized frame for those queries. This requires room for a four-byte opening per destination in the pool and on each source. It holds wire space only. The first successful scalar uses its own frame credit. A failed opening spends nothing. This preserves #44 without buying bare URLs ahead of evidence at #46. The separate complete-frame check includes mandatory records and excludes headings. If truncation is required, the truncated frame includes the full withheld count before any individual denial record is added.

### Property and parent comparisons

[The property](../unit/handlers/searchAllocation.test.ts#L1270) uses the existing generator and seed stream with compact URLs, shared sources, scalar openings, tied scores and exact wire boundaries. There are 4 single-query, 21 two-query, 19 three-query and 20 four-query settlements. It sweeps every integer evidence-token pool from zero through the full evidence cost plus one token per optional short path. The upper endpoints range from 15 to 246 tokens. The sweep has 5,468 bounded handler calls across both caller orders. A scoped mock supplies zero to the allocator because external request settings must be positive. The source and result limits stay fixed during each sweep. Separate unrestricted controls provide the full delivery and the mandatory evidence cost.

The serialized array records every comparison key and priority in order. The prefix check applies to each delivered field, since §9.2 permits skipping a failed opening and continuing to another candidate. The test also checks the first affordable scalar, unused space on equivalent provider copies and full evidence at an exact wire fit. A prefix check alone would accept empty evidence. The final test replay at `757a9da` reproduced the same 1,754 failures after adding an explicit unrestricted trace comparison. Isolated mutations below distinguish the four failures caught by the property itself.

Parent runs loaded production files from Git objects through a temporary transform. Columns P1, P2 and P3 are `7535b36`, `20098e8` and `69da2a0` respectively. The individual logs are `tmp/r14-cmp<revision>.log`.

| Finding | At 757a9da | P1 | P2 | P3 | At b127a5b |
| --- | --- | --- | --- | --- | --- |
| #46 | Pool 13 returned two empty items | Pass | Pass | Pass | `a/` at 12, 13 and 14 |
| #47 | Changing the unserved apple's ID changed `/` to `b/` | Pass | Pass | Pass | `b/` in both link orders for both IDs at 14/14 |
| #48 | Adding z reduced 951 to 876 snippet bytes | Fail | Fail | Fail | Both give 951 at 4,000 bytes, 245 tokens |
| #49 | Lost the hit at 1,024 and 1,187 envelope bytes. Returned a tool error at 1,087 and 1,137 | Fail | Fail | Fail | All four retain the independent hit and report three withheld sources and one returned |
| #50 | Caller reversal changed both winners and allocation | Fail | Fail | Fail | Both caller orders agree by query identity |
| #51 | Empty path serialized as an extra array | Fail | Fail | Fail | Same 2,072-byte response as absent |
| #52 | Pass, missing mutation coverage | Fail | Pass | Fail | Crossed titles return aa in both link orders |

Two additional checks failed during implementation (`tmp/r14-counts.log`). With both duplicate providers fully paid, reversing them reversed their reference order. Their visible copies now sort by delivered content. At #49 the response initially counted only the one or two denial records that fit. The three older parents also delivered the hit at 1,087 and 1,137 but reported only two withheld sources. The final envelope costs 818 bytes at 1,024 and 1,072 bytes at each larger limit.

### Caller reversal and measured costs

The [#44 measurement](../unit/handlers/webSearch.test.ts#L1049) keys the page mock and the observations by the actual query. The [#50 provider test](../unit/handlers/searchAllocation.test.ts#L1128) reverses the caller's array independently from provider response order. The measured wire length and the publisher's counter agreed in `tmp/r14-meter.log`.

| Revision and caller order | Snippet bytes for 1, 2, 3, 4 | Reference ID lengths | Wire bytes | Evidence tokens | Peak | Equal .995 winner at 10/7 |
| --- | --- | --- | ---: | ---: | ---: | --- |
| 757a9da forward | 13/12/15/12 | 207/64/none/142 | 7,444 | 316 | 79 | q1 |
| 757a9da reverse | 8/5/8/5 | none/467/none/142 | 7,444 | 308 | 77 | q2 |
| b127a5b forward | 13/12/15/12 | 207/64/none/142 | 7,444 | 316 | 79 | q1 |
| b127a5b reverse | 13/12/15/12 | 207/64/none/142 | 7,444 | 316 | 79 | q1 |

### Mutation results

Each mutation ran separately through a temporary Jest transform. The property was selected independently of the finding assertions. The numbers below count Jest tests, except for the property column which counts distinct fixture/pool pairs. Logs are in `tmp/r14-mut*.log`. No compilation or setup failure counted as a detection.

| Finding | Substitution | Failed | Passed | Property |
| --- | --- | ---: | ---: | --- |
| Signature | Accept a second optional capacity parameter without reading it | 1 | 0 | Failed the arity assertion before the sweep |
| #46 | Open jointly affordable bare URLs first | 2 | 0 | 7 missed first openings |
| #47 | Refuse an equivalent paid copy whenever its source is shared | 2 | 1 | 37 missed openings, starting at fixture 43, pool 14 |
| #47 full | Leave paid duplicates in input order | 1 | 0 | Separate reversal test |
| #48 | Include paths in the complete-frame projection | 2 | 0 | 8 shortened snippets at pools 245 and 246 |
| #49 | Admit denial records before setting truncation | 4 | 0 | Separate envelope tests |
| #49 totals | Count only the denial records that fit | 4 | 0 | Separate envelope tests |
| #50 | Replace query identity with the array index | 3 | 0 | 1,746 inconsistent ranks, including 720 changed deliveries |
| #51 | Preserve empty path arrays | 1 | 0 | Separate wire test |
| #52 | Remove ordering from the candidate paths of identical references | 1 | 0 | Separate crossed-title test |

The #47 survivor is the fully funded duplicate control. It never needs a transfer. In #52 only the post-admission path comparator changed. Both titles would otherwise sort in the opposite direction to the paths. The original duplicate fixture also failed under the parent comparator mutation once the titles were crossed.

| Earlier gate | Substitution | Failed | Passed |
| --- | --- | ---: | ---: |
| #24 | Commit provider ties to the first offered reference and disable equivalent-copy resolution | 8 | 0 |
| #29 | Discard any source shared across queries | 7 | 0 |
| #30 | Serialize an explicit neutral provider score | 2 | 1 |
| #31 | Emit conditions in insertion order | 1 | 1 |
| #32 | Leave multibyte growth out of consumed bytes | 2 | 0 |
| #33 | Charge another query's unopened item against a reference | 10 | 0 |
| #34 | Bind providers by URL alone, disabling equivalent copies | 2 | 7 |
| #35 | Refuse four-byte openings | 32 | 92 |
| #35 replay | Issue the initial position again | 49 | 75 |
| #36 | Ignore scalar width at the preference boundary | 19 | 30 |
| #37 | Prefer the narrower next scalar at equal consumption | 25 | 8 |
| #38 | Compare display metadata before provider identity | 19 | 1 |
| #39 | Drop paths from the reference comparator | 16 | 0 |
| #39 labels | Drop paths from duplicate identity | 1 | 15 |
| #39 combined | Drop both path comparisons | 15 | 1 |
| #40 | Use the top reference score for tied providers | 1 | 0 |
| #41 | Charge two phantom bytes to a query offering distinct sources | 1 | 0 |
| #42 | Measure completeness with a truncated frame | 1 | 0 |
| #43 | Require another cursor on a terminal successor | 1 | 0 |
| #43 title | Retain the optional title during the terminal check | 1 | 0 |
| #44 | Remove the minimum wire preference | 2 | 0 |
| #45 | Stop at the first empty chunk | 1 | 0 |
| #45 sparse | Dereference holes during replay storage | 1 | 0 |
| Caps | Double the fixed field maxima | 7 | 12 |
| Strict admission | Require whole fields and stop after failure | 176 | 1 |

The #24 and #29 winner comparisons lost 1,806 and 480 respectively, and each lost 96 one-token steps. The combined #39 mutation leaves the label-only check passing because the two changes compensate. The individual mutations still fail their respective checks.

### Verification

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm run build` exited 0. Prettier also checked both edited tests. No offline latency run was performed. No existing test expectation changed.

[The existing #26 assertion](../unit/handlers/webSearch.test.ts#L1236) still expects truncation with two matches and 7,872 bytes. The separately instrumented publisher and `Buffer.byteLength(JSON.stringify(output))` both measured 7,968 bytes for all three matches at the 8,000-byte limit. The envelope used 361 bytes, evidence used 615 tokens and the peak was 308. The complete response fits. This is the same discrepancy documented in round 13.

A preliminary run during development also failed the delayed-503 integration check with zero submissions instead of one. Its log is `tmp/r14-full.log`. The unmodified check passed in the final run in 312 ms.

The final command was `REV=final npm test -- --runInBand --setupFilesAfterEnv '<rootDir>/test/setup.ts' '<rootDir>/tmp/r14.cjs'`. The second setup set only `DATA_DIR` to a separate directory under `tmp`. The full log is `tmp/r14-final.log`.

```text
Test Suites: 1 failed, 1 skipped, 63 passed, 64 of 65 total
Tests:       1 failed, 37 skipped, 1172 passed, 1210 total
Snapshots:   0 total
Time:        482.452 s
Ran all test suites.
```

Jest exited 1 for #26 alone. All 3,072 permutation comparisons, 2,370 winner comparisons, 648 one-token steps, 277 earlier fixtures and 2,734 generated fixture/pool pairs passed.

## Round 15

The [copy tests](../unit/handlers/searchAllocation.test.ts#L1167) and the [permutation property](../unit/handlers/searchAllocation.test.ts#L1408) ran against the production files at `b456331` before the change in `8836bf4`. The first five focused assertions failed, including the forced transfer and crossed-title controls. See `tmp/r15-points-red.log` and `tmp/r15-property-red.log`. The three original examples also ran against earlier Git objects, with no checkout. See `tmp/r15-cmp*.log`.

| Case | b456331 forward and reverse | 757a9da | 7535b36 | 20098e8 | 69da2a0 | 8836bf4 in both orders |
| --- | --- | --- | --- | --- | --- | --- |
| #53 at 13/13 | One item at 8 tokens, two at 13 | Pass | Pass | Pass | Pass | One item with T, S, a at 8 tokens |
| #54 at 8/16 | BA, AB | Pass | Pass | Pass | Pass | AB with a and c at 16 tokens |
| #55 at 8/8 | aa/A, aa/Z | Pass | zz/A, aa/A | Pass | zz/A, zz/A | aa/Z |

The [selector](../../src/mcp/results/search.ts#L100) sorts each reference list by score, ID width, ID, text and heading. Within an identical field key, it compares the complete lists, then the canonical link content. Only then does it assign occurrence numbers. The title and snippet see the same owner order. Ties on all evidence fields are interchangeable and their labels are sorted after admission. Neither the signature nor the implementation of `rankSearch` changed.

Admission keeps an ordered array of slots. On a successful transfer `slot.link = link` preserves both the position and the paid fields. The original #54 case now opens the canonical copy directly. The second #54 test leaves two bytes per source after T and S, so a four-byte opening fails, a transfer is required and both sources return `hi`. For #55 the winning heading retains its owner through the label lookup, even when titles cross.

### Independent property results

The original 5,468 bounded calls at seed 14056 are unchanged. Replaying the original sweep against `757a9da` with the round 14 trace observer reproduced 1,754 failing pairs out of 2,734 (`tmp/r15-legacy.log`). That sweep passes on the new selector.

The extension takes the same 64 fixtures and adds 32 combinations of provider score (.98 or .995), first reference score (.99 or .999), distinct IDs or crossed headings and labels, another source present or absent, and source cap (8 or 13). Caller and provider query orders vary independently in both directions. Every permutation of the two or three links in the only multi-link group is exercised. Each fixture runs from zero through its full evidence cost, including optional fields actually returned. The 96 controls are separate from 15,227 bounded calls at 3,447 fixture/pool pairs.

| Check | b456331 | 8836bf4 |
| --- | ---: | ---: |
| Rank changes | 0 | 0 |
| Delivery changes across permutations | 158 | 0 |
| Missing distinct witnesses at the next pool | 99 | 95 |
| No snippets despite an affordable opening | 0 | 0 |
| No snippets at any bounded pool | 3 | 3 |
| Distinct failing fixture/pool pairs | 254 | 98 |

The property alone caught #53 at 89/13, #54 at 82/16 and #55 at 68/8. It compares all delivered items in order within each query, including references and labels, plus the delivery record. The original and reversed callers are compared by query identity. Each prefix witness must come from the same permutation at the next capacity and can be used only once. The unrestricted response supplies a ceiling and a rank trace. The counts overlap. See `tmp/r15-property-red.log` and `tmp/r15-post.log`.

Two literal assertions remain red. They are reported independently of permutation, rank and affordable-snippet failures.

- **Adjacent prefixes.** In fixture 7, a 24-byte URL and T/S leave two bytes at pool 7. Section 9.2 requires continuing past the four-byte apple to admit `hi` from b. At pool 8 the higher-ranked apple from a fits, leaving two bytes and no space for a second 24-byte URL. Keeping b would require either skipping the affordable higher-ranked opening or suppressing the cheaper one at pool 7. The 95 failures comprise 75 transitions that add an item, 8 that replace a bare URL, 6 that switch from b to the apple and 6 other changes of query at the same item count. See `tmp/r15-inspect.log` for the two deliveries.
- **Wholesale omission.** Fixtures 26, 42 and 63 never return a snippet. Each has a seven-token source ceiling. Even the shortest URL, higher-ranked hit, title and snippet need 24 + 3 + 1 + 1 = 29 bytes on a 28-byte source. Increasing only the aggregate pool cannot pay for that byte. The separate per-pool check reports a missing snippet whenever the complete title was paid and a snippet byte still fits.

### Transfer, path and order mutations

The temporary Jest transform changed one behavior per invocation. The log for each row is `tmp/r15-mut<ID>.log`. The focused controls distinguish the effect of binding a copy before admission from moving that copy after a successful debit.

| ID | Substitution | Detection |
| --- | --- | --- |
| 53 | Leave equal field keys in arrival order | The reversed pair spends 13 tokens on two items |
| 54 | Splice out the transferred slot and append it | The forced transfer gives BA. The original 8/16 example now needs no transfer and passes |
| 55 | Fetch the label from the selected provider regardless of heading owner | The crossed-title variant gives aa/A twice. The original equal titles now select the right owner before display |
| 47b | Remove the sort of interchangeable paid slots | The two-byte remainder admits b and c after a failed apple opening. Removing the sort gives cb twice |

The [extra controls](../unit/handlers/searchAllocation.test.ts#L1167) also ran at `757a9da`. That revision passed both label cases, failed the forced transfer with BA and returned cb twice for the new paid-slot control (`tmp/r15-final-757a9da.log`).

All 35 previous mutation gates and four new gates detected their substitutions (`tmp/r15-mutations.log`). For #56, suppressing snippets during multi-query admission raised the count of settlements with no bounded snippets from 3 to 43 and the count of pools with an affordable missing snippet from 0 to 647. The latter is a separate passing check on both unmodified revisions. The test did not count the existing prefix failures as detections. See `tmp/r15-mut56.log` and the final baseline replay in `tmp/r15-final-b456331.log`.

The original sweep still detected 7 premature URL admissions, 37 missed equivalent-copy openings, 8 exact-fit regressions and 1,746 rank changes, including 720 changed deliveries. The 39, 39b and combined 39c mutations failed 14, 1 and 15 tests respectively. The 52 path mutation failed its crossed-title check. The strict-admission mutation failed 176 tests and removing the capacity-blind signature failed the arity check.

### Verification

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run build` and the separate Prettier check of the edited test passed. Both caller orders of [#44](../unit/handlers/webSearch.test.ts#L1049) returned 13/12/15/12 snippet bytes, 7,444 wire bytes, 316 evidence tokens and a peak of 79. The publisher and independent serialization agreed (`tmp/r15-post.log`). The existing #26 test is unchanged. Its complete three-match result still costs 7,968 bytes at the 8,000-byte limit. No offline latency run was performed.

The full run used an isolated data directory via the existing setup file. The command exited 1 for #26 and the two literal assertions above. The full log is `tmp/r15-full.log`.

```sh
REV=r15final npm test -- --runInBand --setupFilesAfterEnv '<rootDir>/test/setup.ts' '<rootDir>/tmp/r14.cjs'
```

```text
Test Suites: 2 failed, 1 skipped, 62 passed, 64 of 65 total
Tests:       3 failed, 37 skipped, 1181 passed, 1221 total
Snapshots:   0 total
Time:        400.879 s
Ran all test suites.
```

## Round 16

> Ownership must be computed **from the canonical order and the affordability of the whole unit** — heading and label travel with the copy that owns them, or neither is delivered. No candidate may claim a path or a label it cannot pay for, no claim may be taken by a copy that is not delivered, and no `shift()` may silently discard an owned field. Same identity that chose the copy chooses its heading and label.

[Search admission](../../src/mcp/results/search.ts#L107) compares every mandatory reference before using paths or display fields to distinguish copies. The rank keys stay independent of capacity. [Display](../../src/mcp/results/search.ts#L366) matches only paid hits, skips pathless offers and tries canonical alternatives until the path and requested display fields fit together. Failure rolls back the fields and leaves ownership unchanged. A successful match exchanges the provider fallbacks if both slots are present. Further headings on the same item share its paid label. No label queue is consumed.

### Reproductions and parents

The [focused tests](../unit/handlers/searchAllocation.test.ts#L1234) and amended sweep ran before editing production. At `b2d3a4e`, eight ownership checks failed and all six settlement checks passed (`tmp/r16-red.log`). Both link orders were tested throughout. For #57 the page reference orders were also reversed. The #58 cases include crossed titles.

| Case | b2d3a4e | Round 16 | Mutation and detection |
| --- | --- | --- | --- |
| #55 residual, 8/8 | Overpriced path returned only A. Overpriced label returned only a, even when neither pair fit. | z/Z when affordable, otherwise neither field | Let an undelivered copy hold a claim. Both fallback tests and the original crossed-title test failed. |
| #57, 8/8 | ac or ab depending on the headings, one rank trace | ab eight times with no headings and one rank trace | Compare paths before later hits. Four ac results returned. |
| #58, 9/9 | aa/A twice | aa/Z twice | Let the pathless hit claim the owner. Both cases failed. |
| #59, 15/15 and 16/16 | Heading a lost Z to the provider-only item. | a/Z on the hit, A on the provider-only item | Consume the label with an earlier shift. Both cases lost Z. |

For the first #59 case the two URLs, titles, snippets and apple cost 57 bytes. The one-byte path and both labels bring the total to 60. At 16/16 the second apple fits and only one complete heading and label pair fits. The longer apple fixture also checks the next pool. The original #55 equal and crossed titles still return aa/Z in both orders.

The comparison used Git objects through a temporary Jest transform, without a checkout. Four older revisions predate `rankSearch`. For those, the #57 column reports the actual winners logged before the unavailable trace assertion. See `tmp/r16-<revision>.log` and `tmp/r16-obs<revision>.log`.

| Earlier parent | #55 residual | #57 winners | #58 | #59 |
| --- | --- | --- | --- | --- |
| b456331 | All three failed | ab or ac by arrival order under either heading assignment | aa/A | a/A |
| 757a9da | All three failed | ac or ab by path | zz/A | a/Z on the other provider |
| 7535b36 | All three failed | ab throughout | zz/A | No a/Z |
| 20098e8 | All three failed | ac or ab by path | zz/A | a/Z on the other provider |
| 69da2a0 | All three failed | ab or ac by arrival | zz/A | No a/Z |

### Amended settlement assertions

The [ledger](../unit/handlers/searchAllocation.test.ts#L1596) builds the candidate order from fixture values. It charges one UTF-8 scalar at a time, rounds totals per URL, models paid-copy transfer and tries bare URLs last. The four tight wire fixtures price the truncated frame with both serialized copies. The ledger uses no production ranking, admission or capacity function.

- At every pool, `mandatory(actual)` must equal the independently ranked delivery, including duplicate counts. Every field must prefix its unconstrained witness. Fixture 7 requires b/hi at 7 and a/🍏 at 8.
- Each variant checks `expect(snippets.has(v)).toBe(pools.some(p => canAdmitSnippet(fixture, v, p)))`. Fixtures 26, 42 and 63 require at least 29 bytes on a 28-byte source. The independent per-pool check for an affordable missing snippet remains in place.

The original 5,468 calls at 2,734 fixture/pool pairs passed. The extension exercised 15,227 bounded calls at 3,447 pairs plus 96 controls. Replaying it at `b456331` gave 158 permutation failures and 46 mandatory mismatches, including 89/13, 82/16 and 68/8 among the permutation failures. Round 16 gave zero failures in all six checks. See `tmp/r16-legacy.log` and `tmp/r16-full.log`.

### Mutation and verification results

All 39 previous mutation gates and five additional substitutions were detected in separate Jest runs. The five add the four mutations above and clearing the paid fields on transfer (#54). The temporary transform and logs are in `tmp/r16-mut.cjs`, `tmp/r16-mutations.log` and `tmp/r16-mut<ID>.log`. The #55 substitution now reads the matched slot's label instead of the canonical offer's. The sparse replay mutation (#45b) caused a dereference error in the mutated code. The #44 mutation failed the measurement assertion and removed an item needed by a second test. No setup, compilation or timeout failure counted.

- #39, #39b and #39c failed 14, 1 and 16 tests. The new #39 control distinguishes copies with tied first headings and different later paths. #52 still fails on crossed titles.
- Strict admission failed 176 tests. The arity gate rejected the added capacity parameter. The sweep caught 7 premature URL admissions, 37 missed transfers, 8 exact-fit regressions and 1,746 changed ranks including 720 changed deliveries.
- Suppressing multi-query snippets failed feasibility, the per-pool affordability check at 647 pairs and mandatory equality at 932 pairs.

On Node 26.12.1, `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run build` and a separate Prettier check of the edited test passed. Both caller orders of #44 gave 13/12/15/12 snippet bytes, 7,444 wire bytes, 316 evidence tokens and a peak of 79. The publisher and independent serialization agreed. The untouched #26 expects two hits at 7,872 bytes. All three fit at 7,968 bytes under the 8,000-byte limit (`tmp/r16-meter.log`). No latency run was performed.

Full Jest ran with an isolated data directory via `REV=r16full npm test -- --runInBand --setupFilesAfterEnv '<rootDir>/test/setup.ts' '<rootDir>/tmp/r14.cjs'`. It exited 1 for #26 alone.

```text
Test Suites: 1 failed, 1 skipped, 63 passed, 64 of 65 total
Tests:       1 failed, 37 skipped, 1194 passed, 1232 total
Snapshots:   0 total
Time:        411.439 s
Ran all test suites.
```
