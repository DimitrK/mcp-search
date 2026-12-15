import '../fixtures/publicDeployment';
import { withCall } from '../../src/core/security/budget';
import { beginRead, type PageState } from '../../src/core/security/continuations';
import { read } from '../../src/mcp/results/contract';
import { readPage } from '../../src/mcp/results/pages';

const url = 'https://example.net/sensor6';
const query = ['BALLOON', 'dew', 'fox', 'sky'];

test.each([19, 100])('an idle sibling cannot enlarge a cosine hit of %i bytes', async size => {
  const state: PageState = {
    input: { url, query, maxResults: 8, includeMetadata: false, forceRefresh: false },
    generation: beginRead(url),
    hash: 'cosine',
    ownerRanks: [0, 1, 2, 3],
    retrieval: { method: 'hybrid', semanticCoverage: 'complete', lexicalCoverage: 'complete' },
    payload: {
      sourceId: 's1',
      url,
      title: null,
      lastCrawled: '2026-07-04T10:00:00.000Z',
      queries: query.map(name => ({
        query: name,
        method: name === 'sky' ? 'semantic' : 'hybrid',
        outcome: name === 'sky' ? 'semantic_match' : 'hybrid_match',
        results: [
          { sourceId: 's1', id: 'd'.repeat(32), text: 'x'.repeat(size), score: 0.7071067811865475 },
        ],
      })),
    },
  };
  const portions = () =>
    withCall(
      async () => {
        const { structuredContent } = readPage(state, 'direct');
        const { queries } = read.parse(structuredContent.payload);
        return queries.slice(0, 3).map(q => q.results[0].text);
      },
      undefined,
      { resultTokens: 768 }
    );
  const healthy = await portions();
  if (size === 19) expect(healthy).toEqual(Array(3).fill('x'.repeat(size)));
  state.payload.queries[3] = {
    query: 'sky',
    method: 'hybrid',
    outcome: 'no_match',
    note: 'no_match',
    results: [],
  };
  expect(await portions()).toEqual(healthy);
});
