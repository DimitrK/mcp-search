import type { ReadFromPageOutputType, RelevantChunkType } from '../../mcp/schemas';
import {
  checkDeadline,
  lexicalReserveMs,
  requireLimit,
  scope,
  withRequest,
} from '../security/budget';

type Entry = ReadFromPageOutputType['queries'][number];
export type SemanticAttempts = (RelevantChunkType[] | undefined)[];

// A stalled batch must leave later batches a chance to rank. Divide only
// the remaining semantic time, keeping the provider's recovery reserve.
export async function settleQueries<T>(
  queries: string[],
  rank: (query: string) => Promise<T>,
  concurrency = scope().budget.limits.concurrency
): Promise<(T | undefined)[]> {
  requireLimit(
    Number.isSafeInteger(concurrency) &&
      concurrency > 0 &&
      concurrency <= scope().budget.limits.concurrency
  );
  const attempts: (T | undefined)[] = [];
  const { end, page } = scope();
  const reserve = lexicalReserveMs();
  for (let i = 0; i < queries.length; i += concurrency) {
    checkDeadline();
    const batches = Math.ceil((queries.length - i) / concurrency);
    const share = Math.max(1, Math.floor((end - performance.now() - reserve) / batches) + reserve);
    const batch = queries.slice(i, i + concurrency);
    const settled = await Promise.allSettled(
      batch.map(async query =>
        page && batches > 1 ? withRequest(() => rank(query), share) : rank(query)
      )
    );
    for (const result of settled)
      attempts.push(result.status === 'fulfilled' ? result.value : undefined);
  }
  return attempts;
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
  semantic: RelevantChunkType[] | undefined,
  eligible: RelevantChunkType[] | undefined,
  max: number
): Entry {
  if (!eligible) return { query, ...outcomes.stopped, results: [] };
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const lexical = eligible.filter(chunk => {
    checkDeadline();
    const text = chunk.text.toLowerCase();
    return terms.some(term => text.includes(term));
  });
  const state = semantic === undefined ? 'unavailable' : semantic.length ? 'hit' : 'miss';
  const row = outcomes[state][lexical.length ? 'hit' : 'miss'];
  // Semantic rank and scores take precedence, even for an overlapping hit.
  const results = [...(semantic ?? [])];
  const seen = new Set(results.map(chunk => chunk.id));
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
