import '../../fixtures/publicDeployment';
import { readPage } from '../../../src/mcp/results/pages';
import { withCall, scope } from '../../../src/core/security/budget';
import { clearEnvironmentCache } from '../../../src/config/environment';
import {
  beginRead,
  issue,
  issuedForRead,
  resume,
  invalidateContinuations,
  sessionFor,
  type PageState,
} from '../../../src/core/security/continuations';
const state: PageState = {
  generation: 0,
  input: {
    url: 'https://example.com/doc?private=SECRET',
    query: 'sensitive',
    forceRefresh: false,
    maxResults: 2,
    includeMetadata: false,
  },
  hash: 'version-1',
  retrieval: { method: 'lexical', semanticCoverage: 'not_run', lexicalCoverage: 'complete' },
  payload: {
    url: 'https://example.com/doc?private=SECRET',
    sourceId: 's1',
    title: null,
    lastCrawled: '2026',
    queries: [
      {
        query: 'sensitive',
        outcome: 'lexical_match',
        method: 'lexical',
        results: [{ sourceId: 's1', id: '1', text: 'PRIVATE DATA' }],
      },
    ],
  },
};
const pos = [{ index: 0, offset: 2 }];
beforeEach(() => {
  state.generation = beginRead(state.input.url);
});
afterEach(() => {
  invalidateContinuations();
  jest.restoreAllMocks();
  clearEnvironmentCache();
});
test('opaque handle reconstructs only the original session state', () =>
  withCall(async () => {
    const key = issue(state, pos, 'A')!;
    expect(Buffer.from(key, 'base64url')).toHaveLength(32);
    expect(resume(key, 'A')).toEqual({ state, position: pos });
    expect(() => resume(key, 'B')).toThrow('cursor_revoked');
  }));
test('stdio transport replacement rotates session', () => {
  const transport = {};
  expect(sessionFor(transport)).toBe(sessionFor(transport));
  expect(sessionFor({})).not.toBe(sessionFor(transport));
});
test('a different position needs its own authenticator', () =>
  withCall(async () => {
    const key = issue(state, pos, 'A')!;
    expect(issue(state, [{ index: 0, offset: 3 }], 'A', key)).not.toBe(key);
  }));
test('revocation survives restoration of identical settings', () =>
  withCall(async () => {
    const key = issue(state, pos, 'A')!;
    return key;
  }).then(key => {
    clearEnvironmentCache();
    return withCall(async () => expect(() => resume(key, 'A')).toThrow('cursor_revoked'));
  }));
test('a different document cannot invalidate this handle', () =>
  withCall(async () => {
    const key = issue(state, pos, 'A')!;
    invalidateContinuations('https://example.com/other', 'version-2');
    expect(() => resume(key, 'A')).not.toThrow();
  }));
test('unchanged content remains eligible on refresh', () =>
  withCall(async () => {
    const key = issue(state, pos, 'A')!;
    invalidateContinuations(state.input.url, state.hash);
    expect(() => resume(key, 'A')).not.toThrow();
  }));
test('refresh rejects superseded content of the same normalized document', () =>
  withCall(async () => {
    const key = issue(state, pos, 'A')!;
    invalidateContinuations(state.input.url + '#fragment', 'version-2');
    expect(() => resume(key, 'A')).toThrow('cursor_stale');
  }));
test('purge or quarantine revokes even if content hash is unchanged', () =>
  withCall(async () => {
    const key = issue(state, pos, 'A')!;
    invalidateContinuations(state.input.url);
    expect(() => resume(key, 'A')).toThrow('cursor_revoked');
  }));
test('replay checks the generation even when a matching snapshot survives invalidation', () =>
  withCall(async () => {
    const key = issue(state, pos, 'A')!;
    expect(resume(key, 'A').state).toEqual(state);
    // Retire all generations but retain entries with this exact replacement hash.
    invalidateContinuations(undefined, state.hash);
    expect(beginRead(state.input.url)).not.toBe(state.generation);
    expect(issuedForRead(key, state.input.url)).toBe(true);
    expect(() => resume(key, 'A')).toThrow('cursor_revoked');
  }));
test('expiry is absolute even across replays', () =>
  withCall(async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(100);
    const key = issue(state, pos, 'A')!;
    now.mockReturnValue(300099);
    resume(key, 'A');
    now.mockReturnValue(300100);
    expect(() => resume(key, 'A')).toThrow('cursor_stale');
  }));
test('replay charges work each time', () =>
  withCall(async () => {
    const key = issue(state, pos, 'A')!;
    resume(key, 'A');
    const first = scope().budget.used.textBytes;
    expect(first).toBeGreaterThan(0);
    resume(key, 'A');
    expect(scope().budget.used.textBytes).toBe(2 * first);
    expect(scope().budget.used.chunks).toBe(2);
  }));
test('scope handle quota', () =>
  withCall(async () => {
    for (let i = 0; i < 256; i++) expect(issue(state, pos, 'A')).toBeDefined();
    expect(issue(state, pos, 'A')).toBeUndefined();
    expect(issue(state, pos, 'B')).toBeDefined();
  }));
test('global handle quota', () =>
  withCall(async () => {
    for (let i = 0; i < 1024; i++) expect(issue(state, pos, String(i % 8))).toBeDefined();
    expect(issue(state, pos, 'new')).toBeUndefined();
  }));
test('retention permission is necessary at issuance', async () => {
  process.env.ALLOW_RETENTION = 'false';
  clearEnvironmentCache();
  try {
    await withCall(async () => expect(issue(state, pos, 'A')).toBeUndefined());
  } finally {
    process.env.ALLOW_RETENTION = 'true';
  }
});
test('per-scope byte quota is independent of handle count', () =>
  withCall(async () => {
    const large = structuredClone(state);
    large.payload.queries[0].results[0].text = 'x'.repeat(9 * 1024 * 1024);
    expect(issue(large, pos, 'A')).toBeDefined();
    expect(issue(large, pos, 'A')).toBeUndefined();
    expect(issue(large, pos, 'B')).toBeDefined();
  }));
test('global byte quota across scopes', () =>
  withCall(async () => {
    const large = structuredClone(state);
    large.payload.queries[0].results[0].text = 'x'.repeat(11 * 1024 * 1024);
    expect(issue(large, pos, 'A')).toBeDefined();
    expect(issue(large, pos, 'B')).toBeDefined();
    expect(issue(large, pos, 'C')).toBeUndefined();
  }));
test('two distinct chunks cannot be issued against a one-chunk replay limit', () =>
  withCall(
    async () => {
      const two = structuredClone(state);
      two.payload.queries[0].results.push({ sourceId: 's1', id: '2', text: 'different' });
      expect(issue(two, pos, 'A')).toBeUndefined();
    },
    undefined,
    { chunks: 1 }
  ));
test('UTF-8 reconstruction work governs both issuance and replay', async () => {
  const latin = structuredClone(state);
  latin.payload.queries[0].results[0].text = 'é'.repeat(10000);
  const key = await withCall(async () => issue(latin, pos, 'A')!, undefined, { textBytes: 20000 });
  expect(key).toBeDefined();
  await withCall(
    async () => {
      expect(issue(latin, pos, 'B')).toBeUndefined();
      expect(() => resume(key, 'A')).toThrow('limit_exceeded');
    },
    undefined,
    { textBytes: 10336 }
  );
  await withCall(async () => {
    resume(key, 'A');
    expect(scope().budget.used.textBytes).toBe(20000);
  });
});
test('purge releases the full handle quota immediately', () =>
  withCall(async () => {
    for (let i = 0; i < 256; i++) expect(issue(state, pos, 'A')).toBeDefined();
    invalidateContinuations(state.input.url);
    const fresh = { ...state, generation: beginRead(state.input.url) };
    expect(issue(state, pos, 'A')).toBeUndefined();
    expect(issue(fresh, pos, 'A')).toBeDefined();
  }));

test('I1b closure #35 an affordable first scalar makes progress and yields a cursor', () =>
  withCall(
    async () => {
      const fixture = structuredClone(state);
      fixture.payload.queries[0].results[0].text = '🍏abc';
      const out = readPage(fixture, 'A');
      const body = JSON.parse(out.content[0].text);
      expect(body).toEqual(out.structuredContent);
      expect(body.delivery.outcome).toBe('truncated');
      expect(body.payload.queries[0].results).toMatchObject([{ text: '🍏' }]);
      expect(resume(body.delivery.cursor, 'A').position).toEqual([{ index: 0, offset: 2 }]);
    },
    undefined,
    { evidenceTokens: 1 }
  ));

describe('I1b generated pages', () => {
  test.each(
    ['x', 'π', '界', '🍏'].flatMap(s =>
      [1, 2, 3, 4, 5, 6].flatMap(n => [0, 4].map(offset => [s, n, offset] as const))
    )
  )('#35 %s before %i extra bytes from offset %i', async (s, n, offset) => {
    const fixture = structuredClone(state);
    const prefix = 'x'.repeat(4 - Buffer.byteLength(s)) + s;
    const text = 'p'.repeat(offset) + prefix + 'z'.repeat(n);
    fixture.payload.queries[0].results[0].text = text;
    let position = [{ index: 0, offset }];
    let cursor: string | undefined;
    let seen = text.slice(0, offset);
    while (seen !== text) {
      const previous = seen.length;
      await withCall(
        async () => {
          const out = readPage(fixture, 'A', position, cursor);
          const body = JSON.parse(out.content[0].text);
          expect(body).toEqual(out.structuredContent);
          const returned = body.payload.queries[0].results[0]?.text;
          expect(returned).toBe(previous === offset ? prefix : text.slice(previous, previous + 4));
          seen += returned;
          cursor = body.delivery.cursor;
          if (seen === text) expect(cursor).toBeUndefined();
          else {
            expect(cursor).toBeDefined();
            position = resume(cursor!, 'A').position;
            expect(position[0].offset).toBeGreaterThan(previous);
            expect(position).toEqual([{ index: 0, offset: seen.length }]);
          }
        },
        undefined,
        { evidenceTokens: 1 }
      );
    }
  });

  test.each([0, 2])('#35 no text cannot issue a stationary cursor at %i', offset =>
    withCall(async () => {
      const fixture = structuredClone(state);
      fixture.payload.queries[0].results[0].id = 'a'.repeat(5000);
      const out = readPage(fixture, 'A', [{ index: 0, offset }]);
      expect(out.structuredContent.payload).toMatchObject({ queries: [{ results: [] }] });
      expect(out.structuredContent.delivery.cursor).toBeUndefined();
    })
  );
});

describe('I1b closure follow-up', () => {
  function pageWithQuery(queryBytes: number, text: string): PageState {
    const fixture = structuredClone(state);
    fixture.input.query = fixture.payload.queries[0].query = 'q'.repeat(queryBytes);
    fixture.payload.queries[0].results[0] = { sourceId: 's1', id: 'a'.repeat(64), text };
    return fixture;
  }
  test('a terminal page requires no space for an additional cursor', () =>
    withCall(
      async () => {
        // Outcome and method cost 98 bytes across the two copies (49 query characters).
        const fixture = pageWithQuery(479 - 49, 'a🍏');
        const out = readPage(fixture, 'A');
        expect(out.structuredContent.payload).toMatchObject({
          queries: [{ results: [{ text: 'a' }] }],
        });
        const cursor = out.structuredContent.delivery.cursor;
        expect(cursor).toBeDefined();
        const saved = resume(cursor!, 'A');
        expect(saved.position).toEqual([{ index: 0, offset: 1 }]);
        const last = readPage(saved.state, 'A', saved.position, cursor);
        expect(last.structuredContent.payload).toMatchObject({
          queries: [{ results: [{ text: '🍏' }] }],
        });
        expect(last.structuredContent.delivery.cursor).toBeUndefined();
      },
      undefined,
      { evidenceTokens: 1, resultTokens: 768 }
    ));
  test('dropping an optional title leaves room for the only scalar', () =>
    withCall(
      async () => {
        const fixture = pageWithQuery(500, '🍏');
        fixture.payload.title = 'T';
        const out = readPage(fixture, 'A');
        expect(out.structuredContent.payload).toMatchObject({
          title: null,
          queries: [{ results: [{ text: '🍏' }] }],
        });
        expect(out.structuredContent.delivery.cursor).toBeUndefined();
      },
      undefined,
      { evidenceTokens: 1, resultTokens: 768 }
    ));
  test('an empty chunk before a paged prefix still permits progress', () =>
    withCall(
      async () => {
        const fixture = pageWithQuery(10, '🍏abc');
        fixture.payload.queries[0].results.unshift({ sourceId: 's1', id: '0', text: '' });
        const out = readPage(fixture, 'A');
        const payload = out.structuredContent.payload as PageState['payload'];
        expect(payload.queries[0].results.map(c => c.text).join('')).toBe('🍏');
        expect(resume(out.structuredContent.delivery.cursor!, 'A').position).toEqual([
          { index: 1, offset: 2 },
        ]);
      },
      undefined,
      { evidenceTokens: 1 }
    ));
  test('a sparse result retains its original chunk index across replay', () =>
    withCall(
      async () => {
        const fixture = pageWithQuery(10, '🍏abc');
        const results = fixture.payload.queries[0].results;
        results[2] = results[0];
        delete results[0];
        const out = readPage(fixture, 'A');
        const cursor = out.structuredContent.delivery.cursor!;
        const saved = resume(cursor, 'A');
        expect(saved.position).toEqual([{ index: 2, offset: 2 }]);
        const last = readPage(saved.state, 'A', saved.position, cursor);
        expect(last.structuredContent.payload).toMatchObject({
          queries: [{ results: [{ text: 'abc' }] }],
        });
      },
      undefined,
      { evidenceTokens: 1 }
    ));
});
