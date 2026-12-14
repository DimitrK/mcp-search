import { withCall, scope } from '../../../src/core/security/budget';
import { clearEnvironmentCache } from '../../../src/config/environment';
import { allocate } from '../../../src/mcp/results/allocation';
import { findPage, readPage } from '../../../src/mcp/results/pages';
import { record, type Plan } from '../../../src/mcp/results/envelope';
import { publish, tryPublish, evidence, withinLimits } from '../../../src/mcp/results/publish';
import { beginRead, issue, resume, type PageState } from '../../../src/core/security/continuations';

function page(scores: number[], size = 4000): PageState {
  const url = 'https://example.com/';
  const queries = scores.map((score, i) => ({
    query: String(i),
    method: 'semantic' as const,
    outcome: 'semantic_match' as const,
    results: [{ sourceId: 's1', id: 'same', text: 'a'.repeat(size), score }],
  }));
  return {
    input: {
      url,
      includeMetadata: false,
      maxResults: 1,
      forceRefresh: false,
      query: queries.map(q => q.query),
    },
    hash: 'fixture',
    generation: beginRead(url),
    retrieval: { method: 'semantic', semanticCoverage: 'complete', lexicalCoverage: 'not_run' },
    payload: { sourceId: 's1', title: null, lastCrawled: '2026', url, queries },
  };
}
function run(state: PageState) {
  const result = readPage(state, 'A');
  const body = JSON.parse(result.content[0].text);
  expect(body).toEqual(result.structuredContent);
  return body.payload.queries.map((q: { results: { text: string }[] }) =>
    Buffer.byteLength(q.results[0]?.text ?? '')
  );
}
afterEach(() => {
  delete process.env.MAX_EVIDENCE_TOKENS;
  clearEnvironmentCache();
});
test('floor survives competition from the first query', () =>
  withCall(async () => {
    expect(run(page([0.96, 0.64]))[1]).toBe(400);
  }));
test('score wins remaining capacity even in second position', () =>
  withCall(async () => {
    const [first, second] = run(page([0.64, 0.96]));
    expect(second).toBeGreaterThan(first);
  }));
test('short evidence never padded', () =>
  withCall(async () => {
    expect(run(page([0.64], 7))).toEqual([7]);
  }));
test('duplicate evidence across queries shares one source cap', () => {
  const cost = evidence(page([1, 1], 1601).payload);
  expect(cost.peak).toBe(801);
  expect(withinLimits(1, 1, 1, cost.tokens, cost.peak)).toBe(false);
});
test.each([3199, 3200, 3201])('actual source boundary at %i bytes', size => {
  const cost = evidence(page([1], size).payload);
  expect(withinLimits(1, 1, 1, cost.tokens, cost.peak)).toBe(size <= 3200);
});
test.each([1999, 2000, 2001])('serialized response boundary at %i tokens', target =>
  withCall(async () => {
    const state = page([1], 1);
    const result = readPage(state, 'A');
    const remaining = target * 4 - Buffer.byteLength(JSON.stringify(result));
    const q = state.payload.queries[0];
    q.results[0].text = 'a'.repeat(1 + Math.floor(remaining / 2));
    const output = readPage(state, 'A');
    expect(output.structuredContent.delivery.outcome).toBe(
      target <= 2000 ? 'complete' : 'truncated'
    );
    if (target <= 2000)
      expect(Math.ceil(Buffer.byteLength(JSON.stringify(output)) / 4)).toBe(target);
  })
);
test('configured evidence allowance beats the preference', async () => {
  process.env.MAX_EVIDENCE_TOKENS = '42';
  clearEnvironmentCache();
  await withCall(async () => expect(run(page([1]))).toEqual([168]));
});
test('mandatory escaped overhead reduces the pool', () =>
  withCall(async () => {
    const state = page([1]);
    state.payload.queries[0].query = '"'.repeat(500);
    const n = run(state)[0];
    expect(n).toBeLessThan(3200);
    expect(n).toBeGreaterThan(0);
    expect(scope().budget.used.resultTextBytes).toBeLessThanOrEqual(8000);
    expect(scope().budget.used.resultTextBytes).toBeGreaterThan(7998);
  }));
test('failed inspection never enters selection', () =>
  withCall(async () => {
    const set = jest.fn();
    allocate({ payload: null, sources: [record('s1', 'inspection_failed')] }, [
      [{ sourceId: 's1', score: 1, text: 'withheld', set }],
    ]);
    expect(set).not.toHaveBeenCalled();
  }));
test('duplicate titles and snippets count even without enrichment', () => {
  const item = { sourceId: 's1', link: 'https://example.org/', title: 'abc', snippet: 'defgh' };
  expect(
    evidence({ queries: [{ query: 'q', result: { provider: 'google', items: [item, item] } }] })
  ).toEqual({ peak: 14, tokens: 14 });
});
test('coexisting method coverage and delivery conditions survive both channels', async () => {
  const env = process.env;
  process.env = {
    ...env,
    INPUT_CLASSIFICATION: 'public',
    DEPLOYMENT_CLASSIFICATION: 'public',
    DOCUMENT_CLASSIFICATION: 'public',
    ALLOW_RETENTION: 'true',
  };
  clearEnvironmentCache();
  try {
    await withCall(async () => {
      const state = page([1], 4);
      const plan: Plan = {
        payload: state.payload,
        sources: [record('s1'), record('s2', 'classification_deferred')],
        truncated: true,

        retrieval: {
          method: 'hybrid',
          semanticCoverage: 'partial',
          lexicalCoverage: 'complete',
          totalChunks: 186,
          embeddedChunks: 30,
        },
      };
      state.retrieval = plan.retrieval!;
      const position = [{ index: 0, offset: 2 }];
      plan.cursor = issue(state, position, 'A');
      expect(plan.cursor).toBeDefined();
      state.payload.queries[0].results[0].text = 'aa';
      const result = publish(plan);
      const body = JSON.parse(result.content[0].text);
      expect(body).toEqual(result.structuredContent);
      expect(resume(body.delivery.cursor, 'A').position).toEqual(position);
      expect(body.retrieval).toEqual(plan.retrieval);
      expect(body.delivery.conditions).toEqual(
        expect.arrayContaining(['more_available', 'withheld', 'semantic_coverage_partial'])
      );
    });
  } finally {
    process.env = env;
    clearEnvironmentCache();
  }
});
test('image bytes count only against the serialized limit', () =>
  withCall(async () => {
    const jpeg = Buffer.alloc(12000).toString('base64');
    const result = tryPublish(
      {
        sources: [record('s1')],
        payload: {
          sourceId: 's1',
          url: 'https://example.org',
          capture: 'viewport',
          width: 320,
          height: 240,
          bytes: 12000,
          truncated: false,
          warnings: [],
        },
      },
      jpeg
    )!;
    expect(result).toBeDefined();
    expect(scope().budget.used.resultBytes).toBe(Buffer.byteLength(JSON.stringify(result)));
    expect(scope().budget.used.resultTextBytes).toBe(scope().budget.used.resultBytes - jpeg.length);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  }));
test('a provider link alone can exceed the source ceiling', () =>
  withCall(async () => {
    const item = {
      sourceId: 's1',
      link: 'https://example.org/' + 'a'.repeat(3181),
      title: 'abc',
      snippet: 'defghi',
    };
    const plan: Plan = {
      sources: [record('s1')],
      payload: {
        queries: [{ query: 'q', result: { provider: 'google', items: [item] } }],
      },
    };
    expect(evidence(plan.payload)).toEqual({ tokens: 803, peak: 803 });
    expect(tryPublish(plan)).toBeUndefined();
  }));
test('literal match and context outrank the optional title', async () => {
  process.env.MAX_EVIDENCE_TOKENS = '3';
  clearEnvironmentCache();
  await withCall(async () => {
    const matches = [{ sourceId: 's1', text: 'hit', context: 'a hit', offset: 2, sectionPath: [] }];
    const result = findPage({
      url: 'https://example.org/',
      sourceId: 's1',
      title: 't'.repeat(12),
      matches,
      totalMatches: 1,
      truncated: false,
    });
    expect(result.structuredContent.payload).toMatchObject({ title: null, matches });
    expect(result.structuredContent.delivery.outcome).toBe('truncated');
  });
});
