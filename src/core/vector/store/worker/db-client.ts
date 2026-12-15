import { assertDirectoryScope } from '../../../security/persistence';
import { checkDeadline, trackStartup } from '../../../security/budget';
import { Worker } from 'worker_threads';
import { spawn, ChildProcess } from 'child_process';
import { once } from 'node:events';
import { getDatabasePath, getEnvironment } from '../../../../config/environment';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { existsSync } from 'fs';
import { logger } from '../../../../utils/logger';

const workerDirectory = dirname(fileURLToPath(import.meta.url));
const CLOSE_GRACE_MS = 500;

let worker: Worker | ChildProcess | null;
const startupCancellation = new WeakMap<Worker, Int32Array>();
let isInitialized = false;
let initPromise: Promise<boolean> | null = null;
let stoppingWorker: Promise<void> | undefined;
type WorkerMessage = {
  id: number | null | undefined;
  type: string;
  result?: unknown;
  error?: string;
};
type WorkerEnvelope = { id: number; type: string; sql?: string; params?: unknown[] };
const inflight = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (reason?: Error) => void }
>();
let nextId = 0;
let allowRestart = true;

type MinimalMessenger = {
  on: (event: 'message', listener: (msg: WorkerMessage) => void) => void;
  off?: (event: 'message', listener: (msg: WorkerMessage) => void) => void;
  postMessage?: (msg: WorkerEnvelope) => void;
  send?: (msg: WorkerEnvelope, callback: (err: Error | null) => void) => boolean;
};

function resolveWorkerPath() {
  const env = getEnvironment();
  logger.debug('Resolving worker path');

  const override = process.env.VECTOR_DB_WORKER_PATH;
  if (override && existsSync(override)) {
    logger.info(`Worker path resolved via environment override: ${override}`);
    return override;
  }

  // The worker file should be in the same directory as this file
  const workerJs = join(workerDirectory, 'db-worker.js');
  logger.debug(`Checking same directory: ${workerJs}`);
  if (existsSync(workerJs)) {
    logger.info(`Worker path resolved from same directory: ${workerJs}`);
    return workerJs;
  }

  // Fallback: check in the dist subdirectory structure
  const distJs = join(workerDirectory, 'core', 'vector', 'store', 'worker', 'db-worker.js');
  logger.debug(`Checking dist subdirectory: ${distJs}`);
  if (existsSync(distJs)) {
    logger.info(`Worker path resolved from dist subdirectory: ${distJs}`);
    return distJs;
  }

  // Fallback: check relative to the main module directory (for npm installations)
  const mainModuleDir = env.NODE_ENV === 'development' ? process.cwd() : undefined;
  if (mainModuleDir) {
    const mainModuleWorker = join(
      mainModuleDir,
      'core',
      'vector',
      'store',
      'worker',
      'db-worker.js'
    );
    logger.debug(`Checking main module directory: ${mainModuleWorker}`);
    if (existsSync(mainModuleWorker)) {
      logger.info(`Worker path resolved from main module directory: ${mainModuleWorker}`);
      return mainModuleWorker;
    }
  }

  // Final fallback: check in the source directory structure (for development)
  const sourceJs =
    env.NODE_ENV === 'development'
      ? join(process.cwd(), 'src', 'core', 'vector', 'store', 'worker', 'db-worker.js')
      : '';
  if (sourceJs) {
    logger.debug(`Checking source directory: ${sourceJs}`);
    if (existsSync(sourceJs)) {
      logger.info(`Worker path resolved from source directory: ${sourceJs}`);
      return sourceJs;
    }
  }

  throw new Error('database_worker_missing');
}

// getWorker: Only used for non-inline modes. Inline mode never reaches this module.
function getWorker() {
  assertDirectoryScope();
  if (worker) return worker;

  const env = getEnvironment();
  const executionMode = env.VECTOR_DB_MODE ?? 'thread';
  const dbPath = getDatabasePath();
  const workerPath = resolveWorkerPath();

  if (executionMode === 'process') {
    const cp = spawn(process.execPath, [workerPath], {
      env: { ...process.env, DB_PATH: dbPath },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
    });
    cp.on('error', () => {
      rejectAllInflightOperations();
      logger.error({ reason: 'failed' });
    });
    worker = cp;
    cp.on('message', (msg: WorkerMessage) => {
      const { id, result, error, type } = msg || ({} as WorkerMessage);
      if (id === null || id === undefined) return;
      const promise = inflight.get(id);
      if (promise) {
        inflight.delete(id);
        try {
          if (error) throw new Error('database_failed');
          // The process worker encodes rows as JSON to support BIGINT values over IPC.
          promise.resolve(
            type === 'all-success' && typeof result === 'string' ? JSON.parse(result) : result
          );
        } catch {
          promise.reject(new Error('database_failed'));
        }
      }
    });
    cp.on('exit', code => {
      if (worker !== cp) return;
      if (code !== 0) {
        logger.error({ reason: 'failed' });
      }
      rejectAllInflightOperations();
      worker = null;
      isInitialized = false;
      initPromise = null;
      const restart = (env.VECTOR_DB_RESTART_ON_CRASH ?? 'true').toLowerCase() === 'true';
      allowRestart = restart;
    });
  } else {
    const cancelled = new Int32Array(new SharedArrayBuffer(4));
    const wt = new Worker(workerPath, {
      workerData: { dbPath, cancelled },
      env: { ...process.env },
      stdout: true,
      stderr: true,
    });
    startupCancellation.set(wt, cancelled);
    wt.stdout?.resume();
    wt.stderr?.resume();
    worker = wt;
    wt.on('message', (msg: WorkerMessage) => {
      const { id, result, error } = msg;
      if (id === null || id === undefined) return;
      const promise = inflight.get(id);
      if (promise) {
        if (error) promise.reject(new Error('database_failed'));
        else promise.resolve(result);
        inflight.delete(id);
      }
    });
    wt.on('error', error => logger.error({ error }, 'DB worker thread failed'));
    wt.on('exit', code => {
      if (worker !== wt) return;
      if (code !== 0) {
        logger.error({ reason: 'failed' });
      }
      rejectAllInflightOperations();
      worker = null;
      isInitialized = false;
      initPromise = null;
      const restart = (env.VECTOR_DB_RESTART_ON_CRASH ?? 'true').toLowerCase() === 'true';
      allowRestart = restart;
    });
  }

  return worker;
}

async function ensureInitialized() {
  if (isInitialized) return;
  if (initPromise) return initPromise;

  const session = getWorker();
  initPromise = new Promise<boolean>((resolve, reject) => {
    const w = session as unknown as MinimalMessenger;

    // Worker initialization can legitimately take time due to:
    // - DuckDB database file creation/opening
    // - VSS extension download and compilation
    // - System resource constraints
    const WORKER_INIT_TIMEOUT_MS = parseInt(process.env.WORKER_INIT_TIMEOUT_MS || '20000', 10);

    const timeout = setTimeout(() => {
      reject(
        new Error(
          `DB worker initialization timed out after ${WORKER_INIT_TIMEOUT_MS}ms. This may indicate network issues (VSS extension download), file system problems, or system resource constraints.`
        )
      );
    }, WORKER_INIT_TIMEOUT_MS);

    const interrupted = () => {
      clearTimeout(timeout);
      w.off?.('message', onInit);
      reject(new Error('database_interrupted'));
    };
    session.once('exit', interrupted);
    const onInit = (msg: { type: string; error?: string }) => {
      if (worker !== session) return interrupted();
      if (msg.type === 'init-success' || msg.type === 'init-error')
        session.off('exit', interrupted);
      if (msg.type === 'init-success') {
        isInitialized = true;
        clearTimeout(timeout);
        w.off?.('message', onInit);
        resolve(true);
      } else if (msg.type === 'init-error') {
        clearTimeout(timeout);
        w.off?.('message', onInit);
        reject(new Error('database_failed'));
      }
    };
    w.on('message', onInit);
  }).catch(async error => {
    // Initialization can fail before the pool has a session handle. Keep the
    // lease until this worker has exited, including on the startup timeout.
    if (worker === session) await retireOpeningWorker();
    throw error;
  });

  return initPromise;
}

function sendToWorker(
  session: Worker | ChildProcess,
  type: string,
  sql?: string,
  params?: unknown[]
): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    checkDeadline();
    if (worker !== session) {
      reject(new Error('Database worker terminated during operation'));
      return;
    }

    const id = nextId++;
    const envelope: WorkerEnvelope = { id, type, sql, params };
    const w = session as unknown as MinimalMessenger;
    const onSendError = (_error: unknown) => {
      inflight.delete(id);
      reject(new Error('database_failed'));
    };
    inflight.set(id, { resolve, reject });
    try {
      if (w.postMessage) w.postMessage(envelope);
      else if (w.send) {
        w.send(envelope, error => {
          if (error) onSendError(error);
        });
      } else {
        onSendError(new Error('DB worker has no messaging method'));
      }
    } catch (error) {
      onSendError(error);
    }
  });
}

async function getInitializedWorker(): Promise<Worker | ChildProcess> {
  if (stoppingWorker) await stoppingWorker;
  if (!allowRestart && !worker) throw new Error('DB worker not available');
  checkDeadline();
  await ensureInitialized();
  if (!worker) throw new Error('DB worker not available');
  return worker;
}

async function postMessage(type: string, sql?: string, params?: unknown[]): Promise<unknown> {
  return await sendToWorker(await getInitializedWorker(), type, sql, params);
}

export async function connectToWorker(): Promise<{
  dbRun: typeof dbRun;
  dbAll: typeof dbAll;
  retire: () => Promise<void>;
}> {
  const session = await getInitializedWorker();
  return {
    dbRun: (sql, params) => sendToWorker(session, 'run', sql, params) as Promise<void>,
    dbAll: (sql, params) => sendToWorker(session, 'all', sql, params) as Promise<unknown[]>,
    retire: () => retireWorker(session),
  };
}

export const dbRun = (sql: string, params?: unknown[]): Promise<void> =>
  postMessage('run', sql, params) as Promise<void>;
export const dbAll = (sql: string, params?: unknown[]): Promise<unknown[]> =>
  postMessage('all', sql, params) as Promise<unknown[]>;

async function stopWorker(
  session: Worker | ChildProcess,
  retire: boolean,
  opening = false
): Promise<void> {
  if (worker !== session) return stoppingWorker;

  // Invalidate the session immediately and wait for it to release the database file.
  worker = null;
  isInitialized = false;
  initPromise = null;
  if (retire) rejectAllInflightOperations();
  const exited = new Promise<void>(resolve => {
    if (session instanceof Worker || (session.exitCode === null && session.signalCode === null)) {
      session.once('exit', () => resolve());
    } else {
      resolve();
    }
  }).then(() => {
    rejectAllInflightOperations();
    stoppingWorker = undefined;
  });
  const stopped = (async () => {
    const message = { id: nextId++, type: retire ? 'retire' : 'close' };
    if (session instanceof Worker) {
      session.postMessage(message);
    } else if (session.exitCode === null && session.signalCode === null) {
      const exitOrError = once(session, 'exit');
      if (retire) session.kill('SIGKILL');
      else {
        session.send(message, error => {
          if (error) session.kill('SIGTERM');
        });
      }
      await exitOrError;
    }
    await exited;
  })();

  // Keep the failed promise as the connection gate until the worker actually exits.
  const shutdown = withShutdownDeadline(stopped, retire ? 'retirement' : 'close');
  stoppingWorker = opening
    ? trackStartup(
        shutdown.catch(async error => {
          // Only force a thread that has not crossed into native startup.
          // Otherwise let the queued retire close DuckDB before acknowledging exit.
          if (session instanceof Worker && Atomics.load(startupCancellation.get(session)!, 0) === 1)
            await session.terminate();
          await exited;
          throw error;
        })
      )
    : shutdown;
  return stoppingWorker;
}

function withShutdownDeadline(
  stopped: Promise<void>,
  action: 'retirement' | 'close'
): Promise<void> {
  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Database worker ${action} timed out after ${CLOSE_GRACE_MS}ms`));
    }, CLOSE_GRACE_MS);
    timer.unref();
  });
  return Promise.race([stopped, deadline]).finally(() => clearTimeout(timer));
}

function retireWorker(session: Worker | ChildProcess): Promise<void> {
  return stopWorker(session, true);
}

// The exclusive pool lease owns startup before connectToWorker can return a session.
export async function retireOpeningWorker() {
  if (worker instanceof Worker) {
    const cancelled = startupCancellation.get(worker);
    if (cancelled) Atomics.compareExchange(cancelled, 0, 0, 1);
  }
  if (worker) await stopWorker(worker, true, true);
  else await stoppingWorker;
}

export async function closeDb(): Promise<void> {
  if (stoppingWorker) return stoppingWorker;
  const session = worker;
  if (!session) return;
  await initPromise?.catch(() => {});
  await stopWorker(session, false);
}

function rejectAllInflightOperations(): void {
  for (const [_id, { reject }] of inflight.entries()) {
    reject(new Error('Database worker terminated during operation'));
  }
  inflight.clear();
}
