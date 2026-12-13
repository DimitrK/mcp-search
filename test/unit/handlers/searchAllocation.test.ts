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

function page(data: {
  queries: {
    query?: string;
    results: { id: string; text: string; score?: number; sectionPath?: string[] }[];
  }[];
  lastCrawled: string;
  url?: string;
  title?: string;
  metadata?: unknown;
  note?: string;
}) {
  const url = data.url ?? 'https://example.com';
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
      ...data,
      url,
      sourceId: 's1',
      title: data.title ?? null,
      queries: data.queries.map(q => ({
        query: q.query ?? '',
        results: q.results.map(c => ({ ...c, sourceId: 's1' })),
      })),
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
    return page({ queries: [{ results: entry.refs }], lastCrawled: '2026' });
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
function generate(seed: number, index: number) {
  let state = (seed ^ Math.imul(index + 1, 0x9e3779b9)) >>> 0;
  function random(n: number) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return Math.floor(((state >>> 0) / 2 ** 32) * n);
  }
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
  function permute<T>(values: T[]) {
    const out = values.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = random(i);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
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
