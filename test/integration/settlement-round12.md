# Settlement contract replay, round 12

With production files at `1906dc3`, run `node_modules/.bin/jest --runInBand test/integration/settlementContract.test.ts --silent`.

```
Test Suites: 1 failed, 1 total
Tests:       19 failed, 9 passed, 28 total
Snapshots:   0 total
Time:        10.737 s
```

| Clause | Test names in settlementContract.test.ts | Failed / total |
| --- | --- | --- |
| 1 | fixed ownership survives unused and exhausted sibling allowances | 0 / 1 |
| 2 | expired crawl cannot retain the next page slot (#69), direct ranking publishes before cancellation drains (#70) | 2 / 2 |
| 3 | a new rate window never dilutes an existing share (#72) | 1 / 1 |
| 4 | link permutation cannot redirect a scarce page | 1 / 1 |
| 5 | direct completion notification cannot revoke accepted ranking, provider fields and fallback warnings survive later expiry | 1 / 2 |
| 6 | bound unit bytes and exact threshold 1, 0.8, 0.5 on fresh, 304 and transient (#56), insertion and ranking carry the vector outside SQL (#56), inline/thread/process unconfigured rows persist without ranking (#63), storage documentation names the installed format (#73) | 7 / 14 |
| 7 | fresh/304/transient last submission follows the same occurrence (#71) | 3 / 3 |
| 8 | continuation advances by delivered UTF-8 bytes or emits no cursor | 1 / 1 |
| 9 | one funded success cannot replace both occurrences with a limit error (#65) | 1 / 1 |
| §9 | rank after floors, cap duplicate sources and ignore display cost, short evidence is never padded and escaped text fits remaining capacity | 2 / 2 |

The baseline lacks a paged evidence allocator. The three tests of that interface failed at invocation. The other 16 failures were mismatches on existing paths. The original property tests were left intact. The separate Astra #63 correction in securityI1a.test.ts is outside these counts.
