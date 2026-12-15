import '../fixtures/publicDeployment';
import { clearEnvironmentCache } from '../../src/config/environment';
import { BatchedSearchProvider } from '../../src/core/search/searchProvider';
import { createSearchProviderFromEnvironment } from '../../src/core/search/searchProviderFactory';
import { onCancel, scope, withCall, withPage, type Budget } from '../../src/core/security/budget';
import { settleQueries } from '../../src/core/similarity/retrieval';
import { ceilings } from '../../src/core/security/limits';
import { fetchUrl } from '../../src/core/content/httpContentFetcher';
import { serviceRequest } from '../../src/core/security/fetchGuard';
import { handleWebSearch } from '../../src/handlers/webSearch';
import { TimeoutError } from '../../src/mcp/errors';
import * as logging from '../../src/utils/logger';
import { createLogger } from '../../src/utils/logger';

jest.mock('../../src/core/search/searchProviderFactory');
jest.mock('../../src/core/content/httpContentFetcher');
jest.mock('../../src/core/security/fetchGuard');
jest.mock('node:timers/promises', () => ({
  setTimeout: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
}));
jest.mock('../../src/core/content/pageProcessor', () => ({
  preparePage: async (text: string) => {
    const { budget } = scope();
    budget.charge('chunks');
    budget.charge('textBytes', 200);
    return {
      metadata: {},
      extraction: { textContent: text },
      chunks: [{ id: text, text, tokens: 120, sectionPath: [] }],
    };
  },
}));

const log = createLogger({ write() {} });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const units = ['queries', 'embeddingInputs', 'pages', 'chunks', 'textBytes'] as const;
type Unit = (typeof units)[number];
type Scenario = {
  concurrency: number;
  limits?: Partial<Record<Unit, number>>;
  latency?: Record<string, number>;
  failed?: string[];
  timeout?: Record<string, number>;
  callMs?: number;
  freeSlots?: number;
  cleanupMs?: number;
  progressMs?: number;
};

beforeAll(() => {
  process.env.ALLOW_RETENTION = 'false';
  clearEnvironmentCache();
  jest.spyOn(logging, 'createChildLogger').mockReturnValue(log);
  jest.useFakeTimers();
});
afterAll(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// Keep real settlement, rate limiter, provider result charging, page scopes,
// transient embedding, lexical fallback and serialization. Only I/O and the
// size of extracted text are synthetic.
async function run(order: string[], scenario: Scenario) {
  const {
    concurrency,
    limits = {},
    latency = {},
    failed = [],
    timeout = {},
    callMs = 45000,
  } = scenario;
  const tokens = new Map<string, Budget['used'][]>();
  const starts: Record<string, number> = {};
  const slices: Record<string, number> = {};
  const released: string[] = [];
  class Provider extends BatchedSearchProvider {
    readonly name = 'google' as const;
    readonly displayName = 'fixture';
    constructor() {
      super(concurrency, log);
    }
    protected async searchSingle(query: string) {
      const { budget, end } = scope();
      starts[query] = performance.now();
      slices[query] = end - performance.now();
      if (!tokens.has(query)) tokens.set(query, []);
      tokens.get(query)!.push(budget.used);
      budget.queries(query);
      if (latency[query]) await wait(latency[query]);
      const items = Array.from({ length: query in timeout ? 2 : 1 }, (_, index) => ({
        title: query,
        link: `https://example.org/${query}/${index}`,
        displayLink: '',
        formattedUrl: '',
        snippet: '',
      }));
      const entry = { query, result: { provider: this.name, items } };
      items[0].snippet = 'x'.repeat(400 - Buffer.byteLength(JSON.stringify(entry)));
      return entry;
    }
  }
  const provider = new Provider();
  jest.mocked(createSearchProviderFromEnvironment).mockReturnValue(provider);
  // A prior call can leave zero or one points in the current rate window.
  for (let i = scenario.freeSlots ?? concurrency; i < concurrency; i++)
    await provider.search('prior');
  jest.mocked(fetchUrl).mockImplementation(async url => {
    const [, query, index] = new URL(url).pathname.split('/');
    if (index === '1') {
      if (scenario.cleanupMs)
        onCancel(async () => {
          await wait(scenario.cleanupMs!);
          released.push(query);
        });
      if (timeout[query]) await wait(timeout[query]);
      throw new TimeoutError('timeout', timeout[query]);
    }
    return { statusCode: 200, bodyText: query.repeat(100) };
  });
  jest.mocked(serviceRequest).mockImplementation(async (_, request) => {
    const input: string[] = JSON.parse(request.body!).input;
    scope().budget.submitEmbedding(input.length, input.slice(0, 1));
    if (failed.includes(input[0])) throw new Error('embedding unavailable');
    const data = input.map((_, index) => ({ index, embedding: Array(200).fill(0).fill(1, 0, 1) }));
    return { statusCode: 200, body: { json: async () => ({ data }) } } as Awaited<
      ReturnType<typeof serviceRequest>
    >;
  });
  const result = withCall(
    async () => {
      const { budget } = scope();
      // Operator ceilings stay positive. Exhaust capacity to exercise zero.
      for (const unit of units) {
        const left = limits[unit] ?? ceilings[unit];
        budget.charge(unit, budget.remaining(unit) - left);
      }
      const response = await handleWebSearch({ query: order }, log, {
        sendProgress: async progress => {
          if (progress === 100 && scenario.progressMs) await wait(scenario.progressMs);
        },
      });
      const body = JSON.parse(response.content[0].text);
      return body.payload ?? body;
    },
    undefined,
    { concurrency, callMs, pageMs: Math.min(callMs, 3000) }
  )
    .catch(error => ({ error: { code: error.message } }))
    .then(payload => ({ payload, drained: [...released].sort() }));
  await jest.runAllTimersAsync();
  const { payload, drained } = await result;
  // Match by position before stable sorting. Identical strings can own
  // different shares and must never overwrite one another in the oracle.
  const outcomes = order
    .map((query, index) => {
      const entry = payload.queries?.[index];
      if (entry && entry.query !== query) throw new Error('query order changed');
      return {
        query,
        error: entry?.error?.code ?? (entry ? undefined : payload.error?.code),
        items: entry?.result?.items.map((item: any) => ({
          title: item.title,
          outcome: item.retrieval?.outcome ?? item.error?.code,
          method: item.retrieval?.method,
          score: item.inPageMatchingReferences?.relevantChunks[0].score,
          scores: item.inPageMatchingReferences?.relevantChunks.map(
            (chunk: { score: number }) => chunk.score
          ),
          chunkBytes: item.inPageMatchingReferences?.relevantChunks.map((chunk: { text: string }) =>
            Buffer.byteLength(chunk.text)
          ),
          warnings: item.warnings,
        })),
        tokens: tokens.get(query)?.shift(),
      };
    })
    .sort((a, b) => a.query.localeCompare(b.query));
  jest.clearAllMocks();
  return {
    outcomes,
    warnings: payload.warnings,
    starts,
    slices,
    drained,
    settled: payload.queries?.length,
  };
}

const pair = ['a', 'b'];
test('lexical fallback retains output shares when no time remains for ranking (#65)', async () => {
  const rank = jest.fn(async () => []);
  const result = withCall(
    () =>
      withPage(async () => {
        await wait(800);
        const batch = await settleQueries(pair, rank);
        return batch.budgets.map(budget => budget.remaining('textBytes'));
      }),
    undefined,
    { pageMs: 1000, textBytes: 501 }
  );
  await jest.runAllTimersAsync();
  expect(await result).toEqual([251, 250]);
  expect(rank).not.toHaveBeenCalled();
});
test.each([
  { concurrency: 1, freeSlots: 1, count: 2 },
  { concurrency: 2, freeSlots: 1, count: 2 },
  { concurrency: 2, freeSlots: 1, count: 3 },
  { concurrency: 2, freeSlots: 1, count: 4 },
])(
  'rate window slices grow monotonically for $count queries at concurrency $concurrency (#66)',
  async ({ concurrency, freeSlots, count }) => {
    const order = Array.from('abcd'.slice(0, count));
    const scenario = {
      concurrency,
      freeSlots,
      latency: Object.fromEntries(order.map(key => [key, 105])),
    };
    const prior: Record<string, number> = {};
    for (const callMs of [1111, 1112, 1113, 1230, 1500, 2222, 2223, 3000, 3334, 4000]) {
      const forward = await run(order, { ...scenario, callMs });
      const reverse = await run([...order].reverse(), { ...scenario, callMs });
      expect(forward.outcomes[0].items).toMatchObject([{ title: 'a' }]);
      expect(reverse.outcomes).toEqual(forward.outcomes);
      for (const key of order) {
        const current = forward.slices[key] ?? 0;
        expect(current).toBeGreaterThanOrEqual(prior[key] ?? 0);
        expect(reverse.slices[key] ?? 0).toBe(current);
        prior[key] = current;
      }
    }
    expect(prior.b).toBeGreaterThanOrEqual(1000);
  }
);

test('provider rate slots preserve the second time slice after fast and slow siblings (#59)', async () => {
  const scenario = { concurrency: 1, callMs: 5500 };
  const fast = await run(pair, { ...scenario, latency: { a: 107 } });
  const slow = await run(pair, { ...scenario, latency: { a: 815 } });
  for (const { starts } of [fast, slow]) expect(starts.b - starts.a).toBeGreaterThanOrEqual(1000);
  expect(fast.slices.b).toBeGreaterThan(0);
  expect(fast.slices.b).toEqual(slow.slices.b);
});

test('later crawl timeout keeps provider fields, earlier lexical match and warning (#60)', async () => {
  const settings = { concurrency: 1, callMs: 6000, latency: { a: 350 }, failed: ['a'] };
  const control = await run(pair, { ...settings, timeout: { a: 0 } });
  const stalled = await run(pair, { ...settings, timeout: { a: 2700 } });
  expect(control.outcomes[0].items).toEqual([
    {
      title: 'a',
      outcome: 'lexical_match',
      method: 'lexical',
      score: 0.5,
      scores: [0.5],
      chunkBytes: [100],
      warnings: ['embedding_unavailable'],
    },
    { title: 'a', outcome: 'timeout' },
  ]);
  expect(stalled.outcomes).toEqual(control.outcomes);
  expect(stalled.warnings).toEqual(['embedding_unavailable']);
});

test.each(['pages', 'chunks'] as const)(
  'one %s token follows its owner across completion orders (#61)',
  async unit => {
    const settings = { concurrency: 2, limits: { [unit]: 1 } };
    const first = await run(pair, { ...settings, latency: { b: 10 } });
    const last = await run(pair, { ...settings, latency: { a: 10 } });
    expect(first.outcomes.map(row => row.items[0].outcome)).toEqual([
      'hybrid_match',
      'limit_exceeded',
    ]);
    expect(last.outcomes).toEqual(first.outcomes);
  }
);

test('embedding success cannot displace a provider item at 1837 bytes (#62)', async () => {
  const settings = { concurrency: 1, limits: { textBytes: 1837 } };
  const failure = await run(pair, { ...settings, failed: ['a'] });
  const success = await run(pair, settings);
  expect(failure.outcomes[1].items).toMatchObject([{ title: 'b' }]);
  expect(success.outcomes[1]).toEqual(failure.outcomes[1]);
});

const seeds = [56, 59, 60, 61, 62, 543, 6001, 20261213];
test.each(seeds)(
  'duplicate web occurrences retain their own method and debits seed %i (#67)',
  async seed => {
    const latency = { a: 10 + (seed % 30), b: 80 + (seed % 20) };
    const settings = { concurrency: 1 + (seed % 2), latency };
    const order = ['a', 'a', 'b'];
    const base = await run(order, settings);
    expect(base.outcomes).toMatchObject([
      {
        query: 'a',
        items: [{ method: 'hybrid', scores: [1] }],
        tokens: { queries: 2, embeddingInputs: 2 },
      },
      {
        query: 'a',
        items: [{ outcome: 'not_attempted', method: undefined, scores: undefined }],
        tokens: { queries: 1, embeddingInputs: 0 },
      },
      {
        query: 'b',
        items: [{ outcome: 'not_attempted', method: undefined, scores: undefined }],
        tokens: { queries: 1, embeddingInputs: 0 },
      },
    ]);
    for (const permuted of [
      ['a', 'b', 'a'],
      ['b', 'a', 'a'],
    ]) {
      const result = await run(permuted, settings);
      expect(result.outcomes).toEqual(base.outcomes);
      expect(result.warnings).toEqual(base.warnings);
    }
    const raced = await run(order, { ...settings, latency: { a: latency.b, b: latency.a } });
    expect(raced.outcomes).toEqual(base.outcomes);
    const duplicates = await run(['a', 'a'], { ...settings, limits: { embeddingInputs: 3 } });
    expect(duplicates.outcomes).toMatchObject([
      { items: [{ method: 'hybrid', scores: [1] }], tokens: { embeddingInputs: 2 } },
      {
        items: [{ method: 'lexical', scores: [0.5], warnings: ['embedding_unavailable'] }],
        tokens: { embeddingInputs: 0 },
      },
    ]);
  }
);

test('permutation invariance across 2048 generated settlements', async () => {
  const failures: Record<string, string[]> = {};
  for (const seed of seeds) {
    let state = seed;
    const random = (n: number) => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * n);
    };
    for (let i = 0; i < 256; i++) {
      const arm = i % 20;
      const unit = units[Math.floor(arm / 3)];
      const left = unit && [0, 1, ceilings[unit]][arm % 3];
      const category = unit
        ? unit + '=' + left
        : ['text1837', 'rate', 'commit', 'inputRemainder', 'submissionRemainder'][arm - 15];
      const count =
        arm === 15 || arm === 16 || arm === 17 || arm === 18 ? 2 : arm === 19 ? 3 : 2 + random(3);
      const order = Array.from('abcd'.slice(0, count));
      const selected = order[random(count)];
      const failed = order.filter(() => random(2));
      const timeout = { [selected]: [0, 2700, 3000][random(3)] };
      const scenario: Scenario = {
        concurrency: arm === 16 || arm === 17 ? 1 : 1 + random(2),
        limits: unit
          ? { [unit]: left }
          : arm === 15
            ? { textBytes: 1837 }
            : arm === 18
              ? { embeddingInputs: 3 }
              : {},
        callMs: arm === 16 ? 5500 : arm === 17 ? 6000 : 45000,
        failed,
        timeout,
        freeSlots:
          arm < 15
            ? Math.floor(i / 20) % 3 === 2
              ? undefined
              : Math.floor(i / 20) % 3
            : undefined,
      };
      const delays = order.map((_, j) => 105 + j * 210);
      const latency = Object.fromEntries(order.map((q, j) => [q, delays[j]]));
      const reversed = Object.fromEntries(order.map((q, j) => [q, delays[count - j - 1]]));
      if (arm === 16) {
        // Keep the second provider response time fixed across the rate window.
        scenario.timeout = {};
        latency.a = 107;
        reversed.a = 815;
        latency.b = reversed.b = 2100;
      }
      const base = await run(order, { ...scenario, latency });
      const permuted = await run([...order].reverse(), { ...scenario, latency });
      const raced = await run(order, { ...scenario, latency: reversed });
      const flipped = await run(order, {
        ...scenario,
        latency,
        failed: failed.includes(selected)
          ? failed.filter(q => q !== selected)
          : [...failed, selected],
      });
      const siblings = (r: typeof base) =>
        JSON.stringify(r.outcomes.filter(o => o.query !== selected));
      const snapshot = (r: typeof base) => JSON.stringify([r.outcomes, r.warnings]);
      const lost = [base, permuted, raced].some(
        r =>
          r.settled !== count ||
          ((!unit || left === ceilings[unit]) && r.outcomes.some(o => !o.items)) ||
          (unit === 'queries' &&
            left! <= 1 &&
            r.outcomes.some((o, rank) =>
              rank < left!
                ? !o.items || o.tokens?.queries !== 1
                : o.error !== 'limit_exceeded' || !!o.tokens
            ))
      );
      if (
        lost ||
        siblings(base) !== siblings(flipped) ||
        snapshot(base) !== snapshot(permuted) ||
        snapshot(base) !== snapshot(raced)
      ) {
        const cause =
          count === 3 && unit && (unit === 'embeddingInputs' || left === ceilings[unit])
            ? 'submissionRemainder'
            : category;
        (failures[cause] ??= []).push(seed + '/' + i);
      }
    }
  }
  if (Object.keys(failures).length) throw new Error(JSON.stringify(failures));
}, 120000);

test.each(seeds)('asynchronous cancellation replay seed %i (#60, #67)', async seed => {
  const scenario = {
    concurrency: 2,
    callMs: 3000,
    timeout: { a: 3000, b: 3000 },
    failed: seed % 2 ? ['a'] : ['b'],
  };
  const control = await run(pair, scenario);
  const delayed = { ...scenario, cleanupMs: seed === 60 ? 400 : 350 + (seed % 250) };
  for (const order of [pair, [...pair].reverse()]) {
    const result = await run(order, delayed);
    expect(result.drained).toEqual(pair);
    expect(result.outcomes).toEqual(control.outcomes);
    expect(result.warnings).toEqual(['embedding_unavailable']);
  }
});

test('a stalled final progress notification cannot revoke accepted items (#60)', async () => {
  const scenario = { concurrency: 2, callMs: 3000, failed: ['a'] };
  const control = await run(pair, scenario);
  const stalled = await run(pair, { ...scenario, progressMs: 4000 });
  expect(stalled.outcomes).toEqual(control.outcomes);
  expect(stalled.warnings).toEqual(['embedding_unavailable']);
});

test.each([
  { unit: 'queries', order: ['a', 'b', 'c'], capacity: 4 },
  { unit: 'embeddingInputs', order: ['a', 'b'], capacity: 3 },
] as const)(
  'odd $unit remainder follows the query across permutations',
  async ({ unit, order, capacity }) => {
    const scenario = { concurrency: 2, limits: { [unit]: capacity } };
    const forward = await run([...order], scenario);
    const reverse = await run([...order].reverse(), scenario);
    expect(forward.outcomes[0].items[0].outcome).toEqual('hybrid_match');
    expect(forward.outcomes[1].items[0].outcome).not.toEqual('hybrid_match');
    expect(reverse.outcomes).toEqual(forward.outcomes);
  }
);

test('one remaining rate point under a sub-second deadline follows its owner (#59)', async () => {
  const scenario = { concurrency: 2, callMs: 750, freeSlots: 1 };
  const forward = await run(pair, scenario);
  const reverse = await run([...pair].reverse(), scenario);
  expect(forward.outcomes[0].items).toMatchObject([{ title: 'a', outcome: 'hybrid_match' }]);
  expect(forward.outcomes[1].error).toBe('timeout');
  expect(reverse.outcomes).toEqual(forward.outcomes);
});

test('the last crawl cannot revoke either accepted response at the call boundary (#60)', async () => {
  const result = await run(pair, {
    concurrency: 2,
    callMs: 3000,
    timeout: { a: 3000, b: 3000 },
    failed: pair,
  });
  expect(result.warnings).toEqual(['embedding_unavailable']);
  for (const { items } of result.outcomes)
    expect(items).toMatchObject([
      { outcome: 'lexical_match', warnings: ['embedding_unavailable'], score: 0.5 },
      { outcome: 'timeout' },
    ]);
});
