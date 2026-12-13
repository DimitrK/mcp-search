import { checkDeadline, onCancel } from '../../security/budget';
import {
  dbAll as defaultDbAll,
  dbRun as defaultDbRun,
  closeDb as defaultCloseDb,
  connectToWorker,
} from './worker/db-client';
import { logger, createChildLogger } from '../../../utils/logger';

type AnyFn = (sql: string, ...args: unknown[]) => void;
interface WorkerConnShape {
  run: AnyFn;
  all: AnyFn;
  close: () => void;
}

type Callback = (err: Error | null, result?: unknown) => void;

function withTimeout<T>(p: Promise<T>, timeoutMs: number, log: typeof logger = logger): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      log.warn({ reason: 'worker_timeout' });
      reject(new Error('Worker operation timeout'));
    }, timeoutMs);
    timer.unref();
    p.then(v => {
      clearTimeout(timer);
      resolve(v);
    }).catch(e => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

type DbOps = {
  dbRun: (sql: string, params?: unknown[]) => Promise<void>;
  dbAll: (sql: string, params?: unknown[]) => Promise<unknown[]>;
  closeDb: () => Promise<void>;
};

type QueryOps = Pick<DbOps, 'dbRun' | 'dbAll'>;

function makeFakeConnection(
  ops: QueryOps,
  log: typeof logger,
  timeoutMs?: number
): WorkerConnShape {
  const wait = <T>(operation: Promise<T>): Promise<T> =>
    timeoutMs === undefined ? operation : withTimeout(operation, timeoutMs, log);
  return {
    run(sql: string, ...args: unknown[]): void {
      checkDeadline();
      const cb = args[args.length - 1] as Callback;
      const params = args.slice(0, -1) as unknown[];
      log.debug({ op: 'run', sql, paramsLength: params.length, timeoutMs }, 'Worker DB run');
      wait(ops.dbRun(sql, params))
        .then(() => cb(null))
        .catch((e: Error) => cb(e));
    },
    all(sql: string, ...args: unknown[]) {
      checkDeadline();
      const cb = args[args.length - 1] as Callback;
      const params = args.slice(0, -1) as unknown[];
      log.debug({ op: 'all', sql, paramsLength: params.length, timeoutMs }, 'Worker DB all');
      wait(ops.dbAll(sql, params))
        .then(rows => cb(null, rows))
        .catch((e: Error) => cb(e));
    },
    close() {},
  };
}

export class WorkerDuckDbPool {
  private readonly acquireTimeoutMs: number;
  private readonly ops: DbOps;
  private readonly connectToSession: typeof connectToWorker;
  private connectionAvailable = Promise.resolve();
  private activeLease?: { released: Promise<void>; release: () => void };
  private log = logger;
  private closeFailures = 0;
  private isClosed = false;

  constructor(
    acquireTimeoutMs: number,
    overrides?: Partial<DbOps>,
    opts?: { correlationId?: string }
  ) {
    this.acquireTimeoutMs = acquireTimeoutMs;
    this.ops = {
      dbRun: defaultDbRun,
      dbAll: defaultDbAll,
      closeDb: defaultCloseDb,
      ...overrides,
    };
    this.connectToSession =
      overrides?.dbRun || overrides?.dbAll
        ? async () => ({ ...this.ops, retire: this.ops.closeDb })
        : connectToWorker;
    if (opts?.correlationId) this.log = createChildLogger(opts.correlationId);
    this.log.info({ acquireTimeoutMs: this.acquireTimeoutMs }, 'WorkerDuckDbPool created');
  }

  private async acquireSession(): ReturnType<typeof connectToWorker> {
    if (this.isClosed) throw new Error('Pool is closing');
    this.log.debug('WorkerDuckDbPool acquire');
    const available = this.connectionAvailable;
    let release!: () => void;
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    this.connectionAvailable = released;
    await available;
    if (this.isClosed) {
      release();
      throw new Error('Pool is closing');
    }
    this.activeLease = { released, release };
    try {
      checkDeadline();
      // Initialization has its own budget. Start statement timers only on a ready session.
      const session = await this.connectToSession();
      if (this.isClosed) throw new Error('Pool is closing');
      return session;
    } catch (error) {
      this.release();
      throw error;
    }
  }

  async acquire(): Promise<WorkerConnShape> {
    return makeFakeConnection(await this.acquireSession(), this.log, this.acquireTimeoutMs);
  }

  release(_conn?: WorkerConnShape): void {
    const lease = this.activeLease;
    this.activeLease = undefined;
    lease?.release();
  }

  private async withSession<T>(
    work: (ops: Awaited<ReturnType<typeof connectToWorker>>) => Promise<T>
  ): Promise<T> {
    checkDeadline();
    const ops = await this.acquireSession();
    let rejectCancelled!: (error: Error) => void;
    const cancelled = new Promise<never>((_, reject) => {
      rejectCancelled = reject;
    });
    let retired: Promise<void> | undefined;
    const detach = onCancel(() => {
      retired = ops.retire();
      rejectCancelled(new Error('database_interrupted'));
      return retired;
    });
    try {
      // Install the race before invoking a callback that may abort synchronously.
      return await Promise.race([
        cancelled,
        Promise.resolve().then(() => {
          checkDeadline();
          return work(ops);
        }),
      ]);
    } catch (error) {
      // A synchronous deadline check can fail before the abort timer fires.
      try {
        checkDeadline();
      } catch {
        retired ??= ops.retire();
      }
      throw error;
    } finally {
      detach();
      await retired?.catch(() => {});
      this.release();
    }
  }

  async withConnection<T>(fn: (conn: WorkerConnShape) => Promise<T>): Promise<T> {
    return this.withSession(ops => fn(makeFakeConnection(ops, this.log, this.acquireTimeoutMs)));
  }

  async runInTransaction<T>(fn: (conn: WorkerConnShape) => Promise<T>): Promise<T> {
    return this.withSession(async ops => {
      const conn = makeFakeConnection(ops, this.log, this.acquireTimeoutMs);
      // Wait for commit acknowledgement before releasing the lease.
      const transaction = makeFakeConnection(ops, this.log);
      await this.runSql(transaction, 'BEGIN');
      try {
        checkDeadline();
        const result = await fn(conn);
        checkDeadline();
        await this.runSql(transaction, 'COMMIT');
        return result;
      } catch (e) {
        checkDeadline();
        try {
          // A timed-out statement may still be running. Reuse requires an acknowledged rollback.
          await this.runSql(conn, 'ROLLBACK');
        } catch {
          this.log.warn({ reason: 'worker_retire' });
          await ops.retire().catch(error => {
            this.log.error({ error }, 'Worker session retirement failed');
            throw error;
          });
        }
        throw e;
      }
    });
  }

  private async runSql(conn: WorkerConnShape, sql: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      conn.run(sql, (err: Error | null) => (err ? reject(err) : resolve()));
    });
  }

  async close(): Promise<void> {
    this.isClosed = true;
    this.log.info('WorkerDuckDbPool closing');
    try {
      // The active lease may still need its session to roll back or retire.
      await this.activeLease?.released;
      await this.ops.closeDb();
      this.log.info('WorkerDuckDbPool closed');
    } catch (error) {
      this.closeFailures++;
      this.log.error({ error }, 'WorkerDuckDbPool close failed');
      throw error;
    }
  }

  setCorrelationId(correlationId?: string): void {
    this.log = correlationId ? createChildLogger(correlationId) : logger;
  }

  getStats() {
    return {
      total: this.isClosed ? 0 : 1, // Worker connection exists if not closed
      idle: this.isClosed ? 0 : 1, // Worker is always "idle" from pool perspective
      queueLength: 0, // No queuing at this level (handled by worker internally)
      closeFailures: this.closeFailures,
      max: 1, // Single worker connection
    };
  }
}
