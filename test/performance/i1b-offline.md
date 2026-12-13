# I1b offline comparison

Run I1B=1 node test/performance/i1a-offline.mjs on Node 26.12.1. Use the same frozen scenarios, fixture strings, task and call definitions, per-run sample counts, median p95 change and thresholds as [I1a](i1a-offline.md). Compare 47beb0b to this worktree using each revision's own page worker. For 0.6.0 read the same fields under payload. Measure the largest logical security, delivery and notice object on ordinary complete results without warnings or conditions, rounded up at four UTF-8 bytes per token. The 100-token target applies to these fixtures. Both revisions must pass all twelve tasks. Maximum increases are 20% for calls and 15% for median paired cached p95. Security failures are independent blockers.

## Measurements

These comparisons use the [frozen I1a definitions](i1a-offline.md). Each row reports the 950th sorted cached call out of 1,000 per revision after 200 warmups. The gate uses the median of five percentage changes. The single preliminary pair is included for traceability and excluded from the five-pair medians. The first series overlapped other CPU-intensive verification. The second started after the I1b checks and mutation runs had completed. The third series followed profiling and reuse of immutable single-page envelope fields, a full-window shortcut and direct literal evidence accounting. The machine is shared. There were no concurrent I1b test runs during the second or third comparisons.

A separate CPU profile between the second and third series used 10,000 calls per variant with inspector sampling enabled. Its diagnostic p95 values were 0.297799 ms and 0.614556 ms. Profiling changes the workload and these numbers are excluded from the release comparison.

| Series | Pair | 47beb0b p95 (ms) | Candidate p95 (ms) | Change | Tasks completed, old / new | Calls, old / new | New ordinary peak tokens |
| --- | ---: | ---: | ---: | ---: | --- | --- | ---: |
| Pilot | 1 | 0.417385 | 0.585097 | +40.18% | 12 / 12 | 12 / 12 | 90 |
| Initial | 1 | 0.316466 | 0.480095 | +51.71% | 12 / 12 | 12 / 12 | 90 |
| Initial | 2 | 0.488553 | 0.637891 | +30.57% | 12 / 12 | 12 / 12 | 90 |
| Initial | 3 | 0.826895 | 0.947940 | +14.64% | 12 / 12 | 12 / 12 | 90 |
| Initial | 4 | 1.266156 | 7.836106 | +518.89% | 12 / 12 | 12 / 12 | 90 |
| Initial | 5 | 2.030924 | 5.326838 | +162.29% | 12 / 12 | 12 / 12 | 90 |
| Initial median | | | | **+51.71%** | failed latency gate | | |
| Second | 1 | 0.329008 | 0.527054 | +60.19% | 12 / 12 | 12 / 12 | 90 |
| Second | 2 | 0.337466 | 0.451512 | +33.79% | 12 / 12 | 12 / 12 | 90 |
| Second | 3 | 0.322008 | 0.553305 | +71.83% | 12 / 12 | 12 / 12 | 90 |
| Second | 4 | 0.379760 | 0.527054 | +38.79% | 12 / 12 | 12 / 12 | 90 |
| Second | 5 | 0.346216 | 0.478637 | +38.25% | 12 / 12 | 12 / 12 | 90 |
| Second median | | | | **+38.79%** | failed latency gate | | |
| Third | 1 | 0.312674 | 0.415635 | +32.93% | 12 / 12 | 12 / 12 | 90 |
| Third | 2 | 0.331633 | 0.460844 | +38.96% | 12 / 12 | 12 / 12 | 90 |
| Third | 3 | 0.347967 | 0.412718 | +18.61% | 12 / 12 | 12 / 12 | 90 |
| Third | 4 | 0.407177 | 0.374510 | -8.02% | 12 / 12 | 12 / 12 | 90 |
| Third | 5 | 0.326674 | 0.468428 | +43.39% | 12 / 12 | 12 / 12 | 90 |
| Third median | | | | **+32.93%** | failed latency gate | | |

The literal offset remained 33 UTF-16 code units throughout. Each run checked that measured calls did not trigger a new fetch.
