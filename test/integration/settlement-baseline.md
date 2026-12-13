# Settlement replay at `6dd506a`

Run `node_modules/.bin/jest --runInBand test/integration/settlement.test.ts` with the test commit on top of the baseline. The virtual clock drives four settlements per case. The controls change input order, provider latency order and one query’s embedding success separately. Each row lists zero-based case numbers within the indicated seed. A case is counted once even when several comparisons fail.

The three-query submission group includes cases where zero or one embedding input forces lexical fallback. The query debit still follows the positional remainder in that version. The rate group keeps B’s response at 2,100 ms. The commit group varies the second crawl under a 6,000 ms call limit.

| Cause | Cases | Seed | Case numbers |
| --- | ---: | ---: | --- |
| chunks=1 | 13 | 56 | 10, 30, 50, 70, 90, 110, 130, 150, 170, 190, 210, 230, 250 |
| chunks=1 | 13 | 59 | 10, 30, 50, 70, 90, 110, 130, 150, 170, 190, 210, 230, 250 |
| chunks=1 | 13 | 60 | 10, 30, 50, 70, 90, 110, 130, 150, 170, 190, 210, 230, 250 |
| chunks=1 | 13 | 61 | 10, 30, 50, 70, 90, 110, 130, 150, 170, 190, 210, 230, 250 |
| chunks=1 | 13 | 62 | 10, 30, 50, 70, 90, 110, 130, 150, 170, 190, 210, 230, 250 |
| chunks=1 | 13 | 543 | 10, 30, 50, 70, 90, 110, 130, 150, 170, 190, 210, 230, 250 |
| chunks=1 | 13 | 6001 | 10, 30, 50, 70, 90, 110, 130, 150, 170, 190, 210, 230, 250 |
| chunks=1 | 13 | 20261213 | 10, 30, 50, 70, 90, 110, 130, 150, 170, 190, 210, 230, 250 |
| commit | 9 | 56 | 17, 57, 77, 117, 137, 157, 177, 197, 217 |
| commit | 7 | 59 | 17, 117, 137, 177, 197, 217, 237 |
| commit | 11 | 60 | 17, 37, 57, 77, 97, 117, 137, 157, 177, 197, 217 |
| commit | 7 | 61 | 17, 37, 77, 97, 117, 177, 197 |
| commit | 7 | 62 | 17, 37, 57, 77, 137, 197, 237 |
| commit | 10 | 543 | 17, 57, 77, 97, 117, 137, 177, 197, 217, 237 |
| commit | 7 | 6001 | 37, 137, 157, 177, 197, 217, 237 |
| commit | 11 | 20261213 | 17, 37, 77, 97, 117, 137, 157, 177, 197, 217, 237 |
| inputRemainder | 12 | 56 | 18, 38, 58, 78, 98, 118, 138, 158, 178, 198, 218, 238 |
| inputRemainder | 12 | 59 | 18, 38, 58, 78, 98, 118, 138, 158, 178, 198, 218, 238 |
| inputRemainder | 12 | 60 | 18, 38, 58, 78, 98, 118, 138, 158, 178, 198, 218, 238 |
| inputRemainder | 12 | 61 | 18, 38, 58, 78, 98, 118, 138, 158, 178, 198, 218, 238 |
| inputRemainder | 12 | 62 | 18, 38, 58, 78, 98, 118, 138, 158, 178, 198, 218, 238 |
| inputRemainder | 12 | 543 | 18, 38, 58, 78, 98, 118, 138, 158, 178, 198, 218, 238 |
| inputRemainder | 12 | 6001 | 18, 38, 58, 78, 98, 118, 138, 158, 178, 198, 218, 238 |
| inputRemainder | 12 | 20261213 | 18, 38, 58, 78, 98, 118, 138, 158, 178, 198, 218, 238 |
| pages=1 | 13 | 56 | 7, 27, 47, 67, 87, 107, 127, 147, 167, 187, 207, 227, 247 |
| pages=1 | 13 | 59 | 7, 27, 47, 67, 87, 107, 127, 147, 167, 187, 207, 227, 247 |
| pages=1 | 13 | 60 | 7, 27, 47, 67, 87, 107, 127, 147, 167, 187, 207, 227, 247 |
| pages=1 | 13 | 61 | 7, 27, 47, 67, 87, 107, 127, 147, 167, 187, 207, 227, 247 |
| pages=1 | 13 | 62 | 7, 27, 47, 67, 87, 107, 127, 147, 167, 187, 207, 227, 247 |
| pages=1 | 13 | 543 | 7, 27, 47, 67, 87, 107, 127, 147, 167, 187, 207, 227, 247 |
| pages=1 | 13 | 6001 | 7, 27, 47, 67, 87, 107, 127, 147, 167, 187, 207, 227, 247 |
| pages=1 | 13 | 20261213 | 7, 27, 47, 67, 87, 107, 127, 147, 167, 187, 207, 227, 247 |
| rate | 12 | 56 | 16, 36, 56, 76, 96, 116, 136, 156, 176, 196, 216, 236 |
| rate | 12 | 59 | 16, 36, 56, 76, 96, 116, 136, 156, 176, 196, 216, 236 |
| rate | 12 | 60 | 16, 36, 56, 76, 96, 116, 136, 156, 176, 196, 216, 236 |
| rate | 12 | 61 | 16, 36, 56, 76, 96, 116, 136, 156, 176, 196, 216, 236 |
| rate | 12 | 62 | 16, 36, 56, 76, 96, 116, 136, 156, 176, 196, 216, 236 |
| rate | 12 | 543 | 16, 36, 56, 76, 96, 116, 136, 156, 176, 196, 216, 236 |
| rate | 12 | 6001 | 16, 36, 56, 76, 96, 116, 136, 156, 176, 196, 216, 236 |
| rate | 12 | 20261213 | 16, 36, 56, 76, 96, 116, 136, 156, 176, 196, 216, 236 |
| submissionRemainder | 44 | 56 | 8, 11, 19, 23, 39, 59, 65, 71, 79, 82, 85, 94, 99, 104, 105, 108, 111, 119, 125, 139, 145, 148, 151, 159, 162, 164, 165, 168, 174, 179, 183, 184, 199, 202, 204, 205, 219, 228, 231, 239, 244, 245, 248, 251 |
| submissionRemainder | 44 | 59 | 2, 4, 8, 14, 19, 31, 39, 43, 45, 51, 59, 64, 68, 79, 83, 88, 99, 102, 103, 105, 119, 124, 128, 139, 142, 148, 154, 159, 163, 168, 179, 182, 183, 184, 188, 199, 204, 219, 223, 224, 239, 242, 245, 251 |
| submissionRemainder | 33 | 60 | 5, 19, 23, 39, 48, 59, 65, 79, 82, 83, 88, 91, 99, 104, 108, 119, 125, 139, 148, 159, 162, 174, 179, 191, 199, 204, 219, 223, 224, 239, 244, 245, 254 |
| submissionRemainder | 37 | 61 | 19, 23, 28, 31, 34, 39, 48, 54, 59, 62, 65, 71, 79, 85, 99, 105, 111, 119, 124, 125, 139, 142, 151, 159, 162, 179, 182, 184, 188, 194, 199, 202, 203, 211, 219, 239, 244 |
| submissionRemainder | 38 | 62 | 11, 19, 34, 39, 45, 51, 54, 59, 64, 68, 71, 79, 82, 91, 99, 119, 124, 125, 139, 151, 159, 162, 163, 179, 184, 185, 194, 199, 205, 211, 214, 219, 223, 234, 239, 242, 244, 248 |
| submissionRemainder | 47 | 543 | 5, 8, 11, 19, 22, 34, 39, 43, 45, 48, 54, 59, 63, 71, 79, 82, 94, 99, 104, 119, 123, 124, 125, 134, 139, 142, 151, 154, 159, 163, 164, 165, 174, 179, 182, 199, 204, 208, 211, 219, 223, 225, 234, 239, 243, 244, 251 |
| submissionRemainder | 46 | 6001 | 4, 8, 11, 14, 19, 25, 31, 39, 44, 45, 59, 62, 64, 65, 68, 79, 84, 99, 108, 114, 119, 122, 125, 128, 134, 139, 145, 159, 163, 164, 168, 171, 174, 179, 185, 199, 202, 214, 219, 225, 231, 239, 242, 244, 251, 254 |
| submissionRemainder | 39 | 20261213 | 3, 19, 31, 39, 42, 45, 48, 54, 59, 63, 65, 68, 74, 79, 83, 84, 85, 88, 99, 103, 119, 124, 134, 139, 143, 144, 145, 159, 162, 168, 179, 199, 202, 203, 214, 219, 228, 239, 243 |
| text1837 | 13 | 56 | 15, 35, 55, 75, 95, 115, 135, 155, 175, 195, 215, 235, 255 |
| text1837 | 12 | 59 | 15, 35, 55, 75, 95, 115, 135, 155, 175, 195, 215, 235 |
| text1837 | 11 | 60 | 15, 35, 55, 75, 95, 115, 135, 195, 215, 235, 255 |
| text1837 | 12 | 61 | 35, 55, 75, 95, 115, 135, 155, 175, 195, 215, 235, 255 |
| text1837 | 8 | 62 | 15, 35, 55, 115, 175, 195, 215, 255 |
| text1837 | 12 | 543 | 35, 55, 75, 95, 115, 135, 155, 175, 195, 215, 235, 255 |
| text1837 | 12 | 6001 | 15, 35, 55, 75, 95, 115, 155, 175, 195, 215, 235, 255 |
| text1837 | 12 | 20261213 | 15, 35, 55, 75, 95, 115, 135, 155, 175, 195, 215, 255 |

889 of 2,048 cases failed.

## Round 10 results

The generator uses a 32-bit linear congruential generator with seeds `56, 59, 60, 61, 62, 543, 6001, 20261213`. Each seed has 256 cases. The fixture runs the provider limiter, search handler, page handler and transient ranking under a virtual clock. It substitutes transport and a fixed-size extraction. The clock drives immediate, 2,700 ms and page-deadline (3,000 ms) crawl timeouts. Each case uses two to four queries and concurrency one or two. Zero capacity comes from prior charges, preserving the positive operator limits. Prior searches set the starting rate window.

The comparison uses query identity, outcome or error, provider item, score, warnings and per-query usage counters. The embedding flip compares only unchanged siblings. Reversing the inputs preserves each query's provider response time. Reversing latency keeps input order fixed.

| Baseline discrepancy | Failed cases at `6dd506a` | Failed after fixes |
| --- | ---: | ---: |
| Positional submission remainder | 328 | 0 |
| Positional embedding-input remainder | 96 | 0 |
| Provider rate wait | 96 | 0 |
| Accepted response lost on timeout | 69 | 0 |
| Shared pages | 104 | 0 |
| Shared chunks | 104 | 0 |
| Shared text at 1,837 bytes | 92 | 0 |
| Total | 889 | 0 |

## Mutation checks

Each row changes one control during Jest transformation. The named checks ran against the affected module in isolation. All 20 mutations produced assertion failures. Test locations refer to `retrievalContract.test.ts` for #56 and `settlement.test.ts` for the other findings.

| Control and source | Mutation | Failing test and line |
| --- | --- | --- |
| #56 `validateVector.ts:17` | Square the original values without scaling | Transient minimum DOUBLE, 605 |
| #56 `store/chunks.ts:158` | Insert raw FLOAT components | Fresh FLOAT subnormal, 605 |
| #56 `store/chunks.ts:186` | Pass the raw query to DuckDB | 304 maximum DOUBLE, 605 |
| #56 `readFromPage.ts:175` | Keep raw transient documents | Transient maximum DOUBLE, 605 |
| #56 `readFromPage.ts:184` | Keep the raw transient query | Transient oblique cosine, 630 |
| #56 `validateVector.ts:27` | Return the unbounded quotient | Transient roundoff, 605, and threshold of one, 622 |
| #56 `store/meta.ts:59` | Rebuild on width change alone | Same-width legacy index, 639 |
| #56 `store/chunks.ts:112` | Mark the rebuilt index as raw | Same-width legacy index, 639 |
| Allocation `budget.ts:452` | Assign remainders by input position | Odd query remainder, 285 |
| Allocation `budget.ts:458` | Expose all remaining submissions | Odd query remainder, 285 |
| Allocation `budget.ts:459` | Expose all remaining embedding inputs | Odd input remainder, 285 |
| #59 `budget.ts:409` | Ignore the starting window | One remaining rate point, 300 |
| #59 `budget.ts:470` | Acquire the point inside the timed query | Fast and slow siblings, 158 |
| #59 `searchProvider.ts:145` | Skip limiter consumption | Fast and slow siblings, 158 |
| #60 `webSearch.ts:220` | Discard the accepted entry on rejection | Later crawl timeout, 167 |
| #60 `webSearch.ts:181` | Omit warning accumulation | Later crawl timeout, 167 |
| #60 `budget.ts:403` | Give the entire call deadline to child work | Last crawl at the call boundary, 309 |
| #61 `budget.ts:460` | Expose the page pool | One page token, 179 |
| #61 `budget.ts:461` | Expose the chunk pool | One chunk token, 179 |
| #62 `budget.ts:462` | Expose the text pool | Embedding success at 1,837 bytes, 193 |

In `cc388f6`, provider results were available before enrichment began. In `6dd506a`, the provider response, item updates and warning set became local to a single timed callback. Rejecting that callback replaced the query with an error. The handler now records each accepted result by input occurrence before crawling. It commits page results and warnings as each crawl completes and places errors on unfinished items.
