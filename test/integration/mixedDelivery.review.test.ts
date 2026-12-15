import '../fixtures/publicDeployment';
import { clearEnvironmentCache } from '../../src/config/environment';
import { toToolError } from '../../src/core/errors';
import { Settlement, withCall } from '../../src/core/security/budget';
import { beginRead, type PageState } from '../../src/core/security/continuations';
import { read, Result } from '../../src/mcp/results/contract';
import { pageRecord } from '../../src/mcp/results/envelope';
import { readPage } from '../../src/mcp/results/pages';
import {
  bothCopies,
  ownerCapacities,
  publish,
  type Published,
} from '../../src/mcp/results/publish';

const original = process.env;
const cosine = 0.7071067811865475;
const sourceId = 's1';
const size = (obj: unknown) => Buffer.byteLength(JSON.stringify(obj));
const cost = (obj: unknown) => bothCopies(JSON.stringify(obj));
const run = <T>(fn: () => T) => withCall(async () => fn(), undefined, { resultTokens: 768 });

afterEach(() => {
  process.env = original;
  clearEnvironmentCache();
});

function rows(output: Published) {
  expect(size(output)).toBeLessThanOrEqual(3072);
  const body = JSON.parse(output.content[0].text);
  expect(body).toEqual(output.structuredContent);
  Result.parse(body);
  return read.parse(body.payload).queries;
}

describe.each([false, true])('mixed score widths, reversed=%s', isReversed => {
  const order = (keys: string[]) => (isReversed ? [...keys].reverse() : [...keys]);
  async function snapshot(query: string[], url: string): Promise<PageState> {
    return {
      generation: beginRead(url),
      ownerRanks: await run(() => new Settlement(query).owners.map(o => o!.allowance!.rank)),
      hash: 'fixture',
      input: { url, query, maxResults: 8, includeMetadata: false, forceRefresh: false },
      retrieval: { method: 'hybrid', semanticCoverage: 'complete', lexicalCoverage: 'complete' },
      payload: {
        url,
        sourceId,
        title: null,
        lastCrawled: '2026-07-04T10:00:00.000Z',
        queries: query.map(name => ({
          query: name,
          method: 'hybrid',
          outcome: 'hybrid_match',
          results: [],
        })),
      },
    };
  }

  test('retain a lower score when the wider score alone pays for the fourth hit', async () => {
    process.env = { ...original, ALLOW_RETENTION: 'false' };
    clearEnvironmentCache();
    const keys = ['aqua', 'blue', 'cyan', 'gray'];
    const state = await snapshot(order(keys), 'https://example.net/sensor6' + 'x'.repeat(17));
    for (const q of state.payload.queries) {
      const id = String(keys.indexOf(q.query)).repeat(32);
      const score = q.query === 'cyan' ? cosine : 1;
      q.results.push({ sourceId, id, score, text: q.query.toUpperCase() });
      if (q.query === 'aqua')
        q.results.push({ sourceId, id: '4'.repeat(32), score: 1, text: 'AQUA '.repeat(36) });
    }
    const payload = structuredClone(state.payload);
    for (const q of payload.queries) {
      q.results.length = 1;
      if (q.query === 'cyan') delete q.results[0].score;
    }
    const witness = await run(() =>
      publish({
        payload,
        retrieval: state.retrieval,
        sources: [pageRecord()],
        truncated: true,
      })
    );
    expect(size(witness)).toBe(3064);
    const actual = await run(() => readPage(state, 'direct'));
    expect(rows(actual)).toEqual(rows(witness));
  });

  test.each(['miss', 'failed'])('full text stays affordable with one idle row (%s)', async mode => {
    process.env = { ...original, ALLOW_RETENTION: 'true' };
    clearEnvironmentCache();
    const query = order(['dew', 'sky', 'fox', 'BALLOON']);
    const url = 'https://example.net/sensor' + (mode === 'miss' ? '1' : '2');
    const healthy = await snapshot(query, url);
    for (const q of healthy.payload.queries) {
      if (q.query === 'sky') {
        q.method = 'semantic';
        q.outcome = 'semantic_match';
      }
      const score = q.query === 'dew' ? cosine : 1;
      q.results.push({ sourceId, id: 'd'.repeat(32), score, text: 'dew oak fox balloon' });
    }
    const lengths = (output: Published) =>
      rows(output)
        .filter(q => q.query !== 'sky')
        .map(q => q.results.reduce((n, c) => n + Buffer.byteLength(c.text), 0));
    const full = await run(() => readPage(healthy, 'direct'));
    expect(size(full)).toBe(3064);
    expect(lengths(full)).toEqual([19, 19, 19]);
    const state = structuredClone(healthy);
    const sibling = state.payload.queries[query.indexOf('sky')];
    sibling.outcome = 'no_match';
    sibling.method = 'hybrid';
    sibling.note = 'no_match';
    sibling.results = [];
    if (mode === 'failed') {
      sibling.method = 'lexical';
      sibling.warnings = ['embedding_unavailable'];
      state.payload.warnings = ['embedding_unavailable'];
      state.payload.note = 'Semantic search unavailable for some queries';
      state.retrieval.semanticCoverage = 'failed';
      state.retrieval.error = toToolError(null, { code: 'embedding_unavailable' });
    }
    const payload = structuredClone(state.payload);
    delete payload.note;
    delete payload.queries[query.indexOf('dew')].results[0].score;
    const witness = await run(() => {
      const blank = query.map(name => ({ query: name, results: [] }));
      const owners = ownerCapacities(
        {
          payload: { ...healthy.payload, queries: blank },
          sources: [pageRecord()],
          retrieval: healthy.retrieval,
        },
        state.ownerRanks!
      );
      for (const [i, q] of payload.queries.entries()) {
        const warning = q.warnings ? cost({ warnings: q.warnings }) - cost({}) : 0;
        const wire = cost(q) - cost(blank[i]) + warning;
        expect(owners[i](sourceId, q.results.length * 19, wire)).toBe(true);
      }
      return publish({
        payload,
        sources: [pageRecord()],
        retrieval: { ...state.retrieval, error: undefined },
      });
    });
    expect(size(witness)).toBe(mode === 'miss' ? 2826 : 2980);
    expect(lengths(witness)).toEqual(lengths(full));
    const actual = await run(() => readPage(state, 'direct'));
    expect(lengths(actual)).toEqual(lengths(full));
    expect(actual.structuredContent.delivery.cursor).toBeUndefined();
  });
});
