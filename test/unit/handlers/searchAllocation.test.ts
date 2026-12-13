import { test, expect, jest } from '@jest/globals';
import { withCall } from '../../../src/core/security/budget';
import { handleWebSearch } from '../../../src/handlers/webSearch';
import { loadPage } from '../../../src/handlers/readFromPage';
import { createChildLogger } from '../../../src/utils/logger';
import { createSearchProviderFromEnvironment } from '../../../src/core/search/searchProviderFactory';
import type { Item, SearchPayload } from '../../../src/mcp/results/contract';
import type { SearchProvider, SearchProviderName } from '../../../src/core/search/searchProvider';

jest.mock('../../../src/core/search/searchProviderFactory');
jest.mock('../../../src/handlers/readFromPage');
jest.mock('../../../src/config/environment', () => {
  const env = {
    ...jest
      .requireActual<
        typeof import('../../../src/config/environment')
      >('../../../src/config/environment')
      .getEnvironment(),
    ALLOW_SEARCH_DISCLOSURE: true,
  };
  return { configurationGeneration: () => 0, getEnvironment: () => env };
});

const MockedCreateSearchProvider = createSearchProviderFromEnvironment as jest.MockedFunction<
  typeof createSearchProviderFromEnvironment
>;
const mockLoadPage = loadPage as jest.MockedFunction<typeof loadPage>;

function page(url: string, query: string, refs: Entry['refs']) {
  return {
    input: { url, maxResults: 30, forceRefresh: false, includeMetadata: false },
    hash: 'fixture',
    generation: 0,
    retrieval: {
      method: 'semantic',
      semanticCoverage: 'complete',
      lexicalCoverage: 'not_run',
    } as const,
    payload: {
      lastCrawled: '2026',
      url,
      sourceId: 's1',
      title: null,
      queries: [{ query, results: refs.map(c => ({ ...c, sourceId: 's1' })) }],
    },
  };
}
const log = createChildLogger('test');
const ref = (id: string, score = 0.99, text = 'hit', length = 64) => ({
  id: id.repeat(length),
  score,
  text,
});
const link = (letter: string, length: number, refs: ReturnType<typeof ref>[], score?: number) => ({
  refs,
  raw: {
    title: 'T',
    snippet: 'S',
    link: ('https://example.com/doc' + letter).padEnd(length, 'x'),
    displayLink: letter.repeat(65),
    formattedUrl: '',
    score,
  },
});
type Entry = ReturnType<typeof link>;
type Options = { sourceTokens?: number; evidenceTokens?: number; resultTokens?: number };
async function searchFixture(
  groups: Entry[][],
  limits: Options,
  options: {
    queryOrder?: number[];
    enrich?: boolean;
    display?: boolean;
    provider?: SearchProviderName;
  } = {}
) {
  const provider = options.provider ?? 'tavily';
  const qs = groups.map((_, i) => (groups.length === 1 ? 'test' : 'q' + (i + 1)));
  const search = jest.fn<SearchProvider['search']>().mockResolvedValue({
    queries: (options.queryOrder ?? [...groups.keys()]).map(i => ({
      query: qs[i],
      result: { provider, items: groups[i].map(x => x.raw) },
    })),
  });
  MockedCreateSearchProvider.mockReturnValue({ name: provider, displayName: provider, search });
  mockLoadPage.mockImplementation(async ({ url, query }) => {
    const entry = groups[qs.indexOf(String(query))].find(x => x.raw.link === url)!;
    return page(url, String(query), entry.refs);
  });
  const query = qs.length === 1 ? qs[0] : qs;
  return withCall(
    () =>
      handleWebSearch(
        {
          query,
          enableSimilaritySearch: options.enrich,
          ...(!options.display && { minimal: true }),
        },
        log
      ),
    undefined,
    limits
  );
}

// Independent streams make every seed/index pair directly reproducible.
function stream(seed: number, index: number) {
  let state = (seed ^ Math.imul(index + 1, 0x9e3779b9)) >>> 0;
  function random(n: number) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return Math.floor(((state >>> 0) / 2 ** 32) * n);
  }
  function permute<T>(values: T[]) {
    const out = values.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = random(i);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }
  return { random, permute };
}

function generate(seed: number, index: number) {
  const { random, permute } = stream(seed, index);
  const pick = <T>(...xs: T[]) => xs[random(xs.length)];
  const limits = {
    sourceTokens: pick(10, 100, 200, 307, 800),
    evidenceTokens: pick(39, 100, 212, 307, 800, 2400),
    resultTokens: pick(1000, 1861, 2000),
  };
  const enrich = random(5) !== 0;
  const groups: Entry[][] = [];
  for (let i = 0, count = 2 + random(3); i < count; i++) {
    const group: Entry[] = [];
    for (let j = 0, count = 1 + random(4); j < count; j++) {
      const letter = String.fromCharCode(97 + i * 4 + j);
      const empty = random(5) === 0;
      const refs = empty
        ? []
        : [
            ref(
              pick(letter, 'a', 'b'),
              pick(0.99, 0.99, 0.98),
              pick('hit', '🍏', 'x'.repeat(500)),
              pick(32, 64)
            ),
          ];
      if (!empty && random(4) === 0) refs.unshift(ref('0', 0.999, '🍏', pick(64, 4000)));
      const entry = link(
        letter,
        pick(24, 24, 37, limits.sourceTokens * 4, 1199),
        refs,
        pick(1, 0.5, 0.5, 0.9)
      );
      if (empty) entry.raw.title = entry.raw.snippet = '';
      else entry.raw.snippet = pick('S', 'π'.repeat(250), letter.repeat(20));
      if (i && j === 0 && random(3) === 0) entry.raw.link = groups[0][0].raw.link;
      group.push(entry);
    }
    groups.push(group);
  }
  // The fourth provider result is outside the enrichment window. Moving it
  // into the first three would change the candidate set before allocation.
  const shuffled = groups.map(g =>
    enrich ? [...permute(g.slice(0, 3)), ...g.slice(3)] : permute(g)
  );
  return { groups, shuffled, queryOrder: permute([...groups.keys()]), limits, enrich };
}

function difference(a: SearchPayload, b: SearchPayload) {
  const values = (payload: SearchPayload, field: (item: Item) => unknown) =>
    JSON.stringify(
      payload.queries.map(q =>
        q.result!.items.map(item => JSON.stringify([item.link, field(item)])).sort()
      )
    );
  for (const [name, field] of [
    ['links', () => null],
    ['evidence', (i: Item) => [i.title, i.snippet, i.inPageMatchingReferences]],
    ['display', (i: Item) => [i.displayLink, i.formattedUrl]],
  ] as const) {
    if (values(a, field) !== values(b, field)) return name;
  }
  return 'ordering';
}

test.each([24, 26, 27, 28, 29, 5408])(
  'allocation is byte-identical across provider permutations, seed %i',
  async seed => {
    const failures: Record<string, number[]> = {};
    for (let index = 0; index < 512; index++) {
      jest.clearAllMocks();
      const { groups, shuffled, queryOrder, limits, enrich } = generate(seed, index);
      const opts = { display: true, enrich };
      const baseline = await searchFixture(groups, limits, opts);
      const actual = await searchFixture(shuffled, limits, { ...opts, queryOrder });
      if (baseline.isError || actual.isError)
        throw new Error(`unexpected error at ${seed}/${index}`);
      if (JSON.stringify(baseline) !== JSON.stringify(actual)) {
        const category = difference(
          baseline.structuredContent.payload as SearchPayload,
          actual.structuredContent.payload as SearchPayload
        );
        (failures[category] ??= []).push(index);
      }
    }
    if (Object.keys(failures).length) throw new Error(JSON.stringify({ seed, failures }));
  },
  120000
);

// Permutations alone cannot detect a consistently wrong winner. Construct
// exact token boundaries with independent expected IDs for both orders.
function* boundaries(score: number) {
  const budget = 314;
  for (let cost = 1; cost <= budget + 1; cost++) {
    for (const sole of [false, true]) {
      const prior = link('p', 24, [], 1);
      // Sweep provider text from one token through over-budget. For a
      // separate query shift the cost into the URL so the text stays
      // within the common preference. Keep its opening affordable even
      // when the entire provider result would exceed the budget.
      const padding = sole ? Math.min(cost, budget - 6) * 4 - 2 : 0;
      prior.raw.link += 'x'.repeat(padding);
      prior.raw.snippet = 's'.repeat(cost * 4 - padding - 1);
      const left = budget - 6 - cost;
      // The URL and both fields leave three bytes. Even the shortest
      // URL needs seven tokens to return any evidence.
      const size = Math.max(24, 4 * left - 5);
      const good = link('z', size, [ref('a', 0.98)], score);
      const other = link('b', size, [ref('0', 0.98, '🍏')], score);
      if (!sole) other.refs.push(ref('b', 0.98));
      yield {
        kind: sole ? 'sole' : 'sibling',
        groups: sole ? [[good, other], [prior]] : [[good, prior, other]],
        limits: { sourceTokens: budget, evidenceTokens: budget },
        expected: left >= 7 ? 'a' : '',
      };
    }
  }
  for (let extra = 0; extra < 32; extra++) {
    for (let count = 2; count <= 4; count++) {
      const match = (id: string, length: number, value: number) =>
        link(id, length + 4 * extra, [ref(id, value, 'x')]);
      const x = match('x', 24, 0.98);
      x.raw.link = x.raw.link.slice(0, -1);
      const alias = () => ({ ...x, refs: [ref('u', 0.7, 'x')] });
      // a + x costs 8 + 6, c + d costs 7 + 7. The earlier query wins
      // the score tie. Each additional query can afford its own winner.
      const more = 'yz'.slice(0, count - 2);
      const groups = [
        [match('a', 29, score), match('c', 24, 0.96), alias()],
        [x, match('d', 27, score)],
      ];
      const limits = { sourceTokens: 10 + extra, evidenceTokens: count * (7 + extra) };
      yield {
        kind: 'alias',
        groups: [...groups, ...[...more].map(id => [match(id, 24, 1), alias()])],
        limits,
        expected: 'ax' + more,
      };
      // If the extra queries instead tie with d, caller order gives d
      // priority. The final query can pay the one-token difference by
      // using its alias. This exercises a contested source that must win.
      if (more) {
        yield {
          kind: 'contested',
          groups: [...groups, ...[...more].map(id => [match(id, 24, score), alias()])],
          limits,
          expected: count === 3 ? 'adu' : 'adyu',
        };
      }
    }
  }
}

test.each([0.99, 0.995, 0.999])(
  'budget boundaries preserve ranked winners and wire across permutations at %f',
  async score => {
    const failures: Record<string, number[]> = {};
    let index = 0;
    for (const { kind, groups, limits, expected } of boundaries(score)) {
      jest.clearAllMocks();
      const { permute } = stream(score * 1000, index);
      const baseline = await searchFixture(groups, limits);
      const actual = await searchFixture(groups.map(permute), limits, {
        queryOrder: permute([...groups.keys()]),
      });
      if (baseline.isError || actual.isError)
        throw new Error(`unexpected error at ${score}/${index}`);
      const ids = (result: typeof actual) =>
        (result.structuredContent.payload as SearchPayload).queries
          .flatMap(q =>
            q.result!.items.flatMap(
              i => i.inPageMatchingReferences?.relevantChunks.map(c => c.id[0]) ?? []
            )
          )
          .join('');
      if (JSON.stringify(baseline) !== JSON.stringify(actual))
        (failures.permutation ??= []).push(index);
      if (ids(baseline) !== expected || ids(actual) !== expected)
        (failures[kind] ??= []).push(index);
      index++;
    }
    if (Object.keys(failures).length) throw new Error(JSON.stringify({ score, failures }));
  },
  120000
);

async function run(
  groups: Entry[][],
  limits: Options,
  options: { display?: boolean; provider?: SearchProviderName } = {}
) {
  const result = await searchFixture(groups, limits, options);
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  expect(result.structuredContent.delivery).toMatchObject({
    outcome: 'truncated',
    budgetTruncated: true,
    reason: 'continuation_unavailable',
  });
  const wire = JSON.stringify(result);
  const bytes = Buffer.byteLength(wire);
  expect(bytes).toBeLessThanOrEqual(8000);
  const queries = (result.structuredContent.payload as SearchPayload).queries;
  const items = queries.flatMap(q => q.result?.items ?? []);
  const chunks = (item: Item) => item.inPageMatchingReferences?.relevantChunks ?? [];
  const matches = items.flatMap(chunks);
  const ids = matches.map(c => c.id[0]).join('');
  const labels = items.flatMap(item => item.displayLink?.[0] ?? []).join('');
  if (options.display) {
    for (const item of items) {
      if (item.displayLink) expect(item.formattedUrl).toBe(item.link);
      else expect(item).not.toHaveProperty('formattedUrl');
    }
  }
  const sizes = matches.map(c => Buffer.byteLength(c.text));
  return { wire, bytes, ids, labels, sizes };
}
async function reversed(groups: Entry[][], limits: Options, options?: Parameters<typeof run>[2]) {
  const result = await run(groups, limits, options);
  const other = await run(
    groups.map(g => g.slice().reverse()),
    limits,
    options
  );
  expect(result.wire === other.wire).toBe(true);
  return result;
}

test('#24 an impossible reference must not decide a provider tie', async () => {
  const a = link('a', 1223, [ref('a')], 1);
  const b = link('b', 1223, [ref('b')], 1);
  const limits = { sourceTokens: 307, evidenceTokens: 307 };
  const control = await reversed([[a, b]], limits);
  expect([control.ids, control.bytes]).toEqual(['a', 4642]);
  b.refs.unshift(ref('0', 0.99, '🍏'));
  const got = await reversed([[a, b]], limits);
  expect([got.ids, got.bytes]).toEqual(['a', 4642]);
});

test('#26 adding one byte to an unreturned URL must not improve selection', async () => {
  const a = link('a', 1199, [ref('a'), ref('c', 0.97)], 1);
  const b = link('b', 1199, [ref('b', 0.98)], 1);
  const z = link('z', 1228, [ref('z', 0.95)]);
  const limits = { sourceTokens: 307 };
  const got = await reversed([[a, b], [z]], limits);
  z.raw.link += 'x';
  const control = await reversed([[a, b], [z]], limits);
  expect([control.ids, control.bytes]).toEqual(['ab', 7898]);
  expect([got.ids, got.bytes]).toEqual(['ab', 7898]);
});

test('#27 rank labels by the highest scoring surviving reference', async () => {
  const a = link('a', 25, [ref('a', 0.999, '🍏'), ref('b', 0.98)]);
  const x = link('x', 30, [ref('c', 0.985)]);
  const z = link('z', 128, [ref('d', 0.95)]);
  for (const item of [a, x]) {
    item.raw.formattedUrl = item.raw.link;
    item.raw.displayLink = item.raw.displayLink.slice(item.raw.link.length);
  }
  const limits = { evidenceTokens: 39 };
  const got = await reversed([[a, x], [z]], limits, { display: true });
  a.refs.reverse();
  const reordered = await reversed([[a, x], [z]], limits, { display: true });
  x.raw.displayLink = 'x'.repeat(1000);
  const control = await reversed([[a, x], [z]], limits, { display: true });
  expect([control.labels, control.bytes]).toEqual(['a', 3628]);
  expect([got.labels, got.bytes, got.ids]).toEqual(['a', 3628, 'abc']);
  expect([reordered.labels, reordered.bytes]).toEqual(['a', 3628]);
  expect(reordered.wire).toBe(got.wire);
});

test('#28 one unrepresented query must not consume the shared preference', async () => {
  const a = link('a', 24, [ref('a', 0.99, 'a'.repeat(500))]);
  const b = link('b', 24, [ref('b', 0.98, 'b'.repeat(500))]);
  const z = link('z', 800, [ref('z', 0.97)]);
  const limits = { sourceTokens: 200, evidenceTokens: 212 };
  const got = await run([[a], [b], [z]], limits);
  z.raw.link += 'x';
  const control = await run([[a], [b], [z]], limits);
  expect([control.sizes, control.bytes]).toEqual([[400, 400], 4858]);
  expect([got.sizes, got.bytes]).toEqual([[400, 400], 4858]);
});

test('#29 an unused alias must not break ID order for the other query', async () => {
  const a = link('A', 24, [ref('a', 0.99, 'x')]);
  const b = link('B', 24, [ref('b', 0.99, 'x')]);
  b.raw.link = 'https://example.com/doB';
  const duplicate = link('A', 24, [ref('c', 0.7, 'x')]);
  const d = link('D', 37, [ref('0', 0.97, '🍏'), ref('d', 0.96, 'x')]);
  const limits = { sourceTokens: 10, evidenceTokens: 17 };
  const control = await reversed([[a, b], [d]], limits, { provider: 'google' });
  expect([control.ids, control.bytes]).toEqual(['ad', 3170]);
  const got = await reversed(
    [
      [a, b],
      [d, duplicate],
    ],
    limits,
    { provider: 'google' }
  );
  expect([got.ids, got.bytes]).toEqual(['ad', 3170]);
});

test('#29 the earlier query wins equal scores even when the later ID is shorter', async () => {
  const a = link('A', 24, [ref('a', 0.99, 'x')]);
  const b = link('B', 24, [ref('b', 0.98, 'x')]);
  b.raw.link = 'https://example.com/doB';
  const c = link('A', 24, [ref('c', 0.99, 'x', 32)]);
  const d = link('D', 25, [ref('d', 0.98, 'x')]);
  const limits = { sourceTokens: 10, evidenceTokens: 14 };
  const control = await reversed([[a, b], [d]], limits, { provider: 'google' });
  expect([control.ids, control.bytes]).toEqual(['ad', 3146]);
  const got = await reversed(
    [
      [a, b],
      [c, d],
    ],
    limits,
    { provider: 'google' }
  );
  expect([got.ids, got.bytes]).toEqual(['ad', 3146]);
});

test('#24 an earlier provider leaves only three bytes for a tied link’s reference', async () => {
  const a = link('a', 1223, [ref('a')], 0.995);
  const b = link('b', 1223, [ref('b')], 0.995);
  const c = link('c', 24, [], 1);
  const limits = { sourceTokens: 308, evidenceTokens: 314 };
  const control = await reversed([[a, b, c]], limits);
  expect([control.ids, control.bytes]).toEqual(['a', 5200]);
  b.refs.unshift(ref('0', 0.99, '🍏'));
  const got = await reversed([[a, b, c]], limits);
  expect([got.ids, got.bytes]).toEqual(['a', 5200]);
});

test('#29 an unused alias cannot displace the winner by hiding another query’s fallback', async () => {
  const a = link('A', 29, [ref('a', 0.99, 'x')]);
  const c = link('C', 24, [ref('c', 0.96, 'x')]);
  const x = link('X', 24, [ref('x', 0.98, 'x')]);
  const d = link('D', 27, [ref('d', 0.985, 'x')]);
  const u = link('X', 24, [ref('u', 0.7, 'x')]);
  x.raw.link = u.raw.link = 'https://example.com/doX';
  const limits = { sourceTokens: 10, evidenceTokens: 14 };
  const control = await reversed(
    [
      [a, c],
      [x, d],
    ],
    limits
  );
  expect([control.ids, control.bytes]).toEqual(['ax', 3148]);
  const got = await reversed(
    [
      [a, c, u],
      [x, d],
    ],
    limits
  );
  expect([got.ids, got.bytes]).toEqual(['ax', 3148]);
});

test('#24 a provider tie pays for the other query’s preference even at a lower score', async () => {
  const a = link('a', 1223, [ref('a')], 0.995);
  const b = link('b', 1223, [ref('0', 0.99, '🍏'), ref('b')], 0.995);
  const c = link('c', 24, [], 0.5);
  const groups = [[a, b], [c]];
  const tight = await reversed(groups, { sourceTokens: 308, evidenceTokens: 314 });
  const loose = await reversed(groups, { sourceTokens: 308, evidenceTokens: 315 });
  expect([tight.ids, loose.ids]).toEqual(['a', '0b']);
});
