import '../fixtures/publicDeployment';
import { withCall } from '../../src/core/security/budget';
import { beginRead, issue, resume, type PageState } from '../../src/core/security/continuations';
import { read, Result } from '../../src/mcp/results/contract';
import { readPage } from '../../src/mcp/results/pages';
import type { Published } from '../../src/mcp/results/publish';

const keys = ['aaa', 'bbb', 'ccc', 'SAFFRON', 'ddd', 'eee', 'fff', 'ggg'];
const id = 'chunk-12345678901234567890123456';
const url = 'https://example.org/article';
const sourceId = 's1';

function snapshot(query: string[], maxResults = 8): PageState {
  const sorted = [...query].sort();
  return {
    input: { url, query, maxResults, includeMetadata: false, forceRefresh: false },
    generation: beginRead(url),
    hash: 'fixture',
    ownerRanks: query.map(q => sorted.indexOf(q)),
    retrieval: { method: 'hybrid', semanticCoverage: 'complete', lexicalCoverage: 'complete' },
    payload: {
      sourceId,
      url,
      title: null,
      lastCrawled: '2026-03-01T10:00:00.000Z',
      queries: query.map(q => ({
        query: q,
        method: 'hybrid',
        outcome: 'hybrid_match',
        results: [{ sourceId, id, text: sorted.join(' ').toLowerCase(), score: 1 }],
      })),
    },
  };
}

function inspect(reply: Published, resultTokens: number) {
  expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(4 * resultTokens);
  const body = JSON.parse(reply.content[0].text);
  expect(body).toEqual(reply.structuredContent);
  Result.parse(body);
  return { delivery: reply.structuredContent.delivery, queries: read.parse(body.payload).queries };
}

function start(state: PageState, resultTokens: number) {
  return withCall(async () => inspect(readPage(state, 'direct'), resultTokens), undefined, {
    resultTokens,
  });
}

function replay(cursor: string) {
  return withCall(async () => {
    const { state, position } = resume(cursor, 'direct');
    return inspect(readPage(state, 'direct', position, cursor), 2000);
  });
}

describe.each([false, true])('ranked page, reversed=%s', reverse => {
  const order = (names: string[]) => (reverse ? [...names].reverse() : names);
  const four = order(keys.slice(0, 4));

  test('all four owners open even when only a cursor-free prefix fits', async () => {
    const state = snapshot(four);
    for (const q of state.payload.queries) q.results[0].text = '🟢'.repeat(100);
    const { delivery, queries } = await start(state, 768);
    expect(delivery).toMatchObject({ outcome: 'truncated', reason: 'continuation_unavailable' });
    expect(queries.map(q => q.results[0].text)).toEqual(four.map(() => '🟢'));
  });

  test.each([8, 50])('partial coverage preserves the priority hit at maxResults=%i', async max => {
    const state = snapshot(four, max);
    state.payload.url = state.input.url = 'https://example.test/article';
    state.generation = beginRead(state.input.url);
    state.retrieval = {
      ...state.retrieval,
      semanticCoverage: 'partial',
      totalChunks: 186,
      embeddedChunks: 30,
    };
    state.payload.note = 'semantic_coverage_partial';
    const priority = {
      sourceId,
      id: 'p'.repeat(64),
      text: 'Row 186 contains the saffron sample text.',
      score: 0.5,
    };
    const merged = {
      sourceId,
      id: 'm'.repeat(610),
      text: 'x'.repeat(327),
      score: 1,
      scoreKind: 'merged_max' as const,
      sourceScores: Array.from({ length: 8 }, (_, i) => ({ id: String(i).repeat(64), score: 1 })),
    };
    state.payload.queries = four.map(query =>
      query === 'SAFFRON'
        ? {
            query,
            method: 'hybrid',
            outcome: 'hybrid_match',
            note: 'truncated',
            results:
              max === 8 ? [priority, { ...merged, text: merged.text.slice(0, 239) }] : [priority],
          }
        : {
            query,
            method: 'semantic',
            outcome: 'semantic_match',
            ...(max === 8
              ? { results: [merged] }
              : { results: [], note: 'limit_exceeded' as const }),
          }
    );
    const target = four.indexOf('SAFFRON');
    for (const limit of [768, 2000]) {
      const { delivery, queries } = await start(state, limit);
      expect(delivery.conditions).toContain('semantic_coverage_partial');
      expect(queries[target].results[0]).toEqual({
        ...priority,
        text: max === 50 && limit === 768 ? priority.text.slice(0, 29) : priority.text,
      });
      const others = queries.filter((_, i) => i !== target);
      if (max === 8 && limit === 2000) {
        expect(others.map(q => q.results[0].id)).toEqual(four.slice(1).map(() => merged.id));
        expect(delivery.cursor).toBeDefined();
        const text = queries.map(q => q.results.map(c => c.text).join(''));
        let cursor = delivery.cursor;
        for (let i = 0; cursor && i < 10; i++) {
          const next = await replay(cursor);
          expect(next.queries.some(q => q.results.length)).toBe(true);
          next.queries.forEach((q, j) => (text[j] += q.results.map(c => c.text).join('')));
          cursor = next.delivery.cursor;
        }
        expect(cursor).toBeUndefined();
        expect(text).toEqual(state.payload.queries.map(q => q.results.map(c => c.text).join('')));
      } else {
        expect(delivery.reason).toBe('continuation_unavailable');
        for (const q of others)
          expect(q).toMatchObject({
            results: [],
            note: max === 8 ? 'truncated' : 'limit_exceeded',
          });
      }
    }
  });

  // Exercise the publisher beyond the public four-query admission ceiling.
  test.each([5, 8])('%i funded owners respect the wire limit', async count => {
    const state = snapshot(order(keys.slice(0, count)));
    const full = await start(state, 2000);
    expect(full.delivery.outcome).toBe('complete');
    expect(full.queries).toEqual(state.payload.queries);
    if (count === 8) {
      const reply = await withCall(async () => readPage(state, 'direct'), undefined, {
        resultTokens: 768,
      });
      expect(reply.structuredContent.error).toMatchObject({
        code: 'limit_exceeded',
        recovery: 'narrow_request',
      });
    } else {
      const { delivery, queries } = await start(state, 768);
      expect(delivery.reason).toBe('continuation_unavailable');
      expect(
        queries
          .filter(q => q.results.length)
          .map(q => q.query)
          .sort()
      ).toEqual(['SAFFRON', 'aaa', 'bbb']);
    }
  });

  const pair = order(['needle', 'sibling']);
  function sparse() {
    const state = snapshot(pair);
    state.payload.queries = pair.map(query =>
      query === 'needle'
        ? { query, method: 'semantic', outcome: 'semantic_match', results: [] }
        : { query, method: 'hybrid', outcome: 'no_match', note: 'no_match', results: [] }
    );
    return state;
  }

  test('each heading travels only with its own portion', async () => {
    const state = sparse();
    const target = pair.indexOf('needle');
    const first = { sourceId, id: 'one', text: 'a'.repeat(1350), score: 1, sectionPath: ['First'] };
    const second = {
      sourceId,
      id: 'two',
      text: 'b'.repeat(125),
      score: 1,
      sectionPath: ['Second'],
    };
    state.payload.queries[target].results = [first, second];
    const page = await start(state, 2000);
    expect(page.queries[target].results).toEqual([first]);
    expect(page.delivery.cursor).toBeDefined();
    const next = await replay(page.delivery.cursor!);
    expect(next.queries[target].results).toEqual([second]);
    expect(next.delivery.cursor).toBeUndefined();
  });

  // Positions recorded after pages 1 and 3 of the 5a931ee publisher.
  test.each([1372, 4158])('continues and replays a prior publisher offset of %i', async offset => {
    const state = sparse();
    const target = pair.indexOf('needle');
    const sectionPath = ['Chapter', 'Overview'];
    state.payload.queries[target].results = [
      { sourceId, id: 'one', text: 'x'.repeat(4500), score: 1, sectionPath },
    ];
    const positions = pair.map(q => ({ index: 0, offset: q === 'needle' ? offset : 0 }));
    const cursor = await withCall(async () => issue(state, positions, 'direct'));
    expect(cursor).toBeDefined();
    const page = await replay(cursor!);
    expect(await replay(cursor!)).toEqual(page);
    const portions = [...page.queries[target].results];
    let next = page.delivery.cursor;
    while (next && portions.length < 4) {
      const body = await replay(next);
      portions.push(...body.queries[target].results);
      next = body.delivery.cursor;
    }
    expect(next).toBeUndefined();
    expect(portions.map(c => c.text.length)).toEqual(offset === 1372 ? [1393, 1393, 342] : [342]);
    expect(portions.at(-1)?.sectionPath).toEqual(sectionPath);
  });
});
