import childProcess from 'node:child_process';
const { pairedStudy, timings } = require('./paired.mjs');

afterEach(() => jest.restoreAllMocks());

test('p95 excludes warmups without sorting or discarding raw observations', () => {
  const samples = [20, ...Array.from({ length: 19 }, (_, i) => i + 1)];
  expect(timings([999, ...samples], 1)).toEqual({
    warmupsMs: [999],
    samplesMs: samples,
    p95ms: 19,
  });
});

function simulate(deltas: number[], smoke = false) {
  const files = new Map<string, { samplesMs: number[]; warmupsMs: number[] }>();
  const revisions: string[] = [];
  const spawn = jest.spyOn(childProcess, 'execFileSync').mockImplementation((_node, args) => {
    const index = revisions.length;
    expect(args).toEqual([
      'fixture',
      '--variant',
      expect.any(String),
      ...(smoke ? ['--smoke'] : []),
    ]);
    revisions.push((args as string[])[2]);
    const pair = Math.floor(index / 2);
    const secondRole = index % 2 !== (pair % 5) % 2;
    const p95ms = secondRole ? 100 + deltas[pair] : 100;
    return JSON.stringify({
      outcomes: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i, true])),
      taskCalls: 12,
      metaTokens: 90,
      offset: 33,
      ...timings([999, p95ms, 1], 1),
    });
  });
  const report = pairedStudy('fixture', 'old', 'new', smoke, files.set.bind(files));
  expect(spawn).toHaveBeenCalledTimes(20);
  expect(revisions).toEqual([
    'old',
    'new',
    'new',
    'old',
    'old',
    'new',
    'new',
    'old',
    'old',
    'new',
    ...Array(10).fill('new'),
  ]);
  expect(files.size).toBe(20);
  expect(files.get('comparison-2-candidate.json')).toMatchObject({
    warmupsMs: [999],
    samplesMs: [100 + deltas[1], 1],
  });
  return report;
}

test('fresh alternating processes retain every comparison and identical-code control', () => {
  const report = simulate([80, 2, 10, 5, 3, -29, 103, 1, 0, 0]);
  expect(report.control.map((p: { order: string[] }) => p.order)).toEqual(
    report.comparison.map((p: { order: string[] }) => p.order)
  );
  expect(report.controlSpread[0]).toBeCloseTo(-29);
  expect(report.controlSpread[1]).toBeCloseTo(103);
  expect(report.medianDeltaP95Percent).toBeCloseTo(5);
  expect(report.latency).toBe('inconclusive');
});
test.each([
  [14, 'pass'],
  [16, 'fail'],
] as const)('outside control spread the gate applies at %i%%', (delta, expected) => {
  expect(simulate([...Array(5).fill(delta), ...Array(5).fill(0)]).latency).toBe(expected);
});
test('smoke never reports timing results', () => {
  expect(simulate(Array(10).fill(1), true)).toEqual({ nonLatencyOK: true });
});
