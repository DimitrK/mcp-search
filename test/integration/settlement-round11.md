# Round 11 retrieval replay

The reference implementation is `f1398b6`. The tests use loopback HTTP, real DuckDB in the retained cases, and a virtual clock for scheduling. The replay compares an occurrence's outcome, method, scores, warnings and resource usage across input permutations. Each comparison changes one condition at a time.

## Approved replacements

| Test | Required assertions | Coverage |
| --- | --- | --- |
| [Three submissions](retrievalContract.test.ts#L393) | “`needle` gets two attempts and hybrid 1 in either order. `sibling` gets one attempt, lexical 0.5 and `embedding_unavailable`.” | The sibling equals its control when only the other response changes. The POST sequences are `[needle, needle, sibling]` and `[sibling, needle, needle]`. Four inputs are available. |
| [Three embedding inputs](retrievalContract.test.ts#L393) | “The same per-query outcomes and warning union hold with three embedding inputs. Charge exactly three inputs.” | Four submissions are available. Both orders check the POST sequence, control equality, per-query warnings, warning union and parent counters. |
| [Provider payloads](securityI1a.test.ts#L1725) | “Both 1,102-byte entries exceed their 800-byte shares. Return two `limit_exceeded` errors and `all_queries_failed` in both orders.” | The Google payload includes `raw`. Two 300-character messages cost 702 bytes each and charge 1,404 bytes. In a mixed pair only the smaller entry survives and costs 702 bytes. |

## Exact FLOAT round-trip

[Threshold tests](retrievalContract.test.ts#L749) use a query with no lexical hit. The tests check the unfiltered score separately from the tool outcome. Each pair below gives the two document components followed by the cosine and the threshold decision.

| Document, query, threshold | Route | Before | After |
| --- | --- | --- | --- |
| `[5,7]`, `[5,7]`, 1 | Fresh | `[0.5812381505966187, 0.8137334585189819]`, 0.9999999999999988, miss | `[0.5812382102012634, 0.8137334585189819]`, 1, match |
| Same | 304 | `[0.5812381505966187, 0.8137334585189819]`, 0.9999999999999988, miss | `[0.5812382102012634, 0.8137334585189819]`, 1, match |
| Same | Transient | `[0.5812382102012634, 0.8137334585189819]`, 1, match | Unchanged |
| `[4,3]`, `[1,0]`, 0.8 | Fresh | `[0.7999999523162842, 0.5999999642372131]`, 0.8, match | `[0.800000011920929, 0.6000000238418579]`, 0.7999999928474427, miss |
| Same | 304 | `[0.7999999523162842, 0.5999999642372131]`, 0.8, match | `[0.800000011920929, 0.6000000238418579]`, 0.7999999928474427, miss |
| Same | Transient | `[0.800000011920929, 0.6000000238418579]`, 0.7999999928474427, miss | Unchanged |

## Property results

Run `node_modules/.bin/jest --runInBand test/integration/settlement.test.ts test/integration/retrievalContract.test.ts -t 'permutation invariance|seed [0-9]+'`. Both sides use the same test files. The baseline run loaded the changed production modules from `git show f1398b6:<path>` in the Jest transform.

The eight seeds are 56, 59, 60, 61, 62, 543, 6001 and 20261213. Each seed has 256 generated cases plus five additional scenarios. A scenario counts once across all its controls and permutations. Individual regression tests for final progress and window boundaries are outside this count.

| Axis | Cases | Failed at `f1398b6` | Failed after fixes |
| --- | ---: | ---: | ---: |
| Zero submissions left | 104 | 104 | 0 |
| One submission left | 104 | 104 | 0 |
| Other original generated cases | 1,840 | 0 | 0 |
| [Cold and warm same-URL enrichment](retrievalContract.test.ts#L538) | 8 | 8 | 0 |
| [Direct 304 reads, one embedding flipped](retrievalContract.test.ts#L574) | 8 | 8 | 0 |
| [Duplicate read occurrences](retrievalContract.test.ts#L613) | 8 | 0 | 0 |
| [Duplicate web occurrences](settlement.test.ts#L286) | 8 | 0 | 0 |
| [Asynchronous cancellation](settlement.test.ts#L422) | 8 | 8 | 0 |
| **Total** | **2,088** | **232** | **0** |

The zero and one submission cases now require a response for every input occurrence and check which provider calls actually ran. The web replay pairs entries with input positions before sorting. The previous map keyed by query text erased the first duplicate. The direct-read controls compare complete entries. A mutation changing only the first web entry's method failed 1,528 seed/case pairs.

## Failures and changes

| Finding | Pre-fix observation | Change |
| --- | --- | --- |
| #56 | Six persisted checks failed. Transient scores were already correct. | [chunks.ts:153](../../src/core/vector/store/chunks.ts#L153) casts through DOUBLE before FLOAT. The format is now `unit-v2` so a configured write rebuilds indexes made with the old conversion. |
| #60 | Both accepted responses disappeared when cleanup ran for 400 ms after a 2,700 ms expiry inside a 3,000 ms call. Waiting on final progress also lost both. | [budget.ts:270](../../src/core/security/budget.ts#L270) leaves the bounded drain with the enclosing call. The replay verifies both releases have finished at return. [webSearch.ts:248](../../src/handlers/webSearch.ts#L248) sends completion without waiting once results are accepted. |
| #63 | A standalone installation followed by an unconfigured replacement scored 1, then an identical configuration erased the document in all three modes. | [meta.ts:85–114](../../src/core/vector/store/meta.ts#L85) marks the empty table in its creation transaction. [chunks.ts:134](../../src/core/vector/store/chunks.ts#L134) calls [meta.ts:31](../../src/core/vector/store/meta.ts#L31) to copy that version to the populated index in the write transaction. An empty installation keeps the two existing configuration rows. A populated index without a format record still rebuilds. |
| #64 | With three inputs, a cold sibling gained a 304, spent the third input and changed from lexical 0.5 to hybrid 1 in one order. | [policy.ts:44](../../src/core/security/policy.ts#L44) snapshots admission identities. [webSearch.ts:52](../../src/handlers/webSearch.ts#L52) forces a fresh read for newly admitted records. Warm controls keep both 304s and live authorization checks still apply. |
| #65 | The larger semantic result turned the entire 1,000-byte read into a limit error. A second test found no lexical shares when ranking had no time left. | [readFromPage.ts:361](../../src/handlers/readFromPage.ts#L361) charges each output to its ranking budget, preserving method, outcome and warnings on an oversized entry. [budget.ts:455](../../src/core/security/budget.ts#L455) keeps output shares when the semantic slice is zero. |
| #66 | A 105 ms result succeeded at 1,112 ms and disappeared at 1,113 ms. An intermediate three-query test found a further drop from 1,700 ms to 1,000 ms. | [budget.ts:412](../../src/core/security/budget.ts#L412) budgets the residual window and later windows separately. When durations differ, stable rank assigns the earlier time slots. The test scans ten deadlines in both orders. |
| #67 | Two hundred and eight generated cases stopped before settlement. The former web oracle conflated duplicate entries and counters. | [webSearch.ts:111](../../src/handlers/webSearch.ts#L111) checks shape and operator limits. [budget.ts:507](../../src/core/security/budget.ts#L507) rejects unfunded slots before reserving points. The expanded replay compares occurrence-specific methods, warnings, scores and debits. |
| #68 | The README implied four points for four Google submissions. Two 503→success sequences used two points. Standalone calls bypassed the common reservation method. | [searchProvider.ts:133](../../src/core/search/searchProvider.ts#L133) and [README.md:128](../../README.md#L128) define one point per logical query. This keeps retries within the owner's deadline and avoids spending a sibling's rate slot. The two real HTTP tests check four submission debits and two reservations. |

## Mutation results

Each Jest run changed one expression or statement in memory. All 20 mutations produced assertion failures. Counts below are failed Jest tests for the selected regression, independent of the number of replay cases.

| Finding | Mutation | Failed tests |
| --- | --- | ---: |
| #56 | Remove the DOUBLE insertion cast | 6 |
| #56 | Add 0.000001 to the persisted score for threshold comparison | 2 |
| #60 | Await the child drain before publishing | 1 |
| #60 | Await completion progress after acceptance | 1 |
| #63 | Omit the schema marker | 3 |
| #63 | Exclude the installed version when copying the populated marker | 3 |
| #64 | Permit newly admitted cache entries | 1 |
| #64 | Force even warm records to refresh | 1 |
| #65 | Use the parent as every output owner | 1 |
| #65 | Charge zero output bytes | 1 |
| #65 | Drop the slots when no ranking time remains | 1 |
| #66 | Give every query the shortest window duration | 4 |
| #66 | Dispatch unequal windows by caller position | 4 |
| #67 | Reinstate whole-batch remaining-submission validation | 1 |
| #67 | Reuse the first duplicate's semantic result | 1 |
| #67 | Change only the first web entry's method to semantic | 1 |
| #68 | Bypass the common reservation method for standalone queries | 1 |
| #68 | Reserve again after a batch already reserved its points | 1 |
| Retry replacements | Allocate indivisible units by position | 2 |
| Provider payload replacement | Halve the serialized byte debit | 3 |
