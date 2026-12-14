import { test, expect, jest } from '@jest/globals';
import type { PageState } from '../../../src/core/security/continuations';
import * as watchdog from '../../../src/core/security/inbound/watchdog';
import * as inbound from '../../../src/core/security/inbound/coverage';
import * as detector from '../../../src/core/security/inbound/scanner';
import { ControlError, HttpStatusError } from '../../../src/core/errors';
import { withCall } from '../../../src/core/security/budget';
import * as budget from '../../../src/core/security/budget';
import { evidence } from '../../../src/mcp/results/publish';
import * as order from '../../../src/mcp/results/searchOrder';
import { handleWebSearch } from '../../../src/handlers/webSearch';
import { loadPage } from '../../../src/handlers/readFromPage';
import { createChildLogger } from '../../../src/utils/logger';
import { createSearchProviderFromEnvironment } from '../../../src/core/search/searchProviderFactory';
import type { Item, SearchPayload, Source } from '../../../src/mcp/results/contract';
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

const mockCreateSearchProvider = createSearchProviderFromEnvironment as jest.MockedFunction<
  typeof createSearchProviderFromEnvironment
>;
const mockLoadPage = loadPage as jest.MockedFunction<typeof loadPage>;

function page(url: string, query: string, refs: Entry['refs']): PageState {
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
const link = (
  letter: string,
  length: number,
  refs: (ReturnType<typeof ref> & { sectionPath?: string[] })[],
  score?: number
) => ({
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
type Reply = Awaited<ReturnType<typeof handleWebSearch>>;
type Options = {
  sourceTokens?: number;
  evidenceTokens?: number;
  resultTokens?: number;
  envelopeBytes?: number;
};
async function searchFixture(
  groups: Entry[][],
  limits: Options,
  options: {
    queryOrder?: number[];
    reverseCaller?: boolean;
    enrich?: boolean;
    display?: boolean;
    provider?: SearchProviderName;
    failures?: Map<string, Error>;
  } = {}
): Promise<Reply> {
  const provider = options.provider ?? 'tavily';
  const qs = groups.map((_, i) => (groups.length === 1 ? 'test' : 'q' + (i + 1)));
  const search = jest.fn<SearchProvider['search']>().mockResolvedValue({
    queries: (options.queryOrder ?? [...groups.keys()]).map(i => ({
      query: qs[i],
      result: { provider, items: groups[i].map(x => x.raw) },
    })),
  });
  mockCreateSearchProvider.mockReturnValue({ name: provider, displayName: provider, search });
  const pending = groups.map(group => [...group]);
  mockLoadPage.mockImplementation(async ({ url, query }) => {
    const failure = options.failures?.get(url);
    if (failure) throw failure;
    const queue = pending[qs.indexOf(String(query))];
    const index = queue.findIndex(x => x.raw.link === url);
    if (index < 0) throw new Error('Unexpected fixture request');
    const [entry] = queue.splice(index, 1);
    return page(url, String(query), entry.refs);
  });
  const query = qs.length === 1 ? qs[0] : options.reverseCaller ? [...qs].reverse() : qs;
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

type AllocationFixture = {
  groups: Entry[][];
  shuffled: Entry[][];
  queryOrder: number[];
  limits: Options;
  enrich: boolean;
};

function generate(seed: number, index: number): AllocationFixture {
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

function difference(a: SearchPayload, b: SearchPayload): string {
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

type Diagnostic = {
  scannerMicros: number | null;
  coverage: [string, Source['coverage']][] | null;
  envelopeTokens: number;
  referenceLengths?: number[];
};

function diagnostic(reply: Reply, inspection?: inbound.Inspection): Diagnostic {
  const { delivery, payload } = reply.structuredContent;
  return {
    scannerMicros: inspection?.scannerMicros ?? null,
    coverage: inspection ? Array.from(inspection.reports, ([id, r]) => [id, r.coverage]) : null,
    envelopeTokens: delivery.envelopeTokens,
    referenceLengths: (payload as SearchPayload | null)?.queries.flatMap(
      q =>
        q.result?.items.flatMap(
          i => i.inPageMatchingReferences?.relevantChunks.map(c => c.text.length) ?? []
        ) ?? []
    ),
  };
}

// Allow scheduling pauses only for full inspection batches in the permutation
// fixtures. Keep shorter remaining budgets and every other VM script intact.
async function withInspectionTrace(
  check: (scans: () => inbound.Inspection[]) => Promise<void>
): Promise<void> {
  const run = watchdog.runInspection;
  const trace = jest.spyOn(inbound, 'inspectSearch');
  const batch = jest.spyOn(watchdog, 'runInspection');
  try {
    batch.mockImplementation((work, timeout) => run(work, timeout === 100 ? 1000 : timeout));
    await check(() => trace.mock.results.map(r => r.value as inbound.Inspection));
  } finally {
    batch.mockRestore();
    trace.mockRestore();
  }
}

function allocationSearch(
  { groups, shuffled, queryOrder, limits, enrich }: AllocationFixture,
  { isPermuted = false }: { isPermuted?: boolean } = {}
): Promise<Reply> {
  const options = { display: true, enrich };
  return isPermuted
    ? searchFixture(shuffled, limits, { ...options, queryOrder })
    : searchFixture(groups, limits, options);
}

async function compareOrders(
  fixture: AllocationFixture
): Promise<{ baseline: Reply; actual: Reply }> {
  const baseline = await allocationSearch(fixture);
  const actual = await allocationSearch(fixture, { isPermuted: true });
  return { baseline, actual };
}

function isIncomplete(scan: inbound.Inspection | undefined): boolean {
  return (
    !scan ||
    Array.from(scan.reports.values()).some(
      ({ coverage }) => coverage.text !== 'complete' || coverage.metadata !== 'complete'
    )
  );
}

test('seed 5408/23 prices the same incomplete inspection in both provider orders', () =>
  withInspectionTrace(async scans => {
    const fixture = generate(5408, 23);
    const clean = await allocationSearch(fixture);
    const scan = detector.scan;
    // Fail one field by value so the same source is affected in either order.
    const spy = jest.spyOn(detector, 'scan').mockImplementation(text => {
      if (text === fixture.groups[0][0].raw.link) throw Error('interrupted');
      return scan(text);
    });
    try {
      const { baseline, actual } = await compareOrders(fixture);
      const [control, left, right] = scans();
      try {
        expect(isIncomplete(control)).toBe(false);
        expect(JSON.stringify(actual)).toBe(JSON.stringify(baseline));
        expect(baseline.structuredContent.security.sources).toContainEqual(
          expect.objectContaining({
            sourceId: 's1',
            coverage: expect.objectContaining({ metadata: 'partial' }),
          })
        );
        expect(baseline.structuredContent.delivery.envelopeTokens).toBeGreaterThan(
          clean.structuredContent.delivery.envelopeTokens
        );
        expect(
          difference(
            clean.structuredContent.payload as SearchPayload,
            baseline.structuredContent.payload as SearchPayload
          )
        ).toBe('evidence');
      } catch (cause) {
        throw new Error(
          JSON.stringify({
            clean: diagnostic(clean, control),
            baseline: diagnostic(baseline, left),
            actual: diagnostic(actual, right),
          }),
          { cause }
        );
      }
    } finally {
      spy.mockRestore();
    }
  }));

test.each([24, 26, 27, 28, 29, 5408])(
  'allocation is byte-identical across provider permutations, seed %i',
  seed =>
    withInspectionTrace(async scans => {
      const failures: Record<string, unknown[]> = {};
      for (let index = 0; index < 512; index++) {
        jest.clearAllMocks();
        const { baseline, actual } = await compareOrders(generate(seed, index));
        const [left, right] = scans();
        const isInterrupted = isIncomplete(left) || isIncomplete(right);
        if (
          baseline.isError ||
          actual.isError ||
          JSON.stringify(baseline) !== JSON.stringify(actual) ||
          isInterrupted
        ) {
          const category =
            baseline.isError || actual.isError
              ? 'unexpected error'
              : isInterrupted
                ? 'inspection'
                : difference(
                    baseline.structuredContent.payload as SearchPayload,
                    actual.structuredContent.payload as SearchPayload
                  );
          (failures[category] ??= []).push({
            index,
            baseline: diagnostic(baseline, left),
            actual: diagnostic(actual, right),
          });
        }
      }
      if (Object.keys(failures).length) throw new Error(JSON.stringify({ seed, failures }));
    }),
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
  // An empty semantic-only fixture cannot add an absence claim to either copy.
  expect([control.ids, control.bytes]).toEqual(['a', 5054]);
  b.refs.unshift(ref('0', 0.99, '🍏'));
  const got = await reversed([[a, b, c]], limits);
  expect([got.ids, got.bytes]).toEqual(['a', 5054]);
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

function items(reply: Reply, query = 0): Item[] {
  return (reply.structuredContent.payload as SearchPayload).queries[query].result!.items;
}
function winners(reply: Reply): string {
  return (reply.structuredContent.payload as SearchPayload).queries
    .map(q =>
      q
        .result!.items.flatMap(
          i => i.inPageMatchingReferences?.relevantChunks.map(c => c.id[0]) ?? []
        )
        .join('')
    )
    .join('/');
}
async function orders(
  groups: Entry[][],
  limits: Options,
  options: Parameters<typeof searchFixture>[2] = {}
): Promise<[Reply, Reply]> {
  const forward = await searchFixture(groups, limits, options);
  const backward = await searchFixture(
    groups.map(g => [...g].reverse()),
    limits,
    {
      ...options,
      queryOrder: [...groups.keys()].reverse(),
    }
  );
  for (const result of [forward, backward]) {
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    expect(result.structuredContent.delivery.cursor).toBeUndefined();
  }
  return [forward, backward];
}

function intervening(score: number, title: string, extra: number) {
  const a = link('a', 1223 + 4 * extra, [ref('a')], 0.995);
  const b = link('b', 1223 + 4 * extra, [ref('0', 0.99, '🍏'), ref('b')], 0.995);
  const c = link('c', 24, [], score);
  c.raw.title = title;
  return [a, b, c];
}
function multibyte(title: string, opening: string, extra: number) {
  // Align A's title and X's first scalar exactly with their token boundaries.
  const a = link('a', 32 + 4 * extra - Buffer.byteLength(title), [], 0.99);
  a.raw.title = title;
  const x = link('X', 24, [ref('x', 0.98, opening)]);
  const d = link('D', 27 + 4 * extra, [ref('d', 0.985, 'x')]);
  const u = link('X', 24, [ref('u', 0.7, 'x')]);
  x.raw.link = u.raw.link = 'https://example.com/doX'
    .slice(0, 24 - Buffer.byteLength(opening))
    .padEnd(24 + 4 * extra - Buffer.byteLength(opening), 'x');
  return [
    [a, u],
    [x, d],
  ];
}
function defaults(title: string) {
  const a = link('A', 24, []);
  const b = link('A', 24, [], 0.5);
  a.raw.title = b.raw.title = title;
  a.raw.snippet = b.raw.snippet = 'S'.repeat(3000);
  return [[a, b], [link('C', 24, [], 0.7)]];
}

test('#24 an intervening provider spends seven tokens before the reference tie', async () => {
  const [a, b, c] = intervening(0.994, 'T', 0);
  const limits = { sourceTokens: 308, evidenceTokens: 314 };
  const control = await orders([[a, { ...b, refs: b.refs.slice(1) }, c]], limits);
  const augmented = await orders([[a, b, c]], limits);
  for (const reply of [...control, ...augmented]) {
    expect(items(reply).find(i => i.score === 0.994)).toMatchObject({ title: 'T', snippet: 'S' });
    expect(reply.structuredContent.delivery.conditions ?? []).not.toContain('no_relevant_content');
    expect(Buffer.byteLength(JSON.stringify(reply))).toBe(5062);
  }
  expect([...control, ...augmented].map(winners)).toEqual(['a', 'a', 'a', 'a']);
});

test('#32 a three-byte title leaves six tokens for X with or without U', async () => {
  const [[a, u], second] = multibyte('界', 'x', 0);
  const limits = { sourceTokens: 10, evidenceTokens: 14 };
  const control = await orders([[a], second], limits);
  const augmented = await orders([[a, u], second], limits);
  const replies = [...control, ...augmented];
  expect(replies.map(r => [winners(r), items(r)[0].title, items(r)[0].snippet])).toEqual(
    Array(4).fill(['/x', '界', ''])
  );
  for (const reply of replies) expect(items(reply).map(i => i.link)).toEqual([a.raw.link]);
});

test('#30 absent and explicit default scores have one wire cost', async () => {
  const pair = await orders(defaults('T'), { resultTokens: 1000 }, { enrich: false });
  expect(pair.map(r => Buffer.byteLength(JSON.stringify(r)))).toEqual([4000, 4000]);
  expect(pair.map(r => items(r)[0].snippet.length)).toEqual([1038, 1038]);
  expect(pair[0]).toEqual(pair[1]);
});

test('#31 inspection and HTTP failures have one wire order', async () => {
  const m = link('M', 24, []),
    n = link('N', 24, []);
  const failures = new Map<string, Error>([
    [m.raw.link, new ControlError('inspection_failed')],
    [n.raw.link, new HttpStatusError(503)],
  ]);
  const pair = await orders([[m, n]], {}, { failures });
  expect(pair.map(r => r.structuredContent.delivery.conditions)).toEqual(
    Array(2).fill(['source_unavailable', 'withheld'])
  );
  expect(JSON.stringify(pair[0])).toBe(JSON.stringify(pair[1]));
});

test('#30 equal reference IDs break ties by content even on one link', async () => {
  const a = link('a', 24, [ref('a', 0.99, 'z'), ref('a', 0.99, 'a')]);
  for (const refs of [a.refs, [...a.refs].reverse()]) {
    const result = await searchFixture([[{ ...a, refs }]], {});
    expect(items(result)[0].inPageMatchingReferences?.relevantChunks.map(c => c.text)).toEqual([
      'a',
      'z',
    ]);
  }
});

function* admissionSteps() {
  for (let extra = 0; extra < 8; extra++) {
    for (const step of [-1, 0, 1]) {
      for (const title of ['T', 'π', '界']) {
        for (const score of [0.991, 0.992, 0.993, 0.994]) {
          // Both provider fields plus seven intervening tokens leave exactly
          // three bytes at -1, seven at 0. The apple must open before b.
          yield {
            kind: 'intervening',
            groups: [intervening(score, title, extra)],
            limits: { sourceTokens: 308 + extra, evidenceTokens: 315 + extra + step },
            expected: step < 0 ? 'a' : '0b',
            enrich: true,
          };
        }
        for (const opening of ['x', 'π', '界', '🍏']) {
          yield {
            kind: 'opening',
            groups: multibyte(title, opening, extra),
            limits: { sourceTokens: 10 + extra, evidenceTokens: 14 + 2 * extra + step },
            expected: step < 0 ? '/' : step === 0 ? '/x' : '/d',
            enrich: true,
          };
        }
        yield {
          kind: 'default',
          groups: defaults(title),
          limits: { resultTokens: 1000 + 3 * extra + step },
          expected: '/',
          enrich: false,
        };
      }
    }
  }
}
test('one-token admission steps preserve winners and wire in both orders', async () => {
  const failures: Record<string, number[]> = {};
  let index = 0;
  for (const { kind, groups, limits, expected, enrich } of admissionSteps()) {
    jest.clearAllMocks();
    const [a, b] = await orders(groups, limits, { enrich });
    // Both orders could deterministically prefer the more expensive explicit
    // score. Each extra token buys two ASCII bytes across the two copies.
    const snippet =
      1038 +
      2 * ((limits.resultTokens ?? 1000) - 1000) -
      (Buffer.byteLength(groups[0][0].raw.title) - 1);
    if (
      winners(a) !== expected ||
      winners(b) !== expected ||
      (kind === 'default' && items(a)[0].snippet.length !== snippet) ||
      JSON.stringify(a) !== JSON.stringify(b)
    )
      (failures[kind] ??= []).push(index);
    index++;
  }
  expect(index).toBe(648);
  if (Object.keys(failures).length)
    throw new Error(
      JSON.stringify(
        Object.fromEntries(
          Object.entries(failures).map(([k, v]) => [k, [v.length, v.slice(0, 10)]])
        )
      )
    );
}, 120000);

describe('I1b closure', () => {
  test('#33 an impossible second query cannot reserve the first query’s reference budget', async () => {
    const limits = { sourceTokens: 10, evidenceTokens: 14, resultTokens: 1000 };
    const a = link('a', 24, [ref('a')]);
    const ids: string[] = [];
    for (const n of [879, 880]) {
      const pair = await orders([[a], [link('z', n, [ref('z', 0.97)])]], limits);
      for (const r of pair) {
        expect(items(r, 1)).toEqual([]);
        ids.push(winners(r));
      }
    }
    expect(ids).toEqual(['a/', 'a/', 'a/', 'a/']);
  });

  test('#34 an unreturned URL cannot consume an intervening provider’s text budget', async () => {
    const limits = { sourceTokens: 307, evidenceTokens: 307 };
    const b = link('b', 1195, [ref('b', 0.99)], 0.995);
    const c = link('c', 24, [], 0.994);
    for (const n of [1195, 1223]) {
      const a = link('a', n, [ref('a', 0.98)], 0.995);
      const pair = await orders([[a, b, c]], limits);
      for (const r of pair) {
        expect(winners(r)).toBe('b');
        expect(items(r).map(i => i.link)).not.toContain(a.raw.link);
        expect(items(r).find(i => i.link === c.raw.link)).toMatchObject({
          title: 'T',
          snippet: 'S',
        });
      }
    }
  });

  test('#35 a four-byte reference opening survives when only that scalar fits', async () => {
    const seen: string[] = [];
    for (const text of ['🍏ab', '🍏abc', '🍏abcd']) {
      const result = await searchFixture([[link('a', 24, [ref('a', 0.99, text)])]], {
        sourceTokens: 7,
        evidenceTokens: 7,
      });
      seen.push(items(result)[0].inPageMatchingReferences?.relevantChunks[0].text ?? '');
    }
    expect(seen).toEqual(['🍏', '🍏', '🍏']);
  });

  test('#36 the preference stops before a scalar that crosses 400 bytes', async () => {
    const a = link('a', 24, [], 0.99);
    const b = link('b', 24, [], 0.98);
    a.raw.title = b.raw.title = '';
    a.raw.snippet = 's'.repeat(500);
    b.raw.snippet = 'q'.repeat(399) + '🍏';
    for (const r of await orders([[a], [b]], { evidenceTokens: 213 }, { enrich: false })) {
      expect([0, 1].map(q => Buffer.byteLength(items(r, q)[0].snippet))).toEqual([404, 399]);
    }
  });

  test('#37 batching preserves the score tie-break at equal consumed bytes', async () => {
    const a = link('a', 26, [], 0.99);
    const b = link('b', 26, [], 0.98);
    b.raw.title = 'xxxxxx';
    b.raw.snippet = '';
    const limits = { sourceTokens: 10, evidenceTokens: 15 };
    for (const split of [true, false]) {
      a.raw.title = split ? 'xx' : 'xx🍏';
      a.raw.snippet = split ? '🍏' : '';
      for (const r of await orders([[a], [b]], limits, { enrich: false })) {
        const texts = [0, 1].map(q => items(r, q)[0]).map(i => i.title + i.snippet);
        expect(texts).toEqual(['xx🍏', 'xx']);
      }
    }
  });

  test('#38 a suppressed display label cannot change evidence or conditions', async () => {
    const results: string[] = [];
    for (const displayLink of ['a', 'z']) {
      const first = link('a', 24, [], 0.99);
      first.raw.snippet = 'S'.repeat(3000);
      first.raw.displayLink = displayLink;
      const duplicate = { ...first, raw: { ...first.raw, displayLink: 'm' } };
      const r = await searchFixture([[first, link('b', 24, []), link('c', 24, []), duplicate]], {
        resultTokens: 1000,
      });
      expect(items(r)[0].displayLink).toBeUndefined();
      results.push(
        JSON.stringify([items(r)[0].snippet.length, r.structuredContent.delivery.conditions])
      );
    }
    expect(results[0]).toBe(results[1]);
  });

  test('#39 equal reference IDs and text keep a stable heading under reversal', async () => {
    const paths: (string[] | undefined)[] = [];
    for (const headings of [
      ['zz', 'aa'],
      ['aa', 'zz'],
    ]) {
      const refs = headings.map(h => ({ ...ref('a', 0.99, 'hit'), sectionPath: [h] }));
      const r = await searchFixture([[link('a', 26, refs)]], { evidenceTokens: 9 });
      const chunks = items(r)[0].inPageMatchingReferences!.relevantChunks;
      paths.push(chunks.find(c => c.sectionPath)?.sectionPath);
    }
    expect(paths).toEqual([['aa'], ['aa']]);
  });
});

const scalars = ['x', 'π', '界', '🍏'];

describe('I1b generated', () => {
  test.each(Array.from({ length: 9 }, (_, i) => 875 + i))(
    '#33 impossible URL of %i bytes',
    async n => {
      const pair = await orders([[link('a', 24, [ref('a')])], [link('z', n, [ref('z', 0.97)])]], {
        sourceTokens: 10,
        evidenceTokens: 14,
        resultTokens: 1000,
      });
      expect(pair.map(winners)).toEqual(['a/', 'a/']);
      for (const r of pair) expect(items(r, 1)).toEqual([]);
    }
  );

  test.each(Array.from({ length: 8 }, (_, i) => 1195 + i * 4))(
    '#34 provider text remains on its own URL with %i competing bytes',
    async n => {
      const a = link('a', n, [ref('a', 0.98)], 0.995);
      const b = link('b', 1195, [ref('b')], 0.995);
      const c = link('c', 24, [], 0.994);
      const pair = await orders([[a, b, c]], { sourceTokens: 307, evidenceTokens: 307 });
      for (const r of pair) {
        expect(winners(r)).toBe('b');
        expect(items(r).find(i => i.link === c.raw.link)).toMatchObject({
          title: 'T',
          snippet: 'S',
        });
      }
    }
  );

  // Four-byte units put the URL, title, snippet, reference and path at
  // consecutive known token boundaries. Sweep a token past the final field.
  test.each(scalars.flatMap(s => Array.from({ length: 7 }, (_, i) => [s, 6 + i] as const)))(
    'field boundaries with %s and %i tokens',
    async (s, evidenceTokens) => {
      const unit = s + 'x'.repeat(4 - Buffer.byteLength(s));
      const chunk = { ...ref('a', 0.9, unit), sectionPath: [unit] };
      const a = link('a', 24, [chunk], 1);
      a.raw.title = a.raw.snippet = unit;
      const r = await searchFixture([[a]], { evidenceTokens });
      const [item] = items(r);
      expect(item.title).toBe(evidenceTokens >= 7 ? unit : '');
      expect(item.snippet).toBe(evidenceTokens >= 8 ? unit : '');
      const match = item.inPageMatchingReferences?.relevantChunks[0];
      expect(match?.text).toBe(evidenceTokens >= 9 ? unit : undefined);
      expect(match?.sectionPath).toEqual(evidenceTokens >= 10 ? [unit] : undefined);
      expect(r.structuredContent.delivery.outcome).toBe(
        evidenceTokens < 10 ? 'truncated' : 'complete'
      );
    }
  );

  test.each(
    ['title', 'snippet', 'reference'].flatMap(field =>
      scalars.flatMap(s => [1, 2, 3, 4, 5, 6].map(n => [field, s, n] as const))
    )
  )('#35 %s opening %s before %i extra bytes', async (field, s, n) => {
    const prefix = 'x'.repeat(4 - Buffer.byteLength(s)) + s;
    const text = prefix + 'z'.repeat(n);
    const a = link('a', 24, field === 'reference' ? [ref('a', 0.99, text)] : []);
    a.raw.title = field === 'title' ? text : '';
    a.raw.snippet = field === 'snippet' ? text : '';
    const r = await searchFixture([[a]], { sourceTokens: 7, evidenceTokens: 7 });
    const [item] = items(r);
    expect(
      item.title + item.snippet + (item.inPageMatchingReferences?.relevantChunks[0].text ?? '')
    ).toBe(prefix);
    expect(r.structuredContent.delivery.outcome).toBe('truncated');
  });

  test.each(
    ['title', 'snippet', 'reference'].flatMap(field =>
      scalars.flatMap(s => [1, 2, 3, 4].map(space => [field, s, space] as const))
    )
  )('#36 %s with %s and %i bytes before 400', async (field, s, space) => {
    const lead = 'q'.repeat(400 - space);
    const a = link('a', 24, [], 1);
    const b = link('b', 24, field === 'reference' ? [ref('b', 0.98, lead + s)] : [], 0.97);
    a.raw.title = '';
    a.raw.snippet = 's'.repeat(500);
    b.raw.title = field === 'title' ? lead + s : '';
    b.raw.snippet = field === 'snippet' ? lead + s : '';
    const expected = lead + (Buffer.byteLength(s) <= space ? s : '');
    for (const r of await orders([[a], [b]], { evidenceTokens: 213 })) {
      const [second] = items(r, 1);
      expect(items(r)[0].snippet).toBe('s'.repeat(404));
      expect(
        second.title +
          second.snippet +
          (second.inPageMatchingReferences?.relevantChunks[0].text ?? '')
      ).toBe(expected);
    }
  });

  test.each(
    scalars.flatMap(s =>
      [1, 2, 3, 4].flatMap(n => [true, false].map(split => [s, n, split] as const))
    )
  )('#37 %s after %i bytes, split fields %s', async (s, n, split) => {
    // Both URLs and prefixes end on token boundaries. One token remains.
    const a = link('a', 28 - n, [], 0.99);
    const b = link('b', 28 - n, [], 0.98);
    const start = 'a'.repeat(n);
    a.raw.title = split ? start : start + s;
    a.raw.snippet = split ? s : '';
    b.raw.title = 'b'.repeat(n + 4);
    b.raw.snippet = '';
    for (const r of await orders([[a], [b]], { evidenceTokens: 15 }, { enrich: false })) {
      expect(items(r)[0].title + items(r)[0].snippet).toBe(start + s);
      expect(items(r, 1)[0].title).toBe('b'.repeat(n));
    }
  });

  test.each(
    [0, 1, 2].flatMap(index =>
      ['displayLink', 'formattedUrl'].flatMap(key =>
        [999, 1000, 1001].map(limit => [index, key, limit] as const)
      )
    )
  )('#38 enriched position %i, suppressed %s, %i tokens', async (index, key, resultTokens) => {
    const first = link('a', 24, [], 0.99);
    first.raw.snippet = 's'.repeat(3000);
    const group = [link('b', 24, []), link('c', 24, [])];
    group.splice(index, 0, first);
    group.push({ ...first, raw: { ...first.raw, [key]: 'm' } });
    const replies = [];
    for (const label of ['a', 'z']) {
      Object.assign(first.raw, { [key]: label });
      const r = await searchFixture([group], { resultTokens });
      expect(items(r)[0]).not.toHaveProperty(key);
      replies.push(r);
    }
    expect(replies[0]).toEqual(replies[1]);
  });

  test.each(scalars.flatMap(s => [0, 1, 2].map(depth => [s, depth] as const)))(
    '#39 tied reference paths with %s at depth %i',
    async (s, depth) => {
      const prefix = Array(depth).fill('h');
      const paths = [...['z', 'a']].map(c => [...prefix, c + s]);
      const size = depth + 1 + Buffer.byteLength(s);
      const refs = paths.map(sectionPath => ({ ...ref('a'), sectionPath }));
      // Exactly one path fits, after two hits and both provider fields.
      const a = link('a', 32 - size, [...refs]);
      for (const order of [refs, [...refs].reverse()]) {
        const r = await searchFixture([[{ ...a, refs: order }]], { evidenceTokens: 10 });
        expect(
          items(r)[0].inPageMatchingReferences?.relevantChunks.map(c => c.sectionPath)
        ).toEqual([paths[1], undefined]);
      }
    }
  );
});

test('#38 identical evidence copies have a stable visible label order', async () => {
  const a = link('a', 24, []);
  const b = { ...a, raw: { ...a.raw, displayLink: 'Z' } };
  const pair = await orders([[a, b]], {}, { enrich: false, display: true });
  expect(pair[0]).toEqual(pair[1]);
  expect(items(pair[0]).map(i => i.displayLink)).toEqual(['Z', a.raw.displayLink]);
});

test('a withheld title stops its snippet but leaves room for the next candidate', async () => {
  const a = link('a', 25, [], 1);
  a.raw.title = '🍏';
  const b = link('b', 24, [], 0.99);
  const pair = await orders([[a, b]], { sourceTokens: 7, evidenceTokens: 14 }, { enrich: false });
  for (const r of pair) {
    expect(items(r).find(i => i.link === a.raw.link)).toMatchObject({ title: '', snippet: '' });
    expect(items(r).find(i => i.link === b.raw.link)).toMatchObject({ title: 'T', snippet: 'S' });
    expect(r.structuredContent.delivery.outcome).toBe('truncated');
  }
});

describe('I1b closure follow-up', () => {
  test('an impossible tied provider cannot demote a higher-scoring title', async () => {
    const limits = { sourceTokens: 10, evidenceTokens: 7 };
    const a = link('a', 24, [ref('a', 0.99)], 0.995);
    const c = link('c', 24, [], 0.994);
    const z = link('z', 879, [ref('z', 0.98)], 0.995);
    const control = await orders([[a, c]], limits);
    const augmented = await orders([[a, c, z]], limits);
    const first = (r: Reply) => items(r)[0]?.link;
    expect(control.map(first)).toEqual([a.raw.link, a.raw.link]);
    expect(augmented.map(first)).toEqual(control.map(first));
  });

  test('an unserved provider tie competes at zero bytes against another query', async () => {
    const a = link('a', 24, [ref('a', 0.99)], 0.995);
    const b = link('b', 24, [ref('b', 0.98)], 0.995);
    const w = link('w', 24, [], 0.1);
    const pair = await orders([[a, b], [w]], { sourceTokens: 10, evidenceTokens: 7 });
    expect(pair.map(r => [items(r).length, items(r, 1).length])).toEqual([
      [1, 0],
      [1, 0],
    ]);
  });

  async function pathCopies(
    headings: string[],
    { hasLabels = false }: { hasLabels?: boolean } = {}
  ): Promise<{ path: string | undefined; label: string | undefined }[]> {
    const group = headings.map(heading => {
      const match = { ...ref('a', 0.99, 'hit'), sectionPath: [heading] };
      const entry = link('a', 24, [match], 0.98);
      if (hasLabels) entry.raw.displayLink = heading === 'aa' ? 'Z' : 'A';
      return entry;
    });
    const limits = hasLabels
      ? { sourceTokens: 20, evidenceTokens: 20 }
      : { sourceTokens: 16, evidenceTokens: 8 };
    const response = await searchFixture([group], limits, { display: hasLabels });
    return items(response).map(i => ({
      path: i.inPageMatchingReferences?.relevantChunks[0]?.sectionPath?.[0],
      label: i.displayLink,
    }));
  }

  test('path-only differences between copies of one URL break a one-item tie', async () => {
    const first = await pathCopies(['zz', 'aa']);
    const second = await pathCopies(['aa', 'zz']);
    expect([first, second].map(group => group.map(i => i.path))).toEqual([['aa'], ['aa']]);
  });

  test('visible labels stay with the original reference on each duplicate URL', async () => {
    const copies = await pathCopies(['zz', 'aa'], { hasLabels: true });
    expect(Object.fromEntries(copies.map(c => [c.path!, c.label]))).toEqual({ zz: 'A', aa: 'Z' });
  });

  test('a complete response may spend the bytes of an unnecessary truncation notice', async () => {
    const a = link('a', 24, [], 0.99);
    a.raw.snippet = 's'.repeat(1264);
    const control = await searchFixture([[a]], { resultTokens: 2000 }, { enrich: false });
    expect(control.structuredContent.delivery.outcome).toBe('complete');
    expect(Buffer.byteLength(JSON.stringify(control))).toBe(4000);
    const exact = await searchFixture([[a]], { resultTokens: 1000 }, { enrich: false });
    expect(items(exact)[0].snippet.length).toBe(1264);
    expect(exact).toEqual(control);
  });
});

function byQuery(r: Reply) {
  const payload = r.structuredContent.payload as SearchPayload;
  return payload.queries
    .slice()
    .sort((a, b) => a.query.localeCompare(b.query))
    .map(q => q.result!.items);
}

describe('I1b ordering and capacity', () => {
  test('#46 a failed opening cannot buy a URL ahead of a higher-ranked scalar', async () => {
    const groups = [[link('a', 24, [ref('a')])], [link('z', 25, [ref('z', 0.97, '🍏')])]];
    const ids = [];
    for (const evidenceTokens of [12, 13, 14]) {
      ids.push(winners(await searchFixture(groups, { sourceTokens: 7, evidenceTokens })));
    }
    expect(ids).toEqual(['a/', 'a/', 'a/']);
  });

  test('#47 identical provider copies can carry the best admitted reference on a shared source', async () => {
    const ids = [];
    for (const id of ['a', 'z']) {
      const first = link('A', 24, [ref(id, 0.99, '🍏')], 0.995);
      const second = link('A', 24, [ref('b', 0.99)], 0.995);
      const shared = link('A', 24, [ref('c', 0.97, '🍏')], 0.995);
      shared.raw.title = 'TT';
      ids.push(
        ...(
          await orders([[first, second], [shared]], { sourceTokens: 14, evidenceTokens: 14 })
        ).map(winners)
      );
    }
    expect(ids).toEqual(Array(4).fill('b/'));
  });

  test('#48 optional headings cannot displace evidence in the exact complete frame', async () => {
    const a = link('a', 24, [ref('a')], 0.99);
    a.raw.snippet = 's'.repeat(951);
    const plain = await searchFixture([[a]], { resultTokens: 1000 });
    expect(Buffer.byteLength(JSON.stringify(plain))).toBe(4000);
    expect(items(plain)[0].snippet).toHaveLength(951);
    Object.assign(a.refs[0], { sectionPath: ['z'] });
    const headed = await searchFixture([[a]], { resultTokens: 1000 });
    expect(items(headed)[0].snippet).toHaveLength(951);
    expect(headed).toEqual(plain);
  });

  test.each([1024, 1087, 1137, 1187])(
    '#49 failed inspections leave a successful source at envelope %i',
    async envelopeBytes => {
      const denied = [...'abc'].map(id => link(id, 24, []));
      const failures = new Map(
        denied.map(e => [e.raw.link, new ControlError('inspection_failed')])
      );
      const group = [denied, [link('z', 24, [ref('z')])]];
      for (const reverseCaller of [false, true]) {
        const reply = await searchFixture(group, { envelopeBytes }, { failures, reverseCaller });
        expect(reply.isError).toBeFalsy();
        const [empty, successful] = byQuery(reply);
        expect(empty).toEqual([]);
        expect(successful[0]?.inPageMatchingReferences?.relevantChunks[0]?.text).toBe('hit');
        expect(reply.structuredContent.delivery).toMatchObject({
          outcome: 'truncated',
          conditions: ['withheld'],
          returnedSources: 1,
        });
        expect(reply.structuredContent.delivery.withheldSources).toBe(3);
      }
    }
  );

  test('#50 equal providers keep their winner on caller reversal', async () => {
    const groups = ['a', 'b'].map(id => [link(id, 24, [], 0.995)]);
    for (const reverseCaller of [false, true]) {
      const reply = await searchFixture(
        groups,
        { sourceTokens: 10, evidenceTokens: 7 },
        { enrich: false, reverseCaller }
      );
      expect(byQuery(reply).map(group => group.length)).toEqual([1, 0]);
    }
  });

  test('#51 absent and empty heading paths have one wire representation', async () => {
    const a = link('a', 24, [ref('a')]);
    const plain = await searchFixture([[a]], {});
    Object.assign(a.refs[0], { sectionPath: [] });
    expect(await searchFixture([[a]], {})).toEqual(plain);
  });

  test('#47 identical provider copies are ordered by delivered evidence only', async () => {
    const copies = ['a', 'b'].map(id => link('A', 24, [ref(id)], 0.995));
    const [forward, reverse] = await orders([copies], {});
    expect(winners(forward)).toBe('ab');
    expect(reverse).toEqual(forward);
  });

  test('#52 duplicate reference paths with crossed titles select aa in both orders', async () => {
    const group = ['zz', 'aa'].map((h, i) => {
      const a = link('a', 24, [{ ...ref('a'), sectionPath: [h] }], 0.98);
      a.raw.title = i ? 'Z' : 'A';
      return a;
    });
    const pair = await orders([group], { sourceTokens: 16, evidenceTokens: 8 });
    expect(
      pair.map(r => items(r)[0].inPageMatchingReferences?.relevantChunks[0]?.sectionPath)
    ).toEqual([['aa'], ['aa']]);
  });
});

describe('physical provider copies', () => {
  const offer = (id: string, score = 0.99) => link('A', 24, [ref(id, score)], 0.995);

  test('#47 paid copies are sorted by delivered evidence only after a failed opening', async () => {
    const first = link('A', 25, [ref('a', 0.99, '🍏'), ref('c', 0.97, 'x')], 0.995);
    const second = link('A', 25, [ref('b', 0.98, 'x')], 0.995);
    const pair = await orders([[first, second]], { sourceTokens: 14, evidenceTokens: 14 });
    expect(pair.map(winners)).toEqual(['bc', 'bc']);
  });

  test('#53 a higher-scored reference keeps its own title and snippet', async () => {
    const pair = await orders([[offer('a', 0.999), offer('b')]], {
      sourceTokens: 13,
      evidenceTokens: 13,
    });
    expect(pair.map(r => [items(r).length, evidence(r.structuredContent.payload).tokens])).toEqual([
      [1, 8],
      [1, 8],
    ]);
    for (const r of pair) {
      expect(items(r)[0]).toMatchObject({ title: 'T', snippet: 'S' });
      expect(winners(r)).toBe('a');
    }
    expect(pair[1]).toEqual(pair[0]);
  });

  test('#54 resolving a paid copy preserves its position before another source', async () => {
    const group = [offer('b'), offer('a'), link('B', 24, [ref('c')], 0.995)];
    const pair = await orders([group], { sourceTokens: 8, evidenceTokens: 16 });
    expect(
      pair.map(r =>
        items(r)
          .map(i => i.link[23])
          .join('')
      )
    ).toEqual(['AB', 'AB']);
    expect(pair.map(winners)).toEqual(['ac', 'ac']);
    expect(pair[1]).toEqual(pair[0]);
  });

  test('#54 a failed four-byte opening forces a transfer after the next source opens', async () => {
    const apple = link('A', 24, [ref('a', 0.99, '🍏')], 0.995);
    const group = [apple, offer('b'), link('B', 24, [ref('c')], 0.995)];
    for (const r of await orders([group], { sourceTokens: 7, evidenceTokens: 14 })) {
      expect(items(r).map(i => i.link)).toEqual([apple.raw.link, group[2].raw.link]);
      expect(winners(r)).toBe('bc');
      expect(items(r).map(i => chunksOf(i)[0].text)).toEqual(['hi', 'hi']);
    }
  });

  test.each([false, true])(
    '#55 a single paid heading keeps its original display label, crossed titles %s',
    async crossed => {
      const group = ['zz', 'aa'].map(path => {
        const entry = link('a', 24, [{ ...ref('a'), sectionPath: [path] }], 0.98);
        entry.raw.displayLink = path === 'aa' ? 'Z' : 'A';
        if (crossed) entry.raw.title = entry.raw.displayLink;
        return entry;
      });
      const pair = await orders([group], { sourceTokens: 8, evidenceTokens: 8 }, { display: true });
      expect(pair.map(r => items(r).map(i => [chunksOf(i)[0].sectionPath, i.displayLink]))).toEqual(
        [[[['aa'], 'Z']], [[['aa'], 'Z']]]
      );
      expect(pair[1]).toEqual(pair[0]);
    }
  );

  test('#54 paid fields survive a transfer', async () => {
    const group = [
      link('A', 24, [ref('a', 0.99, '🍏')], 0.995),
      offer('b'),
      link('B', 24, [ref('c')], 0.995),
    ];
    const out = await orders([group], { sourceTokens: 7, evidenceTokens: 14 });
    expect(out.map(r => items(r).map(i => i.title + i.snippet))).toEqual([
      ['TS', 'TS'],
      ['TS', 'TS'],
    ]);
  });

  test.each([
    { cost: 'path', first: ['aaaa', 'A'], second: ['z', 'Z'] },
    { cost: 'label', first: ['a', 'AAAA'], second: ['z', 'Z'] },
    { cost: 'both offers', first: ['a', 'AAAA'], second: ['z', 'ZZZZ'] },
  ])('#55 unaffordable $cost cannot reserve the display unit', async ({ first, second, cost }) => {
    const group = [first, second].map(([path, label]) => {
      const entry = link('A', 24, [{ ...ref('a'), sectionPath: [path] }], 0.98);
      entry.raw.displayLink = label;
      return entry;
    });
    const pair = await orders([group], { sourceTokens: 8, evidenceTokens: 8 }, { display: true });
    const expected = cost === 'both offers' ? [undefined, undefined] : [['z'], 'Z'];
    expect(pair.map(r => items(r).map(i => [chunksOf(i)[0].sectionPath, i.displayLink]))).toEqual([
      [expected],
      [expected],
    ]);
  });

  test('#39 duplicate identity includes later paths when the first headings tie', async () => {
    const group = ['z', 'a'].map(path => {
      const entry = link(
        'A',
        24,
        [
          { ...ref('a'), sectionPath: ['h'] },
          { ...ref('b', 0.98), sectionPath: [path] },
        ],
        0.995
      );
      entry.raw.displayLink = path === 'a' ? 'Z' : 'A';
      return entry;
    });
    const pair = await orders([group], { sourceTokens: 9, evidenceTokens: 9 }, { display: true });
    for (const r of pair) {
      expect(chunksOf(items(r)[0]).map(c => c.sectionPath)).toEqual([['h'], ['a']]);
      expect(items(r)[0].displayLink).toBe('Z');
    }
  });

  test('#57 swapping optional paths cannot change the mandatory hits', async () => {
    const observations = [];
    const trace = jest.spyOn(order, 'rankSearch');
    try {
      for (const swap of [false, true]) {
        const group = ['b', 'c'].map((id, i) =>
          link(
            'A',
            24,
            [
              { ...ref('a', 0.99), sectionPath: [Boolean(i) === swap ? 'zz' : 'aa'] },
              ref(id, i ? 0.97 : 0.98),
            ],
            0.995
          )
        );
        for (const entries of [group, group.map(e => ({ ...e, refs: [...e.refs].reverse() }))]) {
          const pair = await orders([entries], { sourceTokens: 8, evidenceTokens: 8 });
          observations.push(...pair.map(winners));
          for (const r of pair) expect(chunksOf(items(r)[0]).every(c => !c.sectionPath)).toBe(true);
        }
      }
      expect(new Set(trace.mock.results.map(r => JSON.stringify(r.value))).size).toBe(1);
      expect(observations).toEqual(Array(8).fill('ab'));
    } finally {
      trace.mockRestore();
    }
  });

  test.each(['b', 'c'])(
    '#60 duplicate rows keep mandatory order when headings fit, aa on %s',
    async first => {
      const group = ['b', 'c'].map(id =>
        link(
          'A',
          24,
          [
            { ...ref('a'), sectionPath: [id === first ? 'aa' : 'zz'] },
            ref(id, id === 'b' ? 0.98 : 0.97),
          ],
          0.995
        )
      );
      for (const entries of [group, group.map(e => ({ ...e, refs: [...e.refs].reverse() }))]) {
        for (const evidenceTokens of [16, 17]) {
          const pair = await orders([entries], { sourceTokens: 17, evidenceTokens });
          for (const r of pair) {
            const rows = items(r).map(chunksOf);
            expect(rows.map(row => row.map(c => c.id[0]).join(''))).toEqual(['ab', 'ac']);
            expect(rows.map(row => row[0].sectionPath)).toEqual(
              evidenceTokens === 16 ? [undefined, undefined] : group.map(e => e.refs[0].sectionPath)
            );
          }
        }
      }
    }
  );

  test.each([false, true])(
    '#58 first visible heading keeps its label, crossed titles %s',
    async crossed => {
      const a = link('A', 24, [ref('a', 0.999), { ...ref('b'), sectionPath: ['zz'] }], 0.98);
      const z = link('A', 24, [{ ...ref('b'), sectionPath: ['aa'] }], 0.98);
      a.raw.displayLink = 'A';
      z.raw.displayLink = 'Z';
      if (crossed) {
        a.raw.title = 'A';
        z.raw.title = 'Z';
      }
      const out = await orders([[a, z]], { sourceTokens: 9, evidenceTokens: 9 }, { display: true });
      expect(out.map(winners)).toEqual(['ab', 'ab']);
      expect(out.map(r => [chunksOf(items(r)[0])[1].sectionPath, items(r)[0].displayLink])).toEqual(
        [
          [['aa'], 'Z'],
          [['aa'], 'Z'],
        ]
      );
    }
  );

  test.each<[string, number, string]>([
    ['🍏', 15, 'ZZ'],
    ['🍏12345', 16, 'Z'],
  ])(
    '#59 a second paid provider cannot take the only heading label for %s',
    async (text, cap, title) => {
      const group = ['A', 'Z'].map((letter, i) => {
        const x = link('A', 24, [{ ...ref('a', 0.99, text), sectionPath: [i ? 'a' : 'z'] }], 0.995);
        x.raw.title = i ? title : 'A';
        x.raw.displayLink = letter;
        return x;
      });
      const pair = await orders(
        [group],
        { sourceTokens: cap, evidenceTokens: cap },
        { display: true }
      );
      expect(
        pair.map(r => items(r).find(i => chunksOf(i)[0]?.sectionPath?.[0] === 'a')?.displayLink)
      ).toEqual(['Z', 'Z']);
      for (const r of pair) {
        expect(items(r).map(i => [i.title, i.displayLink])).toEqual([
          ['A', 'Z'],
          [title, 'A'],
        ]);
        expect(evidence(r.structuredContent.payload).tokens).toBe(cap);
      }
      const control = await orders(
        [group],
        { sourceTokens: cap + 1, evidenceTokens: cap + 1 },
        { display: true }
      );
      for (const r of control) {
        expect(items(r).map(i => [chunksOf(i)[0].sectionPath, i.displayLink])).toEqual(
          cap === 15
            ? [
                [undefined, undefined],
                [['a'], 'Z'],
              ]
            : [
                [undefined, undefined],
                [undefined, undefined],
              ]
        );
      }
    }
  );
});

// Keep the full set deliverable so every field has an unconstrained oracle.
// Compress the generator's long URLs and vary source sharing, scalar width,
// provider ties and optional metadata independently of the swept pool.
function settlement(seed: number, index: number) {
  const { groups } = generate(seed, index);
  const { random } = stream(seed, index);
  const shared = random(2) === 0;
  const providerFirst = random(2) === 0;
  const enrich = random(5) !== 0;
  const count = index % 16 === 0 ? 1 : groups.length;
  const sourceTokens = shared ? 14 : 7 + random(4);
  const compact = groups.slice(0, count).map(([entry], i) => {
    const letter = shared ? 'A' : entry.raw.link[23] ?? 'x';
    const match = ref(String.fromCharCode(97 + i), 0.99 - i * 0.01, random(2) ? 'hit' : '🍏');
    const offer = link(letter, shared ? 24 : 24 + random(3), [match], providerFirst ? 0.995 : 0.9);
    if (shared && i) offer.raw.title = 'TT';
    if (random(2)) Object.assign(match, { sectionPath: ['z'] });
    if (!i && shared) {
      const copy = link(letter, 24, [ref('b', 0.99, random(2) ? 'hit' : '🍏')], offer.raw.score);
      return [offer, copy];
    }
    return [offer];
  });
  if (count === 1) {
    const entry = compact[0][0];
    entry.raw.link = entry.raw.link.slice(0, 24);
    entry.raw.score = 0.99;
    entry.raw.snippet = 's'.repeat(951);
    entry.refs = [{ ...ref('a'), sectionPath: [String(index)] }];
    return { groups: [[entry]], enrich: true, sourceTokens: 800, resultTokens: 1000 };
  }
  return { groups: compact, enrich, sourceTokens, resultTokens: 2000 };
}

function chunksOf(item: Item) {
  return item.inPageMatchingReferences?.relevantChunks ?? [];
}
function prefixOf(actual: Item[][], full: Item[][]) {
  return actual.every((group, i) =>
    group.every(item =>
      full[i].some(
        other =>
          item.link === other.link &&
          other.title.startsWith(item.title) &&
          other.snippet.startsWith(item.snippet) &&
          chunksOf(item).every(c =>
            chunksOf(other).some(
              d => c.id === d.id && d.text.startsWith(c.text) && !/[\uD800-\uDBFF]$/.test(c.text)
            )
          )
      )
    )
  );
}

// A prefix must be maximal. A bare URL cannot take the first affordable
// opening, and an indistinguishable paid provider can accept any matching
// reference whose first scalar fits. Compact fixtures have spare wire.
function shortPrefix(actual: Item[][], full: Item[][], pool: number, source: number) {
  const first = full
    .flat()
    .flatMap(item => [
      { item, score: item.score ?? 0.5, text: item.title },
      ...chunksOf(item).map(c => ({ item, score: c.score ?? 0.5, text: c.text })),
    ])
    .sort((a, b) => b.score - a.score)[0];
  const width = (text: string) => Buffer.byteLength([...text][0]);
  if (
    Buffer.byteLength(first.item.link) + width(first.text) <= 4 * Math.min(source, pool) &&
    !actual[0].some(
      i =>
        i.link === first.item.link &&
        (i.title.startsWith([...first.text][0]) ||
          chunksOf(i).some(c => c.text.startsWith([...first.text][0])))
    )
  )
    return 'opening';
  const bySource = new Map<string, number>();
  const cost = evidence(
    {
      queries: actual.map(items => ({ query: '', result: { provider: 'tavily' as const, items } })),
    },
    bySource
  );
  for (const [i, group] of actual.entries())
    for (const item of group) {
      if (chunksOf(item).length) continue;
      const used = bySource.get(item.sourceId)!;
      const left = 4 * Math.min(source, pool - cost.tokens + Math.ceil(used / 4)) - used;
      for (const copy of full[i]) {
        if (copy.link !== item.link || copy.title !== item.title || copy.snippet !== item.snippet)
          continue;
        for (const c of chunksOf(copy)) {
          if (
            width(c.text) <= left &&
            !group.some(other => chunksOf(other).some(d => d.id === c.id))
          )
            return 'copy';
        }
      }
    }
}

test('seeded settlement order and maximal prefixes at every capacity', async () => {
  const seed = 14056;
  const failures: Record<string, string[]> = {};
  expect(order.rankSearch.length).toBe(1);
  const trace = jest.spyOn(order, 'rankSearch');
  const limits = budget.effectiveLimits;
  // Zero is a valid allocator boundary, but is rejected as a request setting.
  const effective = jest.spyOn(budget, 'effectiveLimits');
  let swept = 0;
  try {
    for (let index = 0; index < 64; index++) {
      const { groups, enrich, sourceTokens, resultTokens } = settlement(seed, index);
      const bare = groups.map(group =>
        group.map(e => ({ ...e, refs: e.refs.map(({ sectionPath: _, ...c }) => c) }))
      );
      const mandatory = await searchFixture(bare, {}, { enrich });
      const cost = evidence(mandatory.structuredContent.payload);
      const unlimited = await searchFixture(groups, {}, { enrich });
      const full = byQuery(unlimited);
      expect(unlimited.structuredContent.delivery.budgetTruncated).toBeFalsy();
      const ceiling =
        cost.tokens +
        groups.flat().reduce((n, e) => n + e.refs.filter(c => c.sectionPath).length, 0);
      const ranking = JSON.stringify(trace.mock.results.at(-1)?.value);
      for (let pool = 0; pool <= ceiling; pool++) {
        jest.clearAllMocks();
        const errors = new Set<string>();
        const run = async (reverseCaller: boolean) => {
          const reply = await searchFixture(
            groups,
            { sourceTokens, resultTokens, evidenceTokens: pool || 1 },
            { enrich, reverseCaller }
          );
          const result = trace.mock.results.at(-1);
          if (result?.type !== 'return') throw new Error('missing rank trace');
          const bytes = JSON.stringify(result.value);
          if (bytes !== ranking) errors.add('rank');
          const actual = byQuery(reply);
          if (!prefixOf(actual, full)) errors.add('prefix');
          if (resultTokens === 2000) {
            const short = shortPrefix(actual, full, pool, sourceTokens);
            if (short) errors.add(short);
          } else if (pool >= cost.tokens && !prefixOf(full, actual)) errors.add('complete');
          return JSON.stringify(actual);
        };
        if (!pool) effective.mockImplementation(() => ({ ...limits(), evidenceTokens: 0 }));
        if ((await run(false)) !== (await run(true))) errors.add('caller');
        effective.mockImplementation(limits);
        for (const error of errors) (failures[error] ??= []).push(index + '/' + pool);
        swept++;
      }
    }
  } finally {
    effective.mockRestore();
    trace.mockRestore();
  }
  expect(swept).toBe(2734);
  if (Object.keys(failures).length)
    throw new Error(
      JSON.stringify({
        seed,
        swept,
        failed: new Set(Object.values(failures).flat()).size,
        failures: Object.fromEntries(
          Object.entries(failures).map(([k, v]) => [k, [v.length, v.slice(0, 8)]])
        ),
      })
    );
}, 120000);

function permutations<T>(values: T[]): T[][] {
  if (!values.length) return [[]];
  return values.flatMap((value, i) =>
    permutations(values.filter((_, j) => i !== j)).map(rest => [value, ...rest])
  );
}

function* settlementsWithCopies(seed: number) {
  for (let i = 0; i < 64; i++) yield { ...settlement(seed, i), display: false };
  // Cross provider and reference priority, ties with distinct headings,
  // and a second source that can open between provider and reference.
  for (const provider of [0.98, 0.995])
    for (const score of [0.99, 0.999])
      for (const display of [false, true])
        for (const extra of [false, true])
          for (const sourceTokens of [8, 13]) {
            const group = [
              link('A', 24, [ref('a', score)], provider),
              link('A', 24, [ref(display ? 'a' : 'b')], provider),
            ];
            if (display) {
              for (const [i, entry] of group.entries()) {
                entry.refs[0].sectionPath = [i ? 'zz' : 'aa'];
                entry.raw.displayLink = i ? 'A' : 'Z';
              }
            }
            if (extra) group.push(link('B', 24, [ref('c')], provider));
            yield { groups: [group], enrich: true, sourceTokens, resultTokens: 2000, display };
          }
}

// Seed 14056 has one reference per copy and equal-width IDs. Compare the
// multiset, preserving multiplicity even for two identical provider rows.
function mandatory(groups: Item[][]) {
  return groups
    .flatMap((group, q) =>
      group.map(i => {
        const [hit, ...extra] = chunksOf(i);
        if (extra.length) throw new Error('one-hit fixture returned extra references');
        return [q, i.link, i.title, i.snippet, hit?.id ?? '', hit?.text ?? ''];
      })
    )
    .sort();
}

type Settlement = ReturnType<typeof settlement>;
type Variant = { links: Entry[][] };

// The four long-snippet fixtures fit exactly without the truncation notice.
// Price the truncated frame independently, including the escaped JSON copy.
function snippetRoom(control: Reply, resultTokens: number) {
  if (resultTokens !== 1000) return () => Infinity;
  const body = structuredClone(control.structuredContent);
  const item = (body.payload as SearchPayload).queries[0].result!.items[0];
  const bytes = Buffer.byteLength(item.link + item.title + item.snippet + chunksOf(item)[0].text);
  item.snippet = '';
  delete chunksOf(item)[0].sectionPath;
  body.notice += ' Truncated.';
  body.delivery = {
    outcome: 'truncated',
    budgetTruncated: true,
    reason: 'continuation_unavailable',
    envelopeTokens: 0,
  };
  const { payload: _, ...header } = body;
  let tokens = 0;
  do {
    body.delivery.envelopeTokens = tokens;
    tokens = Math.ceil(Buffer.byteLength(JSON.stringify(header)) / 4);
  } while (tokens !== body.delivery.envelopeTokens);
  const frame = {
    ...control,
    structuredContent: body,
    content: [{ type: 'text', text: JSON.stringify(body) }],
  };
  const room = Math.floor((4 * resultTokens - Buffer.byteLength(JSON.stringify(frame))) / 2);
  return (pool: number) => (pool * 4 >= bytes ? Infinity : room);
}

// Independent scalar ledger. Each query offers one scalar at a time.
// The compact queries never reach the preference and have spare wire.
function rankedCharges(fixture: Settlement, v: Variant, pool: number, room = Infinity) {
  const copies = v.links.flatMap((group, q) =>
    [...group]
      .sort(
        (a, b) =>
          b.refs[0].score - a.refs[0].score ||
          a.refs[0].id.localeCompare(b.refs[0].id) ||
          a.refs[0].text.localeCompare(b.refs[0].text)
      )
      .map(({ raw, refs }, index) => ({ q, index, raw, hit: refs[0] }))
  );
  const offers = copies
    .flatMap(copy => {
      const { raw, hit } = copy;
      const provider = (['title', 'snippet'] as const).map(field => ({
        copy,
        field,
        score: raw.score!,
        id: '',
        text: raw[field],
      }));
      return fixture.enrich
        ? [
            ...provider,
            { copy, field: 'ref' as const, score: hit.score, id: hit.id, text: hit.text },
          ]
        : provider;
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.copy.q - b.copy.q ||
        Number(!a.id) - Number(!b.id) ||
        a.id.localeCompare(b.id) ||
        (a.id ? a.text.localeCompare(b.text) : 0) ||
        a.copy.raw.link.length - b.copy.raw.link.length ||
        a.copy.raw.link.localeCompare(b.copy.raw.link) ||
        a.copy.raw.title.localeCompare(b.copy.raw.title) ||
        a.copy.raw.snippet.localeCompare(b.copy.raw.snippet) ||
        a.copy.index - b.copy.index ||
        Number(a.field === 'snippet') - Number(b.field === 'snippet')
    );
  const queues = v.links.map((_, q) => ({ spent: 0, fields: offers.filter(o => o.copy.q === q) }));
  const usage = new Map<string, number>();
  const slots = new Map<(typeof copies)[number], { title: string; snippet: string; ref: string }>();
  const empty = () => ({ title: '', snippet: '', ref: '' });
  const payable = (url: string, n: number) => {
    const bytes = (usage.get(url) ?? 0) + n;
    let tokens = Math.ceil(bytes / 4);
    for (const [other, used] of usage) if (other !== url) tokens += Math.ceil(used / 4);
    return bytes <= 4 * fixture.sourceTokens && tokens <= pool;
  };
  const debit = (url: string, n: number) => usage.set(url, (usage.get(url) ?? 0) + n);
  for (;;) {
    const [next] = queues
      .filter(q => q.fields.length)
      .sort(
        (a, b) => a.spent - b.spent || offers.indexOf(a.fields[0]) - offers.indexOf(b.fields[0])
      );
    if (!next) break;
    const { copy, field, text } = next.fields[0];
    const { raw, q } = copy;
    const url = raw.link;
    const value = slots.get(copy) ?? empty();
    const scalar = String.fromCodePoint(text.codePointAt(value[field].length)!);
    const bytes = Buffer.byteLength(scalar);
    let extra = slots.has(copy) ? 0 : Buffer.byteLength(url);
    if (field === 'ref' && extra && !payable(url, extra + bytes) && payable(url, bytes)) {
      for (const [other, paid] of slots) {
        if (
          other.q === q &&
          other.raw.link === url &&
          other.raw.score === raw.score &&
          !paid.ref &&
          paid.title === raw.title &&
          paid.snippet === raw.snippet &&
          paid.title === other.raw.title &&
          paid.snippet === other.raw.snippet
        ) {
          slots.delete(other);
          Object.assign(value, paid);
          extra = 0;
          break;
        }
      }
    }
    const blocked =
      field === 'snippet' && (value.title !== raw.title || value.snippet.length >= room);
    if (blocked || !payable(url, extra + bytes)) {
      next.fields.shift();
      continue;
    }
    debit(url, extra + bytes);
    next.spent += bytes;
    value[field] += scalar;
    slots.set(copy, value);
    if (value[field] === text) next.fields.shift();
  }
  for (const { copy, field } of offers) {
    if (field !== 'title' || slots.has(copy)) continue;
    const url = copy.raw.link;
    if (payable(url, Buffer.byteLength(url))) {
      slots.set(copy, empty());
      debit(url, Buffer.byteLength(url));
    }
  }
  return [...slots]
    .map(([{ q, raw, hit }, paid]) => [
      q,
      raw.link,
      paid.title,
      paid.snippet,
      paid.ref ? hit.id : '',
      paid.ref,
    ])
    .sort();
}

function canAdmitSnippet(fixture: Settlement, v: Variant, pool: number) {
  return rankedCharges(fixture, v, pool).some(row => row[3]);
}

async function checkPermutations() {
  const seed = 14056;
  // Observe the real watchdog here, including fixture 74 at pool 11.
  const inspections = jest.spyOn(inbound, 'inspectSearch');
  const trace = jest.spyOn(order, 'rankSearch');
  const limits = budget.effectiveLimits;
  const effective = jest.spyOn(budget, 'effectiveLimits');
  const failures = new Map<string, Set<string>>();
  const snippetChecks: (() => void)[] = [];
  let swept = 0;
  let calls = 0;
  try {
    for (const [index, fixture] of [...settlementsWithCopies(seed)].entries()) {
      const { groups, enrich, sourceTokens, resultTokens, display } = fixture;
      const control = await searchFixture(groups, {}, { enrich, display });
      expect(control.structuredContent.delivery.budgetTruncated).toBeFalsy();
      const ceiling = evidence(control.structuredContent.payload).tokens;
      const ranking = JSON.stringify(trace.mock.results.at(-1)?.value);
      const indices = [...groups.keys()];
      const providers = groups.length === 1 ? [indices] : [indices, [...indices].reverse()];
      const variants = permutations(groups[0]).flatMap(first =>
        providers.flatMap(queryOrder =>
          (groups.length === 1 ? [false] : [false, true]).map(reverseCaller => ({
            links: [first, ...groups.slice(1)],
            options: { enrich, display, queryOrder, reverseCaller },
          }))
        )
      );
      const pools = Array.from({ length: ceiling + 1 }, (_, p) => p);
      const full = byQuery(control);
      const room = snippetRoom(control, resultTokens);
      const snippets = new Set<(typeof variants)[number]>();
      for (const pool of pools) {
        const fail = (why: string) => {
          if (!failures.has(why)) failures.set(why, new Set());
          failures.get(why)!.add(index + '/' + pool);
        };
        let delivery: string | undefined;
        let baseline: (() => unknown) | undefined;
        let captured = false;
        if (!pool) effective.mockImplementation(() => ({ ...limits(), evidenceTokens: 0 }));
        for (const variant of variants) {
          jest.clearAllMocks();
          const reply = await searchFixture(
            variant.links,
            { sourceTokens, resultTokens, evidenceTokens: pool || 1 },
            variant.options
          );
          calls++;
          if (JSON.stringify(trace.mock.results.at(-1)?.value) !== ranking) fail('rank');
          const actual = byQuery(reply);
          const visible = JSON.stringify([actual, reply.structuredContent.delivery]);
          const result = inspections.mock.results.at(-1);
          const inspection = result?.type === 'return' ? result.value : undefined;
          const snapshot = () => ({
            variant: variants.indexOf(variant),
            items: actual,
            delivery: reply.structuredContent.delivery,
            inspection: diagnostic(reply, inspection),
            reports:
              inspection &&
              Array.from(inspection.reports.values(), ({ digest: _digest, ...report }) => report),
          });
          delivery ??= visible;
          baseline ??= snapshot;
          if (visible !== delivery) {
            fail('permutation');
            if (!captured) {
              console.error(
                JSON.stringify({ seed, index, pool, baseline: baseline(), differing: snapshot() })
              );
              captured = true;
            }
          }
          if (!prefixOf(actual, full)) fail('prefix');
          // A higher-ranked opening can replace a cheaper one at the next pool.
          const expected = rankedCharges(fixture, variant, pool, room(pool));
          if (JSON.stringify(mandatory(actual)) !== JSON.stringify(expected)) fail('mandatory');
          if (actual.flat().some(i => i.snippet)) snippets.add(variant);
          else if (groups.length > 1) {
            // These compact fixtures have spare wire and one-byte snippets.
            // Check each delivery separately, including truncated responses.
            const used = new Map<string, number>();
            const cost = evidence(reply.structuredContent.payload, used);
            for (const [i, group] of actual.entries()) {
              for (const item of group) {
                if (!groups[i].some(e => e.raw.link === item.link && e.raw.title === item.title))
                  continue;
                const bytes = used.get(item.sourceId)!;
                if (bytes < 4 * sourceTokens && (bytes % 4 || pool > cost.tokens))
                  fail('affordable snippet');
              }
            }
          }
        }
        effective.mockImplementation(limits);
        swept++;
      }
      snippetChecks.push(() => {
        for (const v of variants) {
          expect(snippets.has(v)).toBe(pools.some(p => canAdmitSnippet(fixture, v, p)));
        }
      });
    }
  } finally {
    inspections.mockRestore();
    effective.mockRestore();
    trace.mockRestore();
  }
  expect({ swept, calls }).toEqual({ swept: 3447, calls: 15227 });
  return { failures, snippetChecks };
}

describe('settlement permutations', () => {
  let sweep: Awaited<ReturnType<typeof checkPermutations>>;
  beforeAll(async () => {
    sweep = await checkPermutations();
  }, 240000);

  test('seed 14056 delivers snippets exactly when feasible for every variant', () => {
    for (const check of sweep.snippetChecks) check();
  });
  test.each(['rank', 'permutation', 'prefix', 'affordable snippet', 'mandatory'])(
    'seed 14056 has no %s failures by fixture/pool',
    reason => {
      expect([...(sweep.failures.get(reason) ?? [])]).toEqual([]);
    }
  );
});

describe('fixed search field caps', () => {
  test.each([-1, 0, 1])('a whole path shares one 3200-byte cap, delta %i', async delta => {
    const { boundedPath } = await import('../../../src/mcp/results/fields');
    const first = 'a'.repeat(3196 + delta);
    expect(boundedPath([first, '🍏'])).toEqual(delta > 0 ? [first] : [first, '🍏']);
  });
  test('a reference is bounded independently of a lower caller allowance', async () => {
    const { boundedText } = await import('../../../src/mcp/results/fields');
    const first = 'a'.repeat(3196);
    expect(boundedText(first + '🍏x', 'reference')).toBe(first + '🍏');
    expect(boundedText(first + 'x🍏', 'reference')).toBe(first + 'x');
  });
  for (const [field, cap] of [
    ['title', 800],
    ['snippet', 1600],
    ['link', 1600],
    ['displayLink', 800],
    ['formattedUrl', 1600],
  ] as const) {
    test.each([-1, 0, 1])(`${field} ends at the last complete scalar, cap %i`, async delta => {
      const a = link('a', 24, []);
      const start = field === 'link' ? a.raw.link : '';
      const prefix = start.padEnd(cap + delta - 4, 'x');
      a.raw[field] = prefix + '🍏';
      const r = await searchFixture([[a]], {}, { enrich: false, display: true });
      expect(items(r)[0][field]).toBe(delta > 0 ? prefix : prefix + '🍏');
      expect(r.structuredContent.delivery.outcome).toBe(delta > 0 ? 'truncated' : 'complete');
    });
  }
});
