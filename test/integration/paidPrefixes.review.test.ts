import '../fixtures/publicDeployment';
import { clearEnvironmentCache } from '../../src/config/environment';
import { toToolError } from '../../src/core/errors';
import { Settlement, withCall } from '../../src/core/security/budget';
import { beginRead, type PageState } from '../../src/core/security/continuations';
import { read, Result } from '../../src/mcp/results/contract';
import { pageRecord } from '../../src/mcp/results/envelope';
import { readPage } from '../../src/mcp/results/pages';
import { failure, publish, type Published } from '../../src/mcp/results/publish';

const original = process.env;
const settings = [768, 2000].flatMap(resultTokens =>
  [false, true].map(isReversed => ({ resultTokens, isReversed }))
);
const size = (obj: unknown): number => Buffer.byteLength(JSON.stringify(obj));
const sourceId = 's1';
type Mode = 'healthy' | 'miss' | 'idle' | 'failed' | 'unavailable';
type Fixture = keyof typeof lengths;
const lengths = {
  cosine: [100, 100, 100, 100],
  paid: [19, 19, 100, 100],
  warning: [33, 33, 33, 33],
  prefix: [100, 100, 100, 100],
  switch: [20, 20, 100, 100],
};

// Outcomes within a test share one URL. Keep the serialized width fixed
// while giving every test its own continuation generation.
let caseNumber = 0;
beforeEach(() => {
  caseNumber++;
  process.env = { ...original, ALLOW_RETENTION: 'true' };
  clearEnvironmentCache();
});

afterEach(() => {
  process.env = original;
  clearEnvironmentCache();
});

describe.each(settings)(
  'paid prefixes at $resultTokens, reversed=$isReversed',
  ({ resultTokens, isReversed }) => {
    const run = <T>(fn: () => T): Promise<T> =>
      withCall(async () => fn(), undefined, { resultTokens });

    async function fixture(kind: Fixture, mode: Mode, varied = 3): Promise<PageState> {
      const isWide = resultTokens === 2000;
      const pad = isWide ? ' ' + 'q'.repeat(kind === 'paid' ? 599 : 615) : '';
      const keys = ['JASMINE', 'bay', 'elm', 'oak'].map(k => k + pad);
      const query = isReversed ? [...keys].reverse() : [...keys];
      const ownerRanks = await run(() => new Settlement(query).owners.map(o => o!.allowance!.rank));
      expect(ownerRanks).toEqual(query.map(q => keys.indexOf(q)));
      const url =
        'https://example.net/garde' +
        caseNumber.toString(16).padStart(2, '0') +
        (kind === 'prefix' || kind === 'switch' ? 'u'.repeat(8) : '');
      const state: PageState = {
        generation: beginRead(url),
        ownerRanks,
        hash: kind,
        input: { url, query, maxResults: 8, includeMetadata: false, forceRefresh: false },
        retrieval: { method: 'hybrid', lexicalCoverage: 'complete', semanticCoverage: 'complete' },
        payload: {
          sourceId,
          url,
          title: null,
          lastCrawled: '2026-09-11T00:00:00.000Z',
          queries: query.map((name, i) => {
            const rank = ownerRanks[i];
            const role = (rank + 3 - varied) % 4;
            const isSemantic = role === 3 || (kind === 'warning' && role === 2);
            const id = String(rank).repeat(kind === 'paid' && !isWide ? 16 : 32);
            const score =
              kind === 'cosine' || (role === 1 && (kind === 'prefix' || kind === 'warning'))
                ? 0.7071067811865475
                : 1;
            const text = 'x'.repeat(lengths[kind][role]);
            return {
              query: name,
              method: isSemantic ? 'semantic' : 'hybrid',
              outcome: isSemantic ? 'semantic_match' : 'hybrid_match',
              results: [{ sourceId, id, score, text }],
            };
          }),
        },
      };
      if (mode === 'healthy') return state;
      const index = ownerRanks.indexOf(varied);
      const rows = state.payload.queries;
      const name = query[index];
      if (mode === 'idle') {
        rows[index] = {
          query: name,
          results: [],
          outcome: 'not_attempted',
          note: 'limit_exceeded',
        };
      } else if (mode === 'miss') {
        rows[index] = {
          query: name,
          results: [],
          method: 'hybrid',
          outcome: 'no_match',
          note: 'no_match',
        };
      } else {
        rows[index] = {
          query: name,
          results: [],
          method: 'lexical',
          warnings: ['embedding_unavailable'],
          outcome: mode === 'failed' ? 'no_match' : 'not_attempted',
          note: mode === 'failed' ? 'no_match' : 'embedding_unavailable',
        };
        state.payload.warnings = ['embedding_unavailable'];
        state.payload.note = 'Semantic search unavailable for some queries';
        state.retrieval.semanticCoverage = 'failed';
        state.retrieval.error = toToolError(null, { code: 'embedding_unavailable' });
      }
      return state;
    }

    function check(reply: Published): void {
      const body = JSON.parse(reply.content[0].text);
      Result.parse(body);
      expect(body).toEqual(reply.structuredContent);
      expect(size(reply)).toBeLessThanOrEqual(4 * resultTokens);
    }

    async function witness(
      state: PageState,
      widths: number[],
      scores: number[],
      bytes: number,
      varied = 3
    ): Promise<void> {
      const { payload, retrieval } = structuredClone(state);
      delete payload.note;
      delete retrieval.error;
      for (const [i, row] of payload.queries.entries()) {
        const role = (state.ownerRanks![i]! + 3 - varied) % 4;
        if (!row.results.length) continue;
        if (!widths[role]) {
          row.results = [];
          row.note = 'truncated';
        } else {
          row.results[0].text = row.results[0].text.slice(0, widths[role]);
          if (!scores.includes(role)) delete row.results[0].score;
        }
      }
      const accepted = await run(() =>
        publish({ payload, retrieval, sources: [pageRecord()], truncated: true })
      );
      check(accepted);
      expect(size(accepted)).toBe(bytes);
    }

    async function actual(state: PageState, varied = 3) {
      const saved = structuredClone(state);
      const reply = await run(() => readPage(state, 'direct')).catch(e => run(() => failure(e)));
      check(reply);
      expect(state).toEqual(saved);
      const body = reply.structuredContent;
      expect(body.error).toBeUndefined();
      const payload = read.parse(body.payload);
      expect(body.retrieval?.semanticCoverage).toBe(state.retrieval.semanticCoverage);
      expect(payload.warnings).toEqual(state.payload.warnings);
      const rows = [0, 1, 2, 3].map(role => {
        const i = state.ownerRanks!.indexOf((role + varied + 1) % 4);
        const row = payload.queries[i];
        expect(row.outcome).toBe(state.payload.queries[i].outcome);
        expect(row.warnings).toEqual(state.payload.queries[i].warnings);
        return row;
      });
      return {
        bytes: size(reply),
        cursor: body.delivery.cursor,
        error: body.retrieval?.error,
        note: payload.note,
        scores: rows.flatMap((q, r) => (q.results[0]?.score !== undefined ? [r] : [])),
        rows,
        widths: rows.map(q => q.results.reduce((n, c) => n + Buffer.byteLength(c.text), 0)),
      };
    }

    test.each([0, 1, 2, 3])(
      'the cursor cannot shrink paid terminals when rank %i goes idle',
      async varied => {
        const measured = [];
        for (const mode of ['healthy', 'miss', 'idle', 'failed'] as const) {
          const state = await fixture('paid', mode, varied);
          if (mode === 'idle')
            await witness(state, [19, 19, 22, 0], [], resultTokens === 768 ? 2824 : 7720, varied);
          measured.push((await actual(state, varied)).widths.slice(0, 3));
        }
        expect(measured[0]).toEqual([19, 19, 22]);
        expect(measured.slice(1)).toEqual([measured[0], measured[0], measured[0]]);
      }
    );

    test('a continuation with no more evidence can finish after dropping optional detail', async () => {
      const state = await fixture('warning', 'failed');
      const third = state.payload.queries[state.ownerRanks!.indexOf(2)];
      third.method = 'hybrid';
      third.outcome = 'hybrid_match';
      state.continuation = structuredClone(state.payload.queries);
      const { widths, cursor, bytes, scores } = await actual(state);
      expect(widths).toEqual([33, 33, 33, 0]);
      expect(cursor).toBeUndefined();
      expect(scores).toEqual([0, 2]);
      expect(bytes).toBe(resultTokens * 4 - 8);
    });

    test('a mandatory warning cannot turn affordable paid rows into a refusal', async () => {
      const state = await fixture('paid', 'unavailable');
      await witness(state, [19, 19, 22, 0], [], resultTokens === 768 ? 3032 : 7928);
      expect((await actual(state)).widths.slice(0, 3)).toEqual([19, 19, 22]);
    });

    test('a failed sibling cannot shorten the last of three wide-score prefixes', async () => {
      for (const mode of ['healthy', 'miss', 'idle', 'failed'] as const) {
        const { widths } = await actual(await fixture('cosine', mode));
        expect(widths.slice(0, 3)).toEqual([16, 16, 16]);
      }
    });

    test.each([true, false])(
      'the unchanged tight owner keeps its prefix when the idle outcome changes, retention=%s',
      async isEnabled => {
        process.env.ALLOW_RETENTION = String(isEnabled);
        clearEnvironmentCache();
        const measured = [];
        for (const mode of ['healthy', 'miss', 'idle', 'failed'] as const) {
          const state = await fixture('switch', mode);
          if (mode === 'failed') await witness(state, [20, 20, 2, 0], [], resultTokens * 4);
          measured.push((await actual(state)).widths.slice(0, 3));
        }
        expect(measured[0]).toEqual([20, 20, 2]);
        expect(measured.slice(1)).toEqual([measured[0], measured[0], measured[0]]);
      }
    );

    test.each([1, 0.7071067811865475])(
      'drop repeated errors, then page notes, before a score of %s',
      async score => {
        const state = await fixture('warning', 'failed');
        state.payload.note = 'x';
        state.payload.queries[state.ownerRanks!.indexOf(1)].results[0].score = score;
        const { rows, scores, note, error } = await actual(state);
        expect(rows[2].note).toBe('truncated');
        expect(error).toBeUndefined();
        expect(note).toBeUndefined();
        expect(scores).toEqual(score === 1 ? [0, 1] : [0]);
      }
    );

    test('a page note survives when removing the repeated error suffices', async () => {
      const state = await fixture('warning', 'failed');
      state.payload.note = 'x';
      delete state.payload.queries[state.ownerRanks!.indexOf(1)].results[0].score;
      const { rows, scores, note, error } = await actual(state);
      expect(rows[2].note).toBe('truncated');
      expect(error).toBeUndefined();
      expect(note).toBe('x');
      expect(scores).toEqual([0]);
    });

    test('an omitted semantic match keeps its own explanation beside a failed miss', async () => {
      const state = await fixture('warning', 'failed');
      await witness(state, [33, 33, 0, 0], [0], resultTokens * 4 - 42);
      const { widths, rows, cursor, error, note, bytes, scores } = await actual(state);
      expect(cursor).toBeUndefined();
      expect(error).toBeUndefined();
      expect(note).toBeUndefined();
      expect(widths).toEqual([33, 33, 0, 0]);
      expect(scores).toEqual([0]);
      expect(bytes).toBe(resultTokens * 4 - 42);
      expect(rows[2].note).toBe('truncated');
    });

    test('dropping a score does not cap a funded prefix at one scalar', async () => {
      const state = await fixture('prefix', 'healthy');
      await witness(state, [4, 2, 4, 2], [0, 1], resultTokens * 4 - 14);
      await witness(state, [4, 15, 4, 11], [0, 2], resultTokens * 4 - 4);
      const { widths, scores, bytes } = await actual(state);
      expect(widths).toEqual([4, 15, 4, 11]);
      expect(scores).toEqual([0, 2]);
      expect(bytes).toBe(resultTokens * 4 - 4);
      for (const [i, lower] of [4, 2, 4, 2].entries())
        expect(widths[i]).toBeGreaterThanOrEqual(lower);
    });
  }
);
