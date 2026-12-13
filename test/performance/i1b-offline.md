# I1b offline comparison

Run I1B=1 node test/performance/i1a-offline.mjs on Node 26.12.1. Use the same frozen scenarios, fixture strings, task and call definitions, per-run sample counts, median p95 change and thresholds as [I1a](i1a-offline.md). Compare 47beb0b to this worktree using each revision's own page worker. For 0.6.0 read the same fields under payload. Measure the largest logical security, delivery and notice object on ordinary complete results without warnings or conditions, rounded up at four UTF-8 bytes per token. The 100-token target applies to these fixtures. Both revisions must pass all twelve tasks. Maximum increases are 20% for calls and 15% for median paired cached p95. Security failures are independent blockers.

## Protocol for v5.2

**Open. This gate cannot be certified while other work is running on the host.** Wait for an idle host and a clean candidate. From the worktree root use `I1B=1 node test/performance/i1a-offline.mjs`. For a discarded functional smoke only, append `--smoke` (two warmups, five samples, no latency verdict).

Each of five comparison pairs launches two fresh Node processes sequentially, alternating reference first on odd pairs and candidate first on even pairs. The reference is `47beb0b`. Five more pairs use the candidate as both reference and candidate with the same order schedule. Each process runs all twelve fixtures, then 200 warmups and 1,000 serial eligible cached literal calls. The p95 is the 950th sorted measured call. For each pair compute 100 × (candidate p95 / reference p95 − 1), independent of execution order.

The harness writes each variant immediately to `test-results/offline/i1b-<unique>/{comparison,control}-<pair>-{reference,candidate}.json`. Keep all 20 files with `summary.json` as release evidence. Each contains ordered `warmupsMs` and `samplesMs`, PID, revision, order, task results and p95. The summary records HEAD, Node version, all paired results, comparison median and the minimum and maximum control changes. A median inside that inclusive range is inconclusive, even below 15%. Outside it the 15% threshold applies. Inconclusive results, regressions and failed non-latency checks exit nonzero.

Astra's review reported +21.79% with control spread −28.73% to +102.72% on this host. That comparison is inconclusive. The historical measurements below used a superseded protocol.

## Historical measurements

These comparisons use the [frozen I1a definitions](i1a-offline.md). Each row reports the 950th sorted cached call out of 1,000 per revision after 200 warmups. The old protocol used the median of five percentage changes. The single preliminary pair is included for traceability and excluded from the five-pair medians. The first series overlapped other CPU-intensive verification. The second started after the I1b checks and mutation runs had completed. The third series followed profiling and reuse of immutable single-page envelope fields, a full-window shortcut and direct literal evidence accounting. The machine is shared. There were no concurrent I1b test runs during the second or third comparisons.

A separate CPU profile between the second and third series used 10,000 calls per variant with inspector sampling enabled. Its diagnostic p95 values were 0.297799 ms and 0.614556 ms. Profiling changes the workload and these numbers are excluded from the release comparison.

| Series | Pair | 47beb0b p95 (ms) | Candidate p95 (ms) | Change | Tasks completed, old / new | Calls, old / new | New ordinary peak tokens |
| --- | ---: | ---: | ---: | ---: | --- | --- | ---: |
| Pilot | 1 | 0.417385 | 0.585097 | +40.18% | 12 / 12 | 12 / 12 | 90 |
| Initial | 1 | 0.316466 | 0.480095 | +51.71% | 12 / 12 | 12 / 12 | 90 |
| Initial | 2 | 0.488553 | 0.637891 | +30.57% | 12 / 12 | 12 / 12 | 90 |
| Initial | 3 | 0.826895 | 0.947940 | +14.64% | 12 / 12 | 12 / 12 | 90 |
| Initial | 4 | 1.266156 | 7.836106 | +518.89% | 12 / 12 | 12 / 12 | 90 |
| Initial | 5 | 2.030924 | 5.326838 | +162.29% | 12 / 12 | 12 / 12 | 90 |
| Initial median | | | | **+51.71%** | above 15% | | |
| Second | 1 | 0.329008 | 0.527054 | +60.19% | 12 / 12 | 12 / 12 | 90 |
| Second | 2 | 0.337466 | 0.451512 | +33.79% | 12 / 12 | 12 / 12 | 90 |
| Second | 3 | 0.322008 | 0.553305 | +71.83% | 12 / 12 | 12 / 12 | 90 |
| Second | 4 | 0.379760 | 0.527054 | +38.79% | 12 / 12 | 12 / 12 | 90 |
| Second | 5 | 0.346216 | 0.478637 | +38.25% | 12 / 12 | 12 / 12 | 90 |
| Second median | | | | **+38.79%** | above 15% | | |
| Third | 1 | 0.312674 | 0.415635 | +32.93% | 12 / 12 | 12 / 12 | 90 |
| Third | 2 | 0.331633 | 0.460844 | +38.96% | 12 / 12 | 12 / 12 | 90 |
| Third | 3 | 0.347967 | 0.412718 | +18.61% | 12 / 12 | 12 / 12 | 90 |
| Third | 4 | 0.407177 | 0.374510 | -8.02% | 12 / 12 | 12 / 12 | 90 |
| Third | 5 | 0.326674 | 0.468428 | +43.39% | 12 / 12 | 12 / 12 | 90 |
| Third median | | | | **+32.93%** | above 15% | | |

The literal offset remained 33 UTF-16 code units throughout. Each run checked that measured calls did not trigger a new fetch.

## Round 1 descriptive comparison

The former `I1B=1 node test/performance/i1a-offline.mjs` ran on Node 26.12.1 after the candidate Jest and mutation processes exited. The machine is shared and other jobs were active. The candidate was `abc4243` with production code unchanged since `ad6526d`. Each paired change compares the 950th sorted call of 1,000 per revision after 200 warmups. The table shows baseline / candidate for all paired counts.

| Pair | 47beb0b p95 (ms) | Candidate p95 (ms) | Change | Tasks / 12 | Calls | Peak tokens | UTF-16 offset |
| ---: | ---: | ---: | ---: | --- | --- | --- | --- |
| 1 | 0.362552 | 0.373636 | +3.057217% | 12 / 12 | 12 / 12 | 49 / 90 | 33 / 33 |
| 2 | 0.310925 | 0.341843 | +9.943877% | 12 / 12 | 12 / 12 | 49 / 90 | 33 / 33 |
| 3 | 0.376844 | 0.380636 | +1.006252% | 12 / 12 | 12 / 12 | 49 / 90 | 33 / 33 |
| 4 | 0.498473 | 0.442762 | -11.176333% | 12 / 12 | 12 / 12 | 49 / 90 | 33 / 33 |
| 5 | 0.304509 | 0.311801 | +2.394675% | 12 / 12 | 12 / 12 | 49 / 90 | 33 / 33 |

**Descriptive median only, +2.394675%.** These five pairs cannot establish release readiness. They shared a process within each pair, ran the baseline first every time, discarded per-call timings and lacked an identical-code control. Every measured call reused the eligible cached page. All pairs also passed the task, call-count, offset and envelope checks.

## Round 1 response costs

The review and candidate diagnostics each sampled 5,000 cached literal calls. The candidate used a disposable instrumented copy of the offline harness with the same literal fixture. The timings below are medians in microseconds, measured inside publication. They exclude transport, client parsing and other handler work.

| Stage | Review at d46e845 | Candidate | Reduction |
| --- | ---: | ---: | ---: |
| Envelope and capability lookup | 2.916 | 1.167 | 1.749 |
| Validation and source linkage | 24.793 | 11.375 | 13.418 |
| Body serialization and text construction | 11.958 | 5.834 | 6.124 |
| Output construction and size measurement | 18.959 | 2.625 | 16.334 |
| Evidence count | 2.042 | 1.750 | 0.292 |

The ordinary envelope was already reused. The new path also reuses validated, deeply frozen server fields and their serialized prefix. A new capability snapshot gets its own validation and framing measurement. Each request still parses the strict literal payload and checks source eligibility and linkage. Other final bodies use the full strict result schema. The size calculation counts two copies of the UTF-8 JSON, one extra byte per quote and backslash in the outer text string, and the exact wrapper, metadata, image and error fields. This removes a second traversal of the payload solely to measure it.

The instrumented diagnostic pair measured p95 of 0.292551 ms and 0.310343 ms (+6.08%). Both variants completed 12 tasks in 12 first-pass calls at offset 33. Their largest metadata estimates were 49 and 90 tokens. This diagnostic uses a different sample count and is excluded from the five-pair gate.
