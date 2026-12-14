import { AsyncLocalStorage } from 'node:async_hooks';
import { TimeoutError } from '../../mcp/errors';
import { ControlError } from '../errors';
import { checkDeadline, scope, type Settlement } from '../security/budget';
import { rethrowCredentialDenial, type SemanticAttempts, type SemanticChunk } from './retrieval';

type Rank = () => Promise<SemanticChunk[]>;

// Keep the ordinary document-then-query order while batches are flowing.
// If another POST is still pending halfway through the remaining document
// window, let the page schedule queries in spare transport slots. This only
// starts work. The original document and query clocks still end it.
export async function embedWithRanking(
  settlement: Settlement,
  embed: (committed: (count: number) => Promise<void>) => Promise<void>,
  prepare: (query: string) => Promise<Rank>
): Promise<SemanticAttempts | undefined> {
  const spare = scope().budget.limits.concurrency - 1;
  const attempts: SemanticAttempts = [];
  const ranks: Rank[] = [];
  let timer: NodeJS.Timeout | undefined;
  let ranking: Promise<PromiseSettledResult<void>[]> | undefined;
  let count = 0;
  const refresh = async (rank: Rank, index: number): Promise<void> => {
    const snapshot = count;
    const matches = await rank();
    checkDeadline();
    if (snapshot === count) attempts[index] = matches;
  };
  const start = AsyncLocalStorage.bind(() => {
    ranking = settlement.run(async (query, index) => {
      const rank = await prepare(query);
      checkDeadline();
      ranks[index] = rank;
      await refresh(rank, index);
    }, spare);
  });
  const committed = async (size: number): Promise<void> => {
    checkDeadline();
    count = size;
    clearTimeout(timer);
    if (ranking) {
      // A late successful response extends the index. Re-rank with the
      // already paid query vectors, without submitting the queries again.
      rethrowCredentialDenial(await Promise.allSettled(ranks.map(refresh)));
    } else if (spare > 0) {
      timer = setTimeout(start, (scope().end - performance.now()) / 2);
    }
  };
  try {
    await settlement.embedDocuments(() => embed(committed));
  } catch (error) {
    checkDeadline();
    if (
      !count ||
      !(
        error instanceof TimeoutError ||
        (error instanceof ControlError && error.reason === 'limit_exceeded')
      )
    )
      throw error;
    if (!ranking) return attempts;
  } finally {
    clearTimeout(timer);
    if (ranking) rethrowCredentialDenial(await ranking);
  }
  return ranking ? attempts : undefined;
}
