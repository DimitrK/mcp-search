import '../fixtures/publicDeployment';
import { clearEnvironmentCache } from '../../src/config/environment';
import { toToolError } from '../../src/core/errors';
import { Settlement, withCall } from '../../src/core/security/budget';
import { beginRead, type PageState } from '../../src/core/security/continuations';
import { read, Result } from '../../src/mcp/results/contract';
import { pageRecord } from '../../src/mcp/results/envelope';
import { readPage } from '../../src/mcp/results/pages';
import { failure, tryPublish, type Published } from '../../src/mcp/results/publish';

const original = process.env;
const settings = [768, 2000].flatMap(resultTokens =>
  [false, true].map(isReversed => ({ resultTokens, isReversed }))
);
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const wire = (value: unknown) => size(value) + size(JSON.stringify(value)) - 2;
const ranks = [0, 1, 2, 3];
const modes = ['hit', 'miss', 'idle', 'failed'] as const;
type Mode = (typeof modes)[number] | 'warning';
const sourceId = 's1';
let serial = 0;

afterEach(() => {
  process.env = original;
  clearEnvironmentCache();
});

describe.each(settings)(
  'owner prefixes at $resultTokens, reversed=$isReversed',
  ({ resultTokens, isReversed }) => {
    const limit = 4 * resultTokens;
    const run = <T>(fn: () => T) => withCall(async () => fn(), undefined, { resultTokens });

    async function fixture(lengths = [20, 20, 100, 100], semantic = 3, wide = -1, suffix = 8) {
      // Keep exactly the same wire balance at both ceilings, including the five-owner case.
      const keys =
        lengths.length === 5
          ? ['CAPTAIN', 'ink', 'mud', 'owl', 'sea']
          : ['JASMINE', 'bay', 'elm', 'oak'];
      const padding = (limit - 3072) / 2;
      const names = keys.map((k, r) => {
        const extra = Math.floor(padding / keys.length) + (r === 0 ? padding % keys.length : 0);
        return extra ? k + ' ' + 'q'.repeat(extra - 1) : k;
      });
      const query = isReversed ? [...names].reverse() : names;
      // Five owners exercise an already ranked snapshot beyond fresh admission.
      const ownerRanks =
        keys.length === 5
          ? query.map(q => names.indexOf(q))
          : await run(() => new Settlement(query).owners.map(o => o!.allowance!.rank));
      expect(ownerRanks).toEqual(query.map(q => names.indexOf(q)));
      const url =
        'https://example.net/role' + (++serial).toString(16).padStart(3, '0') + 'u'.repeat(suffix);
      const state: PageState = {
        generation: beginRead(url),
        ownerRanks,
        hash: 'garden',
        input: { url, query, maxResults: 8, includeMetadata: false, forceRefresh: false },
        retrieval: { method: 'hybrid', lexicalCoverage: 'complete', semanticCoverage: 'complete' },
        payload: {
          sourceId,
          url,
          title: null,
          lastCrawled: '2026-09-11T00:00:00.000Z',
          queries: query.map((name, i) => {
            const rank = ownerRanks[i];
            const score = rank === wide ? 0.7071067811865475 : 1;
            return {
              query: name,
              method: rank === semantic ? 'semantic' : 'hybrid',
              outcome: rank === semantic ? 'semantic_match' : 'hybrid_match',
              results: [
                { sourceId, id: String(rank).repeat(32), score, text: 'x'.repeat(lengths[rank]) },
              ],
            };
          }),
        },
      };
      return state;
    }

    function resolve(base: PageState, rank: number, mode: Mode) {
      const state = structuredClone(base);
      const i = state.ownerRanks!.indexOf(rank);
      const query = state.payload.queries[i].query;
      const rows = state.payload.queries;
      if (mode === 'miss') {
        rows[i] = { query, results: [], method: 'hybrid', outcome: 'no_match', note: 'no_match' };
      } else if (mode === 'idle') {
        rows[i] = { query, results: [], outcome: 'not_attempted', note: 'limit_exceeded' };
      } else if (mode !== 'hit') {
        rows[i] = {
          query,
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

    function check(reply: Published) {
      const body = Result.parse(JSON.parse(reply.content[0].text));
      expect(body).toEqual(reply.structuredContent);
      expect(size(reply)).toBeLessThanOrEqual(limit);
      return body;
    }

    async function trial(state: PageState, payload = state.payload) {
      const reply = await run(() =>
        tryPublish({
          sources: [pageRecord()],
          payload: { ...payload, note: undefined },
          retrieval: { ...state.retrieval, error: undefined },
          truncated: true,
        })
      );
      if (!reply) return;
      check(reply);
      return size(reply);
    }

    async function actual(state: PageState) {
      const saved = structuredClone(state);
      const output = await run(() => readPage(state, 'direct')).catch(e => run(() => failure(e)));
      const body = check(output);
      expect(state).toEqual(saved);
      expect(body.error).toBeUndefined();
      expect(body.delivery.cursor).toBeUndefined();
      const payload = read.parse(body.payload);
      expect(payload.warnings).toEqual(state.payload.warnings);
      expect(body.retrieval?.semanticCoverage).toBe(state.retrieval.semanticCoverage);
      const rows = payload.queries.map((_, rank) => {
        const i = state.ownerRanks!.indexOf(rank);
        const row = payload.queries[i];
        const from = state.payload.queries[i];
        expect(row.outcome).toBe(from.outcome);
        expect(row.warnings).toEqual(from.warnings);
        if (!row.results.length)
          expect(row.note).toBe(from.results.length ? 'truncated' : from.note);
        return row;
      });
      return {
        payload,
        rows,
        bytes: size(output),
        widths: rows.map(q => Buffer.byteLength(q.results[0]?.text ?? '')),
        scores: rows.flatMap((q, r) => (q.results[0]?.score === undefined ? [] : [r])),
      };
    }

    test.each([13, 14])('a whole β after %i ASCII bytes is priced in both copies', async count => {
      const state = await fixture([100, 100, 100, 100], 3, 1);
      const ascii = 'x'.repeat(count);
      const chunk = state.payload.queries[state.ownerRanks!.indexOf(1)].results[0];
      chunk.text = ascii + 'β' + 'x'.repeat(98 - count);
      const { rows, payload, scores, widths } = await actual(state);
      expect(scores).toEqual([0, 2]);
      expect(widths).toEqual([4, count === 13 ? 15 : 14, 4, 11]);
      const row = rows[1];
      expect(row.results[0].text).toBe(count === 13 ? ascii + 'β' : ascii);
      const charge = () => wire(row) - wire({ query: row.query, results: [] });
      expect(charge()).toBe(count === 13 ? 270 : 268);
      row.results[0].text += count === 13 ? 'x' : 'β';
      expect(charge()).toBe(272);
      // The publisher has room for this scalar, but the owner has only 271.
      expect(await trial(state, payload)).toBe(limit - 2);
    });

    test.each([1, 2])('two competing omission notes at URL +%i', async suffix => {
      const state = await fixture([100, 100, 100, 100, 100], -1, -1, suffix);
      const { rows, payload, scores, widths, bytes } = await actual(state);
      expect(widths).toEqual([3, 3, 3, 0, 0]);
      expect(scores).toEqual([0]);
      expect(bytes).toBe(limit - (suffix === 2 ? 0 : 2));
      for (const row of rows.slice(3)) {
        expect(row.note).toBe('truncated');
        delete row.note;
        expect(await trial(state, payload)).toBe(bytes - 42);
        row.note = 'truncated';
      }
      // Three first scalars leave 12 or 14 bytes. Shares of 4/4/4
      // or 5/5/4 each buy two more ASCII characters.
      for (const row of rows.slice(0, 3)) row.results[0].text = 'x';
      expect(await trial(state, payload)).toBe(bytes - 12);
      for (const row of rows.slice(0, 3)) row.results[0].text = 'xxx';
      rows[0].results[0].text += 'x';
      expect(await trial(state, payload)).toBe(suffix === 2 ? undefined : limit);
      delete rows[4].note;
      rows[0].results[0].text += 'x'.repeat(20);
      expect(await trial(state, payload)).toBe(bytes);
    });

    test.each(ranks)('lexical warning on rank %i retains its required outcome', async changed => {
      const mixed = await fixture(undefined, changed);
      const warning = resolve(mixed, changed, 'warning');
      const { widths, rows } = await actual(warning);
      expect(rows[changed].note).toBe('embedding_unavailable');
      expect(widths.filter((_, r) => r !== changed)).toEqual(
        changed < 2 ? [20, 3, 1] : [20, 20, 0]
      );
      if (changed >= 2) {
        // Even without scores, 280 + 280 + 316 leaves just 208.
        for (const row of warning.payload.queries)
          for (const c of row.results) {
            delete c.score;
            c.text = c.text.slice(0, c.text.length === 20 ? 20 : 1);
          }
        expect(await trial(warning)).toBeUndefined();
      }
      const fixed = resolve(await fixture(), changed, 'warning');
      expect((await actual(fixed)).widths.filter((_, r) => r !== changed)).toEqual(
        changed < 2 ? [20, 2, 0] : [20, 20, 0]
      );
      const long = resolve(await fixture([100, 100, 100, 100], 3, 1), changed, 'warning');
      expect((await actual(long)).widths.filter((_, r) => r !== changed)).toEqual(
        [
          [15, 4, 1],
          [4, 4, 11],
          [4, 15, 1],
          [4, 15, 4],
        ][changed]
      );
      const short = resolve(await fixture([15, 15, 15, 15], 3, 1, 62), changed, 'warning');
      if (changed === 3) expect((await actual(short)).widths).toEqual([15, 15, 15, 0]);
      else {
        const output = await run(() => readPage(short, 'direct')).catch(e => run(() => failure(e)));
        expect(check(output).error?.code).toBe('limit_exceeded');
      }
    });

    test.each([4, 5])(
      'changing only a sibling score at URL +%i cannot take a semantic opening',
      async suffix => {
        const base = await fixture(undefined, 3, -1, suffix);
        const left = base.payload.queries[base.ownerRanks!.indexOf(2)];
        left.method = 'semantic';
        left.outcome = 'semantic_match';
        const sibling = base.payload.queries[base.ownerRanks!.indexOf(3)].results[0];
        for (const score of [1, 0.7071067811865475, undefined]) {
          sibling.score = score;
          const { widths } = await actual(base);
          expect(widths.slice(0, 3)).toEqual([20, 20, 1]);
          expect(widths[3]).toBe(suffix === 4 && score !== 1 ? 2 : 1);
        }
      }
    );

    test.each(ranks)('fixed uniform roles when rank %i changes outcome', async changed => {
      for (const [length, suffix, widths] of [
        [15, 62, [15, 15, 15, 15]],
        [33, 0, [33, 33, 33, 0]],
        [100, 8, [4, 15, 4, 11]],
      ] as const) {
        const base = await fixture(Array(4).fill(length), 3, 1, suffix);
        for (const mode of modes) {
          const sent = await actual(resolve(base, changed, mode));
          expect(sent.widths.filter((_, r) => r !== changed)).toEqual(
            widths.filter((_, r) => r !== changed)
          );
        }
      }
    });

    test.each(ranks)('semantic sibling at rank %i with lengths held fixed', async changed => {
      for (const retain of [true, false]) {
        process.env = { ...original, ALLOW_RETENTION: String(retain) };
        clearEnvironmentCache();
        const base = await fixture(undefined, changed);
        for (const mode of modes) {
          const state = resolve(base, changed, mode);
          const expected = changed < 2 ? [20, 4, 4] : [20, 20, 2];
          for (const replay of [false, true]) {
            if (replay) state.continuation = structuredClone(state.payload.queries);
            const { widths } = await actual(state);
            expect(widths.filter((_, r) => r !== changed)).toEqual(expected);
          }
        }
      }
    });

    test.each(ranks)('fixed roles with rank %i changing outcome', async changed => {
      const base = await fixture();
      for (const mode of modes) {
        const { widths } = await actual(resolve(base, changed, mode));
        const expected = [20, 20, 2, 11];
        if (mode !== 'hit') expected[changed] = 0;
        // A failed miss costs 280, leaving 244 for a 250-byte semantic opening.
        if (changed === 2 && mode === 'failed') expected[3] = 0;
        expect(widths).toEqual(expected);
      }
    });
  }
);
