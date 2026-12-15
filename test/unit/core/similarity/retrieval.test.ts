import { allPathsMissed, resolveQuery } from '../../../../src/core/similarity/retrieval';
import { validateVector } from '../../../../src/core/vector/validateVector';

const match = { id: 'm', text: 'needle', score: 0.9 };
const other = { id: 's', text: 'synonym', score: 0.8 };
const eligible = [match, { id: 'l', text: 'second needle' }];
const lexical = eligible.map(chunk => ({ ...chunk, score: 0.5 }));
const fallback = { warnings: ['embedding_unavailable'] };

describe('§8.7.1 outcomes', () => {
  test('round 2 #7 repeated unembedded IDs take one priority slot', () => {
    const rows = [eligible[1], eligible[1], eligible[1]];
    const entry = resolveQuery('needle', [other], rows, 2, { unembedded: new Set(['l']) });
    expect(entry.results).toEqual([lexical[1], other]);
  });

  test('semantic_match retains its score', () => {
    expect(resolveQuery('absent', [other], eligible, 2)).toEqual({
      query: 'absent',
      outcome: 'semantic_match',
      method: 'semantic',
      results: [other],
    });
  });
  test('hybrid_match merges without replacing a semantic score or repeating an id', () => {
    expect(resolveQuery('needle', [match, other], eligible, 3)).toEqual({
      query: 'needle',
      outcome: 'hybrid_match',
      method: 'hybrid',
      results: [match, other, lexical[1]],
    });
    expect(resolveQuery('needle', [other], eligible, 1).results).toEqual([other]);
  });
  test('lexical_match after rejection covers every eligible chunk', () => {
    expect(resolveQuery('needle', undefined, eligible, 3)).toEqual({
      query: 'needle',
      outcome: 'lexical_match',
      method: 'lexical',
      results: lexical,
      ...fallback,
    });
  });
  test('lexical_match after a valid semantic miss retains the lexical hits', () => {
    expect(resolveQuery('needle', [], eligible, 3)).toEqual({
      query: 'needle',
      outcome: 'lexical_match',
      method: 'lexical',
      results: lexical,
    });
  });
  test('no_match names the paths actually run', () => {
    expect(resolveQuery('absent', [], eligible, 1)).toEqual({
      query: 'absent',
      outcome: 'no_match',
      method: 'hybrid',
      note: 'no_match',
      results: [],
    });
    expect(resolveQuery('absent', undefined, eligible, 1)).toEqual({
      query: 'absent',
      outcome: 'no_match',
      method: 'lexical',
      note: 'no_match',
      results: [],
      ...fallback,
    });
  });
  test('not_attempted reports a limit without claiming a method', () => {
    expect(resolveQuery('needle', undefined, undefined, 1)).toEqual({
      query: 'needle',
      outcome: 'not_attempted',
      note: 'limit_exceeded',
      results: [],
    });
  });
  test('absence requires a nonempty collection of completed two-path misses', () => {
    const miss = resolveQuery('absent', [], eligible, 1);
    expect(allPathsMissed([miss, miss])).toBe(true);
    expect(allPathsMissed([])).toBe(false);
    for (const entry of [
      resolveQuery('absent', undefined, eligible, 1),
      resolveQuery('needle', undefined, undefined, 1),
      resolveQuery('needle', [match], eligible, 1),
    ])
      expect(allPathsMissed([miss, entry])).toBe(false);
  });
  test.each([
    [0, -0],
    [NaN, 1],
    [1, Infinity],
    [1, -Infinity],
    [1, 0, 0],
  ])('validity rejects %j and %j with dimension two', (...values) => {
    expect(() => validateVector(values, 2)).toThrow();
    expect(() => validateVector([0, -1], 2)).not.toThrow();
  });
});
