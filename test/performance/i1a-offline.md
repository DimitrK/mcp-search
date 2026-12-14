# I1a offline comparison

The current protocol follows design v5.2 §11.1. The original measurements below predate the identical-code control.

Run `node test/performance/i1a-offline.mjs` from the worktree root on an idle machine with dependencies installed and commit 2f3f6a8 available. Run with Node 26.12.1, browser operations unavailable, inline DuckDB, no extension downloads and a new private directory per variant. Both use the same local HTTP fixtures, credentials, constant embeddings and in-memory MCP transport. The baseline uses Git objects. Test substitutions route the provider and fixture pages to loopback, preserve the loopback embedding address inside Docker and suppress log I/O in both variants.

Each of the twelve scenarios carries one point. Search requires evidence from the matching page, including both queries for the multi-query case. Exact text must survive in long technical documentation, Greek prose, a code example and a quoted untrusted instruction. Literal matching must preserve the baseline UTF-16 offset. Local embedding must receive a request and deliver relevant content without an outage warning. The outage fixture must still yield matching text. A plain HTTP page must work with no browser. A repeated eligible lookup must avoid another fetch. A compact lookup must include the match within 4096 payload bytes. This last scenario is a size proxy for small contexts. The fixtures measure transport and retrieval behavior, not model reasoning or real-world ranking quality.

Freeze the fixture strings, order, thresholds and sampling code before running. Compare completed tasks out of 12 and first-pass calls per successful task. Require both variants to complete all 12 since a single loss would exceed three percentage points. Allow at most 20% additional calls. Estimate metadata overhead at one token per four UTF-8 bytes of the largest response metadata object, rounded up, with a ceiling of 100 tokens. Time serial cached literal MCP calls with the same page, client and pattern, excluding 200 warmups. Use the 950th sorted observation of 1000 per variant.
Run five comparisons with A at `2f3f6a8` and B at the candidate. Then run five identical-code controls with A and B both at the candidate. In each series run AB, BA, AB, BA, AB. Each individual variant runs in a fresh Node process with a private directory and its own loopback fixtures. Redirect standard output to a JSON file to retain all 20,000 measured timings in acquisition order, grouped by series, pair and variant. Record the PID, revision, scenario results and p95 alongside each array.

For every pair compute the signed percentage change as `100 × (p95 B / p95 A − 1)` regardless of order. Report the third sorted comparison change alongside the full minimum-to-maximum interval of the five signed control changes. Inside that interval, including either endpoint, the latency verdict is **inconclusive**. Outside it, an increase over 15% fails. Every pair must independently pass the other gates. Security violations are independent blockers assessed by the integration tests. This comparison does not certify later increments or delivery completeness.

## Recorded comparison on feat/security-i1a

Both variants completed all 12 tasks in 12 first-pass calls in every pair. The literal offset was 33 UTF-16 code units. The largest I1a metadata object cost 49 estimated tokens. Each p95 below uses the 950th sorted observation out of 1,000 measured calls.

| Run | 2f3f6a8 p95 (ms) | I1a p95 (ms) | Change |
| --- | ---: | ---: | ---: |
| 1 | 0.298675 | 0.324342 | +8.59% |
| 2 | 0.275340 | 0.312967 | +13.67% |
| 3 | 0.288758 | 0.369552 | +27.98% |
| 4 | 0.282342 | 0.293425 | +3.93% |
| 5 | 0.286425 | 0.301592 | +5.30% |

The historical median change of **+8.59%** does not establish a pass under the [v5.2 latency protocol](i1b-offline.md#protocol-for-v52). The earlier protocol lacked alternating order, separate processes per variant, retained raw timings and an identical-code control. Run 3 exceeded 15% individually. The comparison retains that observation. No samples were trimmed. These sub-millisecond results describe this host and fixture set.
