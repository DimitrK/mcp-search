import { getEnvironment } from '../../../config/environment';
import { currentSignal } from '../../security/budget';
import { beginIndexCommit, flows } from '../../security/policy';
import type { DuckDbConnectionLike } from './connection';
import type { DuckDbPool } from './pool';

// Hide the old admissions once the statements are ready to commit. A worker
// can be retired after DuckDB commits but before its acknowledgement reaches
// the pool. In that case eviction is safe, but a new admission is not.
export async function runIndexWrite(
  pool: DuckDbPool,
  write: (conn: DuckDbConnectionLike) => Promise<{
    urls: Iterable<string | undefined>;
    invalidate: () => void;
  }>
): Promise<void> {
  const deployment = getEnvironment();
  const finish: (() => void)[] = [];
  let invalidate: (() => void) | undefined;
  let committed = false;
  try {
    await pool.runInTransaction(async conn => {
      const change = await write(conn);
      if (flows(deployment).retain)
        for (const url of change.urls) finish.push(beginIndexCommit(url));
      invalidate = change.invalidate;
    });
    committed = true;
  } finally {
    for (const release of finish) release();
    const uncertain =
      (deployment.VECTOR_DB_MODE ?? 'inline') !== 'inline' && currentSignal()?.aborted;
    if ((committed || uncertain) && deployment === getEnvironment()) invalidate?.();
  }
}
