import '../fixtures/publicDeployment';
import { toToolError } from '../../src/core/errors';
import { Settlement, withCall } from '../../src/core/security/budget';
import { beginRead, type PageState } from '../../src/core/security/continuations';
import { Result, read } from '../../src/mcp/results/contract';
import { pageRecord } from '../../src/mcp/results/envelope';
import { readPage } from '../../src/mcp/results/pages';
import { bothCopies, ownerCapacities, publish, type Published } from '../../src/mcp/results/publish';

const keys = ['ink', 'sea', 'owl', 'CAPTAIN'];
const text = 'ink ash owl captain';
const chunk = { sourceId: 's1', id: 'b'.repeat(32), text, score: 1 };
const limits = { resultTokens: 768 };
const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
const cost = (x: unknown) => bothCopies(JSON.stringify(x));

function inspect(reply: Published) {
  const b = JSON.parse(reply.content[0].text);
  expect(b).toEqual(reply.structuredContent);
  Result.parse(b);
  expect(size(reply)).toBeLessThanOrEqual(3072);
  return read.parse(b.payload).queries.filter(q => q.query !== 'sea');
}

describe.each([false, true])('terminal sparse page, reversed=%s', isReversed => {
  test.each(['miss', 'failed'])('unaffected owners retain their paid text, sibling=%s', async mode => {
    const query = isReversed ? [...keys].reverse() : [...keys];
    const url = 'https://example.net/review2';
    const ownerRanks = await withCall(async () =>
      new Settlement(query).owners.map(o => o!.allowance!.rank)
    );
    const healthy: PageState = {
      input: { url, query, maxResults: 8, includeMetadata: false, forceRefresh: false },
      generation: beginRead(url),
      ownerRanks,
      hash: 'fixed',
      retrieval: { method: 'hybrid', semanticCoverage: 'complete', lexicalCoverage: 'complete' },
      payload: {
        sourceId: 's1',
        url,
        title: null,
        lastCrawled: '2026-07-04T10:00:00.000Z',
        queries: query.map(name => ({
          query: name,
          ...(name === 'sea'
            ? { method: 'semantic' as const, outcome: 'semantic_match' as const }
            : { method: 'hybrid' as const, outcome: 'hybrid_match' as const }),
          results: [chunk],
        })),
      },
    };
    const previous = await withCall(async () => readPage(healthy, 'direct'), undefined, limits);
    const control = inspect(previous);
    expect(size(previous)).toBe(3030);
    const state = structuredClone(healthy);
    const sea = state.payload.queries[query.indexOf('sea')];
    sea.outcome = 'no_match';
    sea.method = 'hybrid';
    sea.note = 'no_match';
    sea.results = [];
    if (mode === 'failed') {
      sea.method = 'lexical';
      sea.warnings = ['embedding_unavailable'];
      state.payload.warnings = ['embedding_unavailable'];
      state.payload.note = 'Semantic search unavailable for some queries';
      state.retrieval.semanticCoverage = 'failed';
      state.retrieval.error = toToolError(null, { code: 'embedding_unavailable' });
    }
    const candidate = await withCall(async () => {
      const blank = state.payload.queries.map(q => ({ query: q.query, results: [] }));
      const frame = {
        payload: { ...healthy.payload, queries: blank },
        sources: [pageRecord()],
        retrieval: healthy.retrieval,
      };
      const grants = ownerCapacities(frame, ownerRanks);
      for (const [i, q] of state.payload.queries.entries()) {
        const warning = q.warnings ? cost({warnings: q.warnings}) - cost({}) : 0;
        const wire = cost(q) - cost(blank[i]) + warning;
        expect(grants[i]('s1', q.results.length * Buffer.byteLength(text), wire)).toBe(true);
      }
      return publish({
        sources: [pageRecord()],
        payload: { ...state.payload, note: undefined },
        retrieval: { ...state.retrieval, error: undefined },
      });
    }, undefined, limits);
    expect(size(candidate)).toBe(mode === 'failed' ? 3002 : 2848);
    expect(inspect(candidate)).toEqual(control);
    const actual = await withCall(async () => readPage(state, 'direct'), undefined, limits);
    expect(inspect(actual)).toEqual(control);
    expect(actual.structuredContent.delivery.cursor).toBeUndefined();
  });
});
