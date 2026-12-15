import '../fixtures/publicDeployment';
import { clearEnvironmentCache } from '../../src/config/environment';
import { toToolError } from '../../src/core/errors';
import { Settlement, withCall } from '../../src/core/security/budget';
import { beginRead, type PageState } from '../../src/core/security/continuations';
import { read, Result } from '../../src/mcp/results/contract';
import { pageRecord } from '../../src/mcp/results/envelope';
import { readPage } from '../../src/mcp/results/pages';
import { failure, publish } from '../../src/mcp/results/publish';

const original = process.env;
const size = (obj: unknown): number => Buffer.byteLength(JSON.stringify(obj));
const sourceId = 's1';
const cases = [
  { length: 19, suffix: 0 },
  { length: 32, suffix: 0 },
  { length: 33, suffix: 0 },
  { length: 100, suffix: 8 },
  { length: 15, suffix: 61 },
  { length: 15, suffix: 62 },
].map((fixture, index) => ({ ...fixture, index }));
const settings = [768, 2000].flatMap(resultTokens =>
  [false, true].map(isReversed => ({ resultTokens, isReversed }))
);

afterEach(() => {
  process.env = original;
  clearEnvironmentCache();
});

describe.each(settings)(
  'owner grants at $resultTokens, reversed=$isReversed',
  ({ resultTokens, isReversed }) => {
    const run = <T>(fn: () => T): Promise<T> =>
      withCall(async () => fn(), undefined, { resultTokens });
    test.each(cases)(
      'unchanged rows with $length bytes and URL suffix $suffix',
      async ({ length, suffix, index }) => {
        process.env = { ...original, ALLOW_RETENTION: 'true' };
        clearEnvironmentCache();
        // Add 4 × 616 bytes to each JSON copy at the higher limit. No chunk ID changes.
        const extra = resultTokens === 768 ? '' : ' ' + 'q'.repeat(615);
        const names = ['JASMINE', 'bay', 'elm', 'oak'].map(key => key + extra);
        const query = isReversed ? [...names].reverse() : [...names];
        const label = index * 4 + Number(resultTokens === 2000) * 2 + Number(isReversed);
        const url =
          'https://example.net/grant' + String(label).padStart(2, '0') + 'u'.repeat(suffix);
        const text = 'bay elm jasmine'.padEnd(length, 'x');
        const ownerRanks = await run(() =>
          new Settlement(query).owners.map(o => o!.allowance!.rank)
        );
        expect(ownerRanks).toEqual(query.map(q => names.indexOf(q)));
        const state: PageState = {
          generation: beginRead(url),
          ownerRanks,
          hash: 'garden',
          input: { url, query, maxResults: 8, includeMetadata: false, forceRefresh: false },
          retrieval: {
            method: 'hybrid',
            lexicalCoverage: 'complete',
            semanticCoverage: 'complete',
          },
          payload: {
            sourceId,
            url,
            title: null,
            lastCrawled: '2026-09-11T00:00:00.000Z',
            queries: query.map((name, i) => ({
              query: name,
              method: ownerRanks[i] === 3 ? 'semantic' : 'hybrid',
              outcome: ownerRanks[i] === 3 ? 'semantic_match' : 'hybrid_match',
              results: [
                {
                  sourceId,
                  id: '7'.repeat(32),
                  text,
                  score: ownerRanks[i] === 1 ? 0.7071067811865475 : 1,
                },
              ],
            })),
          },
        };
        const seen: Record<string, number[] | string> = {};
        for (const mode of ['healthy', 'miss', 'idle', 'failed']) {
          const current = structuredClone(state);
          const i = ownerRanks.indexOf(3);
          const rows = current.payload.queries;
          if (mode === 'idle') {
            rows[i] = {
              query: query[i],
              outcome: 'not_attempted',
              note: 'limit_exceeded',
              results: [],
            };
          } else if (mode !== 'healthy') {
            rows[i] = {
              query: query[i],
              method: 'hybrid',
              outcome: 'no_match',
              note: 'no_match',
              results: [],
            };
          }
          if (mode === 'failed') {
            rows[i].method = 'lexical';
            rows[i].warnings = ['embedding_unavailable'];
            current.payload.warnings = ['embedding_unavailable'];
            current.payload.note = 'Semantic search unavailable for some queries';
            current.retrieval.semanticCoverage = 'failed';
            current.retrieval.error = toToolError(null, { code: 'embedding_unavailable' });
            if (length === 15) {
              const compact = structuredClone(current.payload);
              for (const q of compact.queries) for (const c of q.results) delete c.score;
              delete compact.note;
              const witness = await run(() =>
                publish({
                  sources: [pageRecord()],
                  payload: compact,
                  retrieval: { ...current.retrieval, error: undefined },
                })
              );
              expect(size(witness)).toBe(resultTokens * 4 - (suffix === 61 ? 38 : 36));
            }
          }
          const saved = structuredClone(current);
          const output = await run(() => readPage(current, 'direct')).catch(cause =>
            run(() => failure(cause))
          );
          expect(current).toEqual(saved);
          expect(size(output)).toBeLessThanOrEqual(4 * resultTokens);
          const body = Result.parse(JSON.parse(output.content[0].text));
          expect(body).toEqual(output.structuredContent);
          if (body.error) {
            seen[mode] = body.error.code;
            continue;
          }
          const sent = read.parse(body.payload).queries;
          if (mode === 'failed') {
            expect(sent[i].warnings).toContain('embedding_unavailable');
            expect(body.retrieval?.semanticCoverage).toBe('failed');
          }
          seen[mode] = [0, 1, 2].map(rank =>
            sent[ownerRanks.indexOf(rank)].results.reduce(
              (n, c) => n + Buffer.byteLength(c.text),
              0
            )
          );
        }
        const expected = length === 100 ? [4, 15, 4] : [length, length, length];
        expect(expected).toHaveLength(3);
        for (const n of expected) expect(n).toBeGreaterThan(0);
        expect(seen).toEqual({
          healthy: expected,
          miss: expected,
          idle: expected,
          failed: expected,
        });
      }
    );
  }
);
