import { Worker } from 'worker_threads';
import { spawn, ChildProcess } from 'child_process';
import { once } from 'node:events';
import { getDatabasePath, getEnvironment } from '../../../../config/environment';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { existsSync } from 'fs';
import { logger } from '../../../../utils/logger';

const workerDirectory = dirname(fileURLToPath(import.meta.url));
const SHUTDOWN_GRACE_MS = 500;

let worker: Worker | ChildProcess | null;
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

  const mainModuleWorkerPath = mainModuleDir
    ? join(mainModuleDir, 'core', 'vector', 'store', 'worker', 'db-worker.js')
    : null;
  const searchedPaths = [override, workerJs, distJs, mainModuleWorkerPath, sourceJs].filter(
    Boolean
  );
  logger.error(`Worker path not found. Searched paths: ${searchedPaths.join(', ')}`);
  throw new Error(
    `Worker path not found. Searched in: ${workerJs}, ${distJs}, ${mainModuleWorkerPath || 'N/A'}, ${sourceJs || 'N/A'}. ` +
      `Current working directory: ${process.cwd()}. Worker directory: ${workerDirectory}. ` +
      `Set VECTOR_DB_WORKER_PATH environment variable to specify the correct path.`
  );
}

// getWorker: Only used for non-inline modes. Inline mode never reaches this module.
function getWorker() {
  if (worker) return worker;

  const env = getEnvironment();
  const executionMode = env.VECTOR_DB_MODE ?? 'thread';
  const dbPath = getDatabasePath();
  const workerPath = resolveWorkerPath();

  if (executionMode === 'process') {
    const debugProc = (process.env.VECTOR_DB_PROCESS_DEBUG ?? '0').toLowerCase() === '1';
    const stdio = debugProc
      ? (['ignore', 'inherit', 'inherit', 'ipc'] as const)
      : (['ignore', 'pipe', 'pipe', 'ipc'] as const);
    const cp = spawn(process.execPath, [workerPath], {
      env: { ...process.env, DB_PATH: dbPath },
      stdio: stdio as unknown as
        | ['ignore', 'inherit', 'inherit', 'ipc']
        | ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    worker = cp;
    cp.on('message', (msg: WorkerMessage) => {
      const { id, result, error, type } = msg || ({} as WorkerMessage);
      if (id === null || id === undefined) return;
      const promise = inflight.get(id);
      if (promise) {
        inflight.delete(id);
        try {
          if (error) throw new Error(error);
          // The process worker encodes rows as JSON to support BIGINT values over IPC.
          promise.resolve(
            type === 'all-success' && typeof result === 'string' ? JSON.parse(result) : result
          );
        } catch (error) {
          promise.reject(error as Error);
        }
      }
    });
    if (!debugProc) {
      cp.stdout?.on('data', d => process.stderr.write(`[db-proc][out] ${d}`));
      cp.stderr?.on('data', d => process.stderr.write(`[db-proc][err] ${d}`));
    }
    cp.on('exit', code => {
      if (worker !== cp) return;
      if (code !== 0) {
        console.error(`DB process worker stopped with exit code ${code}`);
      }
      rejectAllInflightOperations();
      worker = null;
      isInitialized = false;
      initPromise = null;
      const restart = (env.VECTOR_DB_RESTART_ON_CRASH ?? 'true').toLowerCase() === 'true';
      allowRestart = restart;
    });
  } else {
    const wt = new Worker(workerPath, { workerData: { dbPath }, env: { ...process.env } });
    worker = wt;
    wt.on('message', (msg: WorkerMessage) => {
      const { id, result, error } = msg;
      if (id === null || id === undefined) return;
      const promise = inflight.get(id);
      if (promise) {
        if (error) promise.reject(new Error(error));
        else promise.resolve(result);
        inflight.delete(id);
      }
    });
    wt.on('error', error => logger.error({ error }, 'DB worker thread failed'));
    wt.on('exit', code => {
      if (worker !== wt) return;
      if (code !== 0) {
        console.error(`DB worker thread stopped with exit code ${code}`);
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

  initPromise = new Promise<boolean>((resolve, reject) => {
    const w = getWorker() as unknown as MinimalMessenger;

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

    const onInit = (msg: { type: string; error?: string }) => {
      if (msg.type === 'init-success') {
        isInitialized = true;
        clearTimeout(timeout);
        w.off?.('message', onInit);
        resolve(true);
      } else if (msg.type === 'init-error') {
        clearTimeout(timeout);
        w.off?.('message', onInit);
        reject(new Error(msg.error || 'Unknown error'));
      }
    };
    w.on('message', onInit);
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
    if (worker !== session) {
      reject(new Error('Database worker terminated during operation'));
      return;
    }

    const id = nextId++;
    const envelope: WorkerEnvelope = { id, type, sql, params };
    const w = session as unknown as MinimalMessenger;
    const onSendError = (error: unknown) => {
      inflight.delete(id);
      reject(error);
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

async function stopWorker(session: Worker | ChildProcess, retire: boolean): Promise<void> {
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
  stoppingWorker = withShutdownDeadline(stopped, retire ? 'retirement' : 'close');
  return stoppingWorker;
}

function withShutdownDeadline(
  stopped: Promise<void>,
  action: 'retirement' | 'close'
): Promise<void> {
  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Database worker ${action} timed out after ${SHUTDOWN_GRACE_MS}ms`));
    }, SHUTDOWN_GRACE_MS);
    timer.unref();
  });
  return Promise.race([stopped, deadline]).finally(() => clearTimeout(timer));
}

function retireWorker(session: Worker | ChildProcess): Promise<void> {
  return stopWorker(session, true);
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
