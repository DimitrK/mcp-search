import { setImmediate } from 'node:timers/promises';
import { configurationGeneration, getEnvironment } from '../../../config/environment';
import {
  checkGeneration,
  checkDeadline,
  currentSignal,
  onCancel,
  track,
  trackStartup,
} from '../../security/budget';
import { initDuckDb, DuckDbDatabaseLike, DuckDbConnectionLike } from './connection';

const GLOBAL_KEY = '__MPC_SEARCH__DUCKDB_POOL__';
type PoolEntry = {
  deployment: ReturnType<typeof getEnvironment>;
  ready: Promise<DuckDbPool>;
  pool?: DuckDbPool;
};
const pools = globalThis as typeof globalThis & { [GLOBAL_KEY]?: PoolEntry };

type Connection = DuckDbConnectionLike;

interface Waiter<T> {
  resolve: (v: T) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export interface PoolOptions {
  max?: number;
  acquireTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export class DuckDbPool {
  private db: DuckDbDatabaseLike;
  private max: number;
  private acquireTimeoutMs: number;
  private idleTimeoutMs: number;
  private total: number;
  private idle: Array<{ conn: Connection; lastUsed: number; idleTimer?: NodeJS.Timeout }>;
  private queue: Waiter<Connection>[];
  private isClosing: boolean;
  private closeFailures: number;
  private transactionTail = Promise.resolve();

  constructor(db: DuckDbDatabaseLike, opts?: PoolOptions) {
    const env = getEnvironment();
    this.db = db;
    this.max = opts?.max ?? env.CONCURRENCY;
    this.acquireTimeoutMs = opts?.acquireTimeoutMs ?? env.REQUEST_TIMEOUT_MS;
    this.idleTimeoutMs = opts?.idleTimeoutMs ?? 30000;
    this.total = 0;
    this.idle = [];
    this.queue = [];
    this.isClosing = false;
    this.closeFailures = 0;
  }

  async acquire(): Promise<Connection> {
    checkDeadline();
    if (this.isClosing) throw new Error('Pool is closing');

    const now = Date.now();
    while (this.idle.length > 0) {
      const item = this.idle.pop()!;
      if (item.idleTimer) item.idleTimer.unref();
      if (now - item.lastUsed > this.idleTimeoutMs) {
        this.discardConnection(item.conn);
        continue;
      }
      return item.conn;
    }

    if (this.total < this.max) {
      this.total += 1;
      return await this.createConnection();
    }

    return await new Promise<Connection>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queue.findIndex(w => w.timer === timer);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new Error('Pool acquire timeout'));
      }, this.acquireTimeoutMs);
      timer.unref();
      this.queue.push({ resolve, reject, timer });
    });
  }

  release(conn: Connection): void {
    if (this.isClosing) {
      this.shutdownDiscard(conn);
      return;
    }
    if (this.queue.length > 0) {
      const waiter = this.queue.shift()!;
      clearTimeout(waiter.timer);
      waiter.resolve(conn);
    } else {
      const lastUsed = Date.now();
      const idleTimer = setTimeout(() => this.pruneIdle(conn), this.idleTimeoutMs);
      idleTimer.unref();
      this.idle.push({ conn, lastUsed, idleTimer });
    }
  }

  async withConnection<T>(fn: (conn: Connection) => Promise<T>): Promise<T> {
    const conn = await this.acquire();
    const signal = currentSignal();
    const interrupt = () => conn.interrupt?.();
    signal?.addEventListener('abort', interrupt, { once: true });
    try {
      checkDeadline();
      return await fn(conn);
    } finally {
      signal?.removeEventListener('abort', interrupt);
      this.release(conn);
    }
  }

  async runInTransaction<T>(fn: (conn: Connection) => Promise<T>): Promise<T> {
    // Bind even direct, unscoped writes to the decision at submission.
    const generation = configurationGeneration();
    // Write transactions may replace the same URL or reconfigure the shared chunks table.
    const transaction: Promise<T> = this.transactionTail.then(async () => {
      const conn = await this.acquire();
      let reusable = true;
      let cancel!: () => void;
      const cancelled = new Promise<void>(resolve => {
        cancel = resolve;
      });
      const detach = onCancel(() => {
        conn.interrupt?.();
        cancel();
        // Wait for rollback and lease release, never for a detached callback.
        return transaction.catch(() => {});
      });
      try {
        checkDeadline();
        await this.run(conn, 'BEGIN');
        checkDeadline();
        const result = await Promise.race([
          fn(conn),
          cancelled.then((): never => {
            throw new Error('database_interrupted');
          }),
        ]);
        checkDeadline();
        checkGeneration(generation);
        await this.run(conn, 'COMMIT');
        return result;
      } catch (error) {
        try {
          await this.run(conn, 'ROLLBACK');
        } catch {
          reusable = false;
        }
        throw error;
      } finally {
        detach();
        if (reusable) this.release(conn);
        else this.discardConnection(conn);
      }
    });
    this.transactionTail = transaction.then(
      () => undefined,
      () => undefined
    );
    return await transaction;
  }

  private async run(conn: Connection, sql: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      conn.run(sql, err => (err ? reject(err) : resolve()));
    });
  }

  private async createConnection(): Promise<Connection> {
    return new Promise<Connection>((resolve, reject) => {
      this.db.connect((err: Error | null, conn: DuckDbConnectionLike) => {
        if (err) {
          reject(err);
        } else {
          resolve(conn);
        }
      });
    });
  }

  async close(): Promise<void> {
    this.isClosing = true;
    this.queue.splice(0).forEach(w => {
      clearTimeout(w.timer);
      w.reject(new Error('Pool closing'));
    });
    this.idle.splice(0).forEach(i => {
      if (i.idleTimer) i.idleTimer.unref();
      this.shutdownDiscard(i.conn);
    });
    this.db.close?.();
  }

  private pruneIdle(conn: Connection): void {
    const idx = this.idle.findIndex(i => i.conn === conn);
    if (idx >= 0) {
      const c = this.idle[idx].conn;
      this.idle.splice(idx, 1);
      this.discardConnection(c);
    }
  }

  private finalizeClose(conn: Connection): void {
    try {
      conn.close();
    } catch {
      this.closeFailures += 1;
    }
    this.total = Math.max(0, this.total - 1);
  }

  private async maybeReplace(): Promise<void> {
    if (this.isClosing) return;
    if (this.total >= this.max) return;
    this.total += 1;
    const conn = await this.createConnection();
    if (this.queue.length > 0) {
      const waiter = this.queue.shift()!;
      clearTimeout(waiter.timer);
      waiter.resolve(conn);
      return;
    }
    const idleTimer = setTimeout(() => this.pruneIdle(conn), this.idleTimeoutMs);
    idleTimer.unref();
    this.idle.push({ conn, lastUsed: Date.now(), idleTimer });
  }

  private discardConnection(conn: Connection): void {
    this.finalizeClose(conn);
    if (!this.isClosing) void this.maybeReplace();
  }

  private shutdownDiscard(conn: Connection): void {
    this.finalizeClose(conn);
  }

  getStats(): {
    total: number;
    idle: number;
    queueLength: number;
    closeFailures: number;
    max: number;
  } {
    return {
      total: this.total,
      idle: this.idle.length,
      queueLength: this.queue.length,
      closeFailures: this.closeFailures,
      max: this.max,
    };
  }
}

async function createPool(opts?: { correlationId?: string }): Promise<DuckDbPool> {
  const env = getEnvironment();
  const mode = env.VECTOR_DB_MODE ?? 'inline';
  if (mode === 'inline') {
    // Give sibling failures a chance to cancel before native file creation,
    // which DuckDB cannot interrupt once submitted.
    if (currentSignal()) {
      await setImmediate();
      checkDeadline();
    }
    const db = await trackStartup(initDuckDb());
    return new DuckDbPool(db);
  }
  const { WorkerDuckDbPool } = await import('./workerPool');
  return new WorkerDuckDbPool(env.REQUEST_TIMEOUT_MS, undefined, {
    correlationId: opts?.correlationId,
  }) as unknown as DuckDbPool;
}

export async function getPool(opts?: { correlationId?: string }): Promise<DuckDbPool> {
  checkDeadline();
  const deployment = getEnvironment();
  const previous = pools[GLOBAL_KEY];
  if (previous?.deployment === deployment) return previous.ready;

  // Serialize handover, including a pool still opening its file. Thread and
  // process modes must close the shared worker before a new one can start.
  const ready = (async () => {
    if (previous) {
      const pool = await previous.ready.catch(() => undefined);
      await pool?.close();
    }
    checkDeadline();
    if (deployment !== getEnvironment()) throw new Error('deployment_changed');
    const pool = await createPool(opts);
    try {
      checkDeadline();
      if (deployment !== getEnvironment()) throw new Error('deployment_changed');
    } catch (error) {
      await pool.close();
      throw error;
    }
    return pool;
  })();
  // Drain any native open already submitted before returning from this call.
  if (currentSignal()) track(ready);
  const entry: PoolEntry = { deployment, ready };
  pools[GLOBAL_KEY] = entry;
  try {
    entry.pool = await ready;
    return entry.pool;
  } catch (error) {
    if (pools[GLOBAL_KEY] === entry) delete pools[GLOBAL_KEY];
    throw error;
  }
}

export async function closeGlobalPool(): Promise<void> {
  const entry = pools[GLOBAL_KEY];
  if (!entry) return;
  // A ready pool must stop granting leases synchronously on shutdown.
  const pool = entry.pool ?? (await entry.ready);
  await pool.close();
  if (pools[GLOBAL_KEY] === entry) delete pools[GLOBAL_KEY];
}
