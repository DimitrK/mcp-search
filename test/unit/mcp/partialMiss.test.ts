import '../../fixtures/publicDeployment';
import { clearEnvironmentCache } from '../../../src/config/environment';
import { effectiveLimits, withCall } from '../../../src/core/security/budget';
import { beginRead, type PageState } from '../../../src/core/security/continuations';
import { item, Result } from '../../../src/mcp/results/contract';
import { findPage, readPage } from '../../../src/mcp/results/pages';

const url = 'https://example.test/article';
const note = 'semantic_coverage_partial';
const original = process.env;
afterEach(() => {
  process.env = original;
  clearEnvironmentCache();
});

test.each([768, 2000])('partial miss note requires partial coverage at %i tokens', async limit => {
  process.env = { ...original, MAX_RESPONSE_TOKENS: String(limit) };
  clearEnvironmentCache();
  await withCall(async () => {
    expect(effectiveLimits().resultTokens).toBe(limit);
    const state: PageState = {
      generation: beginRead(url),
      hash: 'fixture',
      input: { url, query: 'absent', maxResults: 1, forceRefresh: false, includeMetadata: false },
      payload: {
        sourceId: 's1',
        url,
        title: null,
        lastCrawled: '2026-01-01T00:00:00.000Z',
        queries: [
          { query: 'absent', outcome: 'not_attempted', method: 'hybrid', results: [], note },
        ],
        note,
      },
      retrieval: {
        method: 'hybrid',
        lexicalCoverage: 'complete',
        semanticCoverage: 'partial',
        embeddedChunks: 1,
        totalChunks: 2,
      },
    };
    const complete = {
      ...state.retrieval,
      semanticCoverage: 'complete' as const,
      embeddedChunks: 2,
    };
    expect(() => readPage({ ...state, retrieval: complete }, 'direct')).toThrow('invalid_result');
    const none = {
      ...state.retrieval,
      semanticCoverage: 'failed' as const,
      embeddedChunks: 0,
    };
    expect(() => readPage({ ...state, retrieval: none }, 'direct')).toThrow('invalid_result');
    for (const embeddedChunks of [0, 2]) {
      const retrieval = { ...state.retrieval, embeddedChunks };
      expect(() => readPage({ ...state, retrieval }, 'direct')).toThrow('invalid_result');
    }
    const published = readPage(state, 'direct');
    const body = published.structuredContent;
    expect(JSON.parse(published.content[0].text)).toEqual(body);
    expect(Buffer.byteLength(JSON.stringify(published))).toBeLessThanOrEqual(4 * limit);
    expect(Result.safeParse(body).success).toBe(true);
    expect(body.payload).toMatchObject({ queries: state.payload.queries });
    expect(body.delivery.conditions).toContain(note);
    expect(body.delivery.conditions).not.toContain('no_relevant_content');
    expect(Result.safeParse({ ...body, retrieval: complete }).success).toBe(false);
    expect(Result.safeParse({ ...body, retrieval: none }).success).toBe(false);
    expect(Result.safeParse({ ...body, retrieval: undefined }).success).toBe(false);
    const link = { sourceId: 's1', link: url, title: 'Page', snippet: 'Summary' };
    const enriched = (coverage: typeof state.retrieval) =>
      item.safeParse({
        ...link,
        retrieval: { ...coverage, outcome: 'not_attempted', note },
      }).success;
    expect(enriched(state.retrieval)).toBe(true);
    expect(enriched(none)).toBe(false);
    expect(enriched(complete)).toBe(false);
    expect(enriched({ ...state.retrieval, embeddedChunks: 0 })).toBe(false);
    const miss = state.payload.queries[0];
    const lexical = {
      ...miss,
      method: 'lexical' as const,
      warnings: ['embedding_unavailable' as const],
    };
    const payload = { ...state.payload, queries: [lexical] };
    expect(Result.safeParse({ ...body, payload }).success).toBe(true);
    expect(Result.safeParse({ ...body, payload, retrieval: complete }).success).toBe(false);
    for (const outcome of ['no_match', 'hybrid_match']) {
      const invalid = { ...state.payload, queries: [{ ...miss, outcome }] };
      expect(Result.safeParse({ ...body, payload: invalid }).success).toBe(false);
    }
  });
});

test.each([768, 2000])('independent and conflicting coverage notes at %i tokens', async limit => {
  process.env = { ...original, MAX_RESPONSE_TOKENS: String(limit) };
  clearEnvironmentCache();
  await withCall(async () => {
    expect(effectiveLimits().resultTokens).toBe(limit);
    const miss: PageState['payload']['queries'][number] = {
      query: 'absent',
      method: 'hybrid',
      outcome: 'not_attempted',
      note,
      results: [],
    };
    const hit = {
      query: 'needle',
      method: 'lexical' as const,
      outcome: 'lexical_match' as const,
      results: [{ sourceId: 's1', id: 'one', text: 'needle' }],
    };
    const definitive = { ...miss, outcome: 'no_match' as const, note: 'no_match' as const };
    const publish = (
      embeddedChunks: number,
      query: PageState['payload']['queries'][number],
      pageNote?: string
    ) =>
      readPage(
        {
          generation: beginRead(url),
          hash: 'fixture',
          input: {
            url,
            query: query.query,
            maxResults: 1,
            forceRefresh: false,
            includeMetadata: false,
          },
          payload: {
            sourceId: 's1',
            url,
            title: null,
            lastCrawled: '2026-01-01T00:00:00.000Z',
            queries: [query],
            note: pageNote,
          },
          retrieval: {
            method: 'hybrid',
            lexicalCoverage: 'complete',
            semanticCoverage: (['failed', 'partial', 'complete'] as const)[embeddedChunks],
            embeddedChunks,
            totalChunks: 2,
          },
        },
        'direct'
      );

    for (const [query, pageNote] of [
      [hit, note],
      [hit, 'Raw fallback. ' + note],
      [miss, undefined],
    ] as const) {
      for (const count of [0, 2]) {
        expect(() => publish(count, query, pageNote)).toThrow('invalid_result');
      }
      const result = publish(1, query, pageNote);
      const body = result.structuredContent;
      expect(JSON.parse(result.content[0].text)).toEqual(body);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(4 * limit);
      expect(body.payload).toMatchObject({ queries: [query] });
      expect(body.payload).toHaveProperty('note', pageNote);
      expect(body.delivery.conditions).toContain(note);
      expect(Result.safeParse({ ...body, retrieval: undefined }).success).toBe(false);
      for (const embeddedChunks of [0, 2]) {
        const retrieval = { ...body.retrieval, embeddedChunks };
        expect(Result.safeParse({ ...body, retrieval }).success).toBe(false);
      }
    }

    expect(() => publish(2, definitive, 'no_relevant_content')).not.toThrow();
    for (const count of [0, 1, 2]) {
      expect(() => publish(count, definitive, note)).toThrow('invalid_result');
      expect(() => publish(count, miss, 'no_relevant_content')).toThrow('invalid_result');
      expect(() => publish(count, miss, 'semantic_coverage_complete')).toThrow('invalid_result');
    }
    expect(() => publish(1, definitive)).toThrow('invalid_result');
    expect(() => publish(1, hit, 'semantic_coverage_complete')).toThrow('invalid_result');
    expect(() => publish(1, hit, note + '. no_relevant_content')).toThrow('invalid_result');

    const link = { sourceId: 's1', link: url, title: 'Page', snippet: 'Summary' };
    const retrieval = {
      ...publish(1, hit, note).structuredContent.retrieval,
      outcome: 'no_match',
      note: 'no_match',
    };
    expect(item.safeParse({ ...link, retrieval }).success).toBe(false);
    expect(() =>
      findPage({
        sourceId: 's1',
        url,
        title: null,
        matches: [],
        totalMatches: 0,
        truncated: false,
        note,
      })
    ).toThrow('invalid_result');
  });
});

test('zero vectors cannot substantiate partial retrieval or its delivery condition on a hit', async () => {
  await withCall(async () => {
    const retrieval = {
      method: 'lexical' as const,
      lexicalCoverage: 'complete' as const,
      semanticCoverage: 'failed' as const,
      totalChunks: 24,
      embeddedChunks: 0,
    };
    const body = readPage(
      {
        generation: beginRead(url),
        hash: 'fixture',
        input: { url, query: 'needle', maxResults: 1, forceRefresh: false, includeMetadata: false },
        payload: {
          sourceId: 's1',
          url,
          title: null,
          lastCrawled: '2026-01-01T00:00:00Z',
          queries: [
            {
              query: 'needle',
              method: 'lexical',
              outcome: 'lexical_match',
              results: [{ sourceId: 's1', id: 'one', text: 'needle' }],
            },
          ],
        },
        retrieval,
      },
      'direct'
    ).structuredContent;
    expect(Result.safeParse(body).success).toBe(true);
    const partial = { ...retrieval, semanticCoverage: 'partial' };
    expect(Result.safeParse({ ...body, retrieval: partial }).success).toBe(false);
    expect(
      Result.safeParse({ ...body, delivery: { ...body.delivery, conditions: [note] } }).success
    ).toBe(false);
    expect(
      item.safeParse({
        sourceId: 's1',
        link: url,
        title: 'Page',
        snippet: 'Summary',
        retrieval: { ...partial, outcome: 'lexical_match' },
      }).success
    ).toBe(false);
  });
});
