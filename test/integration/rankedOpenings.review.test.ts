import '../fixtures/publicDeployment';
import { clearEnvironmentCache } from '../../src/config/environment';
import { Settlement, withCall } from '../../src/core/security/budget';
import { beginRead, type PageState } from '../../src/core/security/continuations';
import { Result, read } from '../../src/mcp/results/contract';
import { pageRecord } from '../../src/mcp/results/envelope';
import { readPage } from '../../src/mcp/results/pages';
import { publish, type Published } from '../../src/mcp/results/publish';

const keys = ['CAPTAIN', 'ink', 'owl', 'sea'];
const limits = { resultTokens: 768 };
const original = process.env;

afterEach(() => {
  process.env = original;
  clearEnvironmentCache();
});

function checked(reply: Published) {
  const body = JSON.parse(reply.content[0].text);
  expect(body).toEqual(reply.structuredContent);
  Result.parse(body);
  const bytes = Buffer.byteLength(JSON.stringify(reply));
  expect(bytes).toBeLessThanOrEqual(3072);
  const queries = read.parse(body.payload).queries;
  const counts = keys.map(key => queries.find(q => q.query === key)!.results.length);
  return { bytes, counts };
}

describe.each([false, true])('minimum ranked openings, reversed=%s', isReversed => {
  const query = isReversed ? [...keys].reverse() : [...keys];
  async function fixture(kind: 'tie' | 'escapes' | 'cosine'): Promise<PageState> {
    process.env = { ...original, ALLOW_RETENTION: String(kind === 'cosine') };
    clearEnvironmentCache();
    const url = 'https://example.net/reader1' + (kind === 'escapes' ? 'a'.repeat(15) : '');
    const ownerRanks = await withCall(async () =>
      new Settlement(query).owners.map(o => o!.allowance!.rank)
    );
    return {
      input: { url, query, maxResults: 8, includeMetadata: false, forceRefresh: false },
      generation: beginRead(url),
      ownerRanks,
      hash: kind,
      retrieval: { method: 'hybrid', semanticCoverage: 'complete', lexicalCoverage: 'complete' },
      payload: {
        sourceId: 's1',
        url,
        title: null,
        lastCrawled: '2026-07-04T10:00:00.000Z',
        queries: query.map((name, i) => {
          const rank = ownerRanks[i];
          const prefix = kind === 'escapes' ? ['🟡', '"', '\n', 'π'][rank] : '';
          const id = String(rank).repeat(kind === 'tie' && rank === 0 ? 110 : 32);
          const score = kind === 'cosine' ? 0.7071067811865475 : 1;
          const text = kind === 'cosine' ? 'ink sea owl captain' : prefix + name + ' ' + '.'.repeat(160);
          return {
            query: name,
            method: 'hybrid',
            outcome: 'hybrid_match',
            results: [{ sourceId: 's1', id, score, text }],
          };
        }),
      },
    };
  }

  async function witness(state: PageState, count: number, scores: number) {
    const queries = state.payload.queries.map(q => {
      const rank = keys.indexOf(q.query);
      if (rank >= count) return { ...q, results: [], note: 'truncated' as const };
      const { sourceId, id, score, text } = q.results[0];
      const first = String.fromCodePoint(text.codePointAt(0)!);
      return { ...q, results: [{ sourceId, id, text: first, ...(rank < scores && { score }) }] };
    });
    const output = await withCall(
      async () =>
        publish({
          payload: { ...state.payload, queries },
          retrieval: state.retrieval,
          sources: [pageRecord()],
          truncated: true,
        }),
      undefined,
      limits
    );
    return checked(output);
  }

  async function delivered(state: PageState) {
    return checked(await withCall(async () => readPage(state, 'direct'), undefined, limits));
  }

  test('equal counts preserve the earliest affordable ranks with their scores', async () => {
    const state = await fixture('tie');
    expect(await witness(state, 3, 3)).toEqual({ bytes: 3056, counts: [1, 1, 1, 0] });
    expect((await delivered(state)).counts).toEqual([1, 1, 1, 0]);
  });

  test('a one-byte shortfall can omit an optional score and open every escaped scalar', async () => {
    const state = await fixture('escapes');
    expect(await witness(state, 3, 3)).toEqual({ bytes: 2943, counts: [1, 1, 1, 0] });
    expect(await witness(state, 4, 3)).toEqual({ bytes: 3051, counts: [1, 1, 1, 1] });
    expect((await delivered(state)).counts).toEqual([1, 1, 1, 1]);
  });

  test('long cosine representations do not crowd out affordable owners', async () => {
    const state = await fixture('cosine');
    expect(await witness(state, 4, 2)).toEqual({ bytes: 3052, counts: [1, 1, 1, 1] });
    expect((await delivered(state)).counts).toEqual([1, 1, 1, 1]);
  });
});

