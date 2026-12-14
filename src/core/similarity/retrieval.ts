import { CredentialDetectedError } from '../errors';
import type { QueryResult } from '../../mcp/results/contract';
import type { RelevantChunkType } from '../../mcp/schemas';
import { checkDeadline, Settlement, settleQueryBatch } from '../security/budget';
export { settleEvidence } from './evidence';

export type SemanticChunk = RelevantChunkType & { sourceChunkIds?: string[] };
export type SemanticAttempts = (SemanticChunk[] | undefined)[];

// All-settled preserves sibling accounting. A disclosure denial must never
// be converted to an empty ranking or an ordinary provider outage.
export function rethrowCredentialDenial(results: PromiseSettledResult<unknown>[]) {
  for (const result of results) {
    if (result.status === 'rejected' && result.reason instanceof CredentialDetectedError)
      throw result.reason;
  }
}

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
  rethrowCredentialDenial(settled);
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
  {
    isUnconfigured = false,
    unembedded,
  }: { isUnconfigured?: boolean; unembedded?: ReadonlySet<string> } = {}
): QueryResult {
  if (!eligible) return { query, ...outcomes.stopped, results: [] };
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const lexical = eligible.filter(chunk => {
    checkDeadline();
    const text = chunk.text.toLowerCase();
    return terms.some(term => text.includes(term));
  });
  // A completed ranking over a prefix is still an incomplete search.
  // Keep the method that actually ran and qualify the individual miss.
  if (
    !semantic?.length &&
    !lexical.length &&
    (isUnconfigured || !eligible.length || unembedded?.size)
  ) {
    const partial = !isUnconfigured && !!unembedded?.size && unembedded.size < eligible.length;
    return {
      query,
      outcome: 'not_attempted',
      method: partial && semantic ? 'hybrid' : 'lexical',
      note: partial ? 'semantic_coverage_partial' : 'embedding_unavailable',
      ...((!partial || !semantic) && { warnings: ['embedding_unavailable'] }),
      results: [],
    };
  }
  const state = semantic === undefined ? 'unavailable' : semantic.length ? 'hit' : 'miss';
  const row = outcomes[state][lexical.length ? 'hit' : 'miss'];
  // Semantic rank and scores take precedence, even for an overlapping hit.
  // Keep provenance through the merge, but omit it from the public chunk schema.
  const seen = new Set<string>();
  const ranked = (semantic ?? []).map(({ sourceChunkIds, ...chunk }) => {
    seen.add(chunk.id);
    for (const id of sourceChunkIds ?? []) seen.add(id);
    return chunk;
  });
  // A full semantic top-k must not crowd out the only literal evidence in
  // the unindexed portion. Order this tier before applying the result cap.
  const results: RelevantChunkType[] = [];
  if (ranked.length && unembedded) {
    for (const chunk of lexical) {
      if (results.length >= max) break;
      if (!unembedded.has(chunk.id) || seen.has(chunk.id)) continue;
      seen.add(chunk.id);
      results.push({ ...chunk, score: 0.5 });
    }
  }
  results.push(...ranked);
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

export function retrievalMethod(entries: QueryResult[]): QueryResult['method'] {
  const methods = new Set(entries.flatMap(entry => (entry.method ? [entry.method] : [])));
  return methods.size > 1 ? 'hybrid' : methods.values().next().value;
}

export function retrievalCoverage(
  method: QueryResult['method'],
  totalChunks: number,
  embeddedChunks: number
) {
  const semanticCoverage =
    embeddedChunks === 0 ? 'none' : embeddedChunks === totalChunks ? 'full' : 'partial';
  return { method, semanticCoverage, totalChunks, embeddedChunks };
}

export function allPathsMissed(entries: QueryResult[]) {
  return (
    entries.length > 0 && entries.every(e => e.outcome === 'no_match' && e.method === 'hybrid')
  );
}
