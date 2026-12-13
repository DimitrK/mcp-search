import type { ReadFromPageOutputType, RelevantChunkType } from '../../mcp/schemas';
import { checkDeadline, Settlement, settleQueryBatch } from '../security/budget';
export { settleEvidence } from './evidence';

type Entry = ReadFromPageOutputType['queries'][number];
export type SemanticChunk = RelevantChunkType & { sourceChunkIds?: string[] };
export type SemanticAttempts = (SemanticChunk[] | undefined)[];

export async function settleQueries<T>(
  input: string[] | Settlement,
  rank: (query: string) => Promise<T>,
  concurrency?: number
) {
  // The page resolver already owns the mapping back to requested positions.
  // Direct callers need that mapping here, including unfunded occurrences.
  const { settled, budgets } =
    input instanceof Settlement
      ? {
          settled: await input.run(rank, concurrency),
          budgets: input.slots.map(slot => slot.child),
        }
      : await settleQueryBatch(input, rank, concurrency);
  return {
    attempts: settled.map(result => (result.status === 'fulfilled' ? result.value : undefined)),
    budgets,
  };
}

// §8.7.1. An empty array means the path ran. Undefined means it did not.
// No lexical work is allowed for a query that failed initial admission.
const outcomes = {
  hit: {
    hit: { outcome: 'hybrid_match', method: 'hybrid' },
    miss: { outcome: 'semantic_match', method: 'semantic' },
  },
  miss: {
    hit: { outcome: 'lexical_match', method: 'lexical' },
    miss: { outcome: 'no_match', method: 'hybrid', note: 'no_match' },
  },
  unavailable: {
    hit: { outcome: 'lexical_match', method: 'lexical' },
    miss: { outcome: 'no_match', method: 'lexical', note: 'no_match' },
  },
  stopped: { outcome: 'not_attempted', note: 'limit_exceeded' },
} as const;

export function resolveQuery(
  query: string,
  semantic: SemanticChunk[] | undefined,
  eligible: RelevantChunkType[] | undefined,
  max: number,
  unconfigured = false
): Entry {
  if (!eligible) return { query, ...outcomes.stopped, results: [] };
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const lexical = eligible.filter(chunk => {
    checkDeadline();
    const text = chunk.text.toLowerCase();
    return terms.some(term => text.includes(term));
  });
  // An unconfigured index cannot establish absence, even on a 304.
  if (unconfigured && !lexical.length)
    return {
      query,
      outcome: 'not_attempted',
      method: 'lexical',
      note: 'embedding_unavailable',
      warnings: ['embedding_unavailable'],
      results: [],
    };
  const state = semantic === undefined ? 'unavailable' : semantic.length ? 'hit' : 'miss';
  const row = outcomes[state][lexical.length ? 'hit' : 'miss'];
  // Semantic rank and scores take precedence, even for an overlapping hit.
  // Keep provenance through the merge, but omit it from the public chunk schema.
  const seen = new Set<string>();
  const results = (semantic ?? []).map(({ sourceChunkIds, ...chunk }) => {
    seen.add(chunk.id);
    for (const id of sourceChunkIds ?? []) seen.add(id);
    return chunk;
  });
  for (const chunk of lexical) {
    if (results.length >= max) break;
    if (seen.has(chunk.id)) continue;
    results.push({ ...chunk, score: 0.5 });
    seen.add(chunk.id);
  }
  return {
    query,
    ...row,
    results: results.slice(0, max),
    ...(state === 'unavailable' && { warnings: ['embedding_unavailable'] }),
  };
}

export function allPathsMissed(entries: Entry[]) {
  return (
    entries.length > 0 && entries.every(e => e.outcome === 'no_match' && e.method === 'hybrid')
  );
}
