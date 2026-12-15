import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Worker, WorkerOptions } from 'node:worker_threads';
import { getPool, closeGlobalPool } from '../../src/core/vector/store/pool';
import { promisifyAll, promisifyRun } from '../../src/core/vector/store/connection';
import { closeDb, connectToWorker } from '../../src/core/vector/store/worker/db-client';

const timeout = Number(process.argv[2] ?? '2000');
const scenario = process.argv[3] ?? 'interrupt';
const shutdown = scenario.startsWith('shutdown-');
const closeBeforeRetirement = scenario.startsWith('shutdown-before-retirement-');
const blocked = scenario === 'blocked' || scenario.includes('-blocked-');
const mode = scenario.endsWith('-process') ? 'process' : 'thread';
const blockedThread = blocked && mode === 'thread';
// After the query and rollback timeouts, allow up to one second for caller release.
const retirementBudget = 2 * timeout + 1000;
const pipeFallbackMs = retirementBudget + 1000;
const directory = mkdtempSync(join(tmpdir(), 'mcp-busy-worker-'));
const pipePath = join(directory, 'input.csv');
const workerPath = fileURLToPath(
  new URL('../../src/core/vector/store/worker/db-worker.js', import.meta.url)
);
const sql = blocked
  ? `SELECT * FROM read_csv('${pipePath}', columns = {'value': 'INTEGER'}, auto_detect=false, header=false)`
  : 'SELECT sum(sqrt(i)) FROM range(2000000000) t(i)';
const retirementTimeout = { message: 'Database worker retirement timed out after 500ms' };

Object.assign(process.env, {
  NODE_ENV: 'test',
  SEARCH_PROVIDER: 'duckduckgo',
  EMBEDDING_SERVER_URL: 'https://test.embedding.server',
  EMBEDDING_SERVER_API_KEY: 'test-key',
  EMBEDDING_MODEL_NAME: 'busy-worker-retirement',
  DATA_DIR: directory,
  VECTOR_DB_MODE: mode,
  VECTOR_DB_RESTART_ON_CRASH: 'true',
  VECTOR_DB_WORKER_PATH: workerPath,
  WORKER_INIT_TIMEOUT_MS: '20000',
  REQUEST_TIMEOUT_MS: String(timeout),
  SKIP_VSS_INSTALL: '1',
});

const events = new EventEmitter();
let started = performance.now();
const trace = (event: string, at = performance.now()) =>
  console.log(`${Math.round(at - started)} ms ${event}`);
let workersStarted = 0;
let workersAlive = 0;
let retirementRequestedAt: number | undefined;
let firstWorkerExit: { at: number; code: number | null; signal?: NodeJS.Signals } | undefined;

function trackExit(worker: Worker | ChildProcess) {
  const first = ++workersStarted === 1;
  workersAlive++;
  worker.once('exit', (code: number | null, signal?: NodeJS.Signals) => {
    const at = performance.now();
    workersAlive--;
    if (first) firstWorkerExit = { at, code, signal };
    trace(`${mode} exited (${signal ? `signal ${signal}` : `code ${code}`})`, at);
    events.emit('exit');
  });
}

type Request = { id: number; type: string; sql?: string };
let queryId: number | undefined;
let queryError: string | undefined;

function observeRequest(message: Request) {
  if (message.sql === sql) {
    started = performance.now();
    queryId = message.id;
    events.emit('query');
  } else if (message.sql === 'ROLLBACK') {
    trace('rollback queued');
    events.emit('rollback');
  } else if (message.type === 'retire') {
    retirementRequestedAt = performance.now();
    trace('retirement requested', retirementRequestedAt);
    events.emit('retire');
  } else if (message.type === 'close') {
    trace('graceful close sent');
  }
}

function observeThread(thread: Worker) {
  trackExit(thread);
  const postMessage = thread.postMessage.bind(thread);
  thread.postMessage = (message: Request) => {
    postMessage(message);
    observeRequest(message);
  };
  thread.on('message', message => {
    if (queryId !== undefined && message.id === queryId) {
      queryError = message.error;
      if (queryError) trace(`DuckDB query rejected: ${queryError}`);
    }
  });
}

// Observe the real workers without counting Node's module loader threads.
const require = createRequire(import.meta.url);
if (mode === 'process') {
  const childProcess: typeof import('node:child_process') = require('node:child_process');
  childProcess.spawn = new Proxy(childProcess.spawn, {
    apply(spawn, receiver, args) {
      const child: ChildProcess = Reflect.apply(spawn, receiver, args);
      if (args[1]?.[0] === workerPath) {
        trackExit(child);
        child.send = new Proxy(child.send, {
          apply(send, receiver, args) {
            const sent = Reflect.apply(send, receiver, args);
            observeRequest(args[0]);
            return sent;
          },
        });
        const kill = child.kill.bind(child);
        child.kill = signal => {
          if (signal === 'SIGKILL') observeRequest({ id: -1, type: 'retire' });
          return kill(signal);
        };
      }
      return child;
    },
  });
} else {
  const workerThreads: typeof import('node:worker_threads') = require('node:worker_threads');
  workerThreads.Worker = class extends workerThreads.Worker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      super(filename, options);
      if (filename === workerPath) observeThread(this);
    }
  };
}
syncBuiltinESMExports();

async function openPipeWriter(): Promise<number> {
  // A nonblocking writer can open only once DuckDB is waiting at the other end.
  const deadline = performance.now() + 2000;
  for (;;) {
    try {
      return openSync(pipePath, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENXIO' || performance.now() >= deadline) {
        throw error;
      }
      await delay(5);
    }
  }
}

function traceRejection<T>(label: string, operation: Promise<T>): Promise<T> {
  return operation.catch(error => {
    trace(`${label} rejected: ${error.message}`);
    throw error;
  });
}

async function assertCallerReleased(
  label: string,
  operation: Promise<unknown>,
  errorAfterExit?: string
): Promise<void> {
  const calledAt = performance.now();
  let message: string | undefined;
  try {
    await operation;
  } catch (error) {
    assert.ok(error instanceof Error);
    message = error.message;
  }
  const releasedAt = performance.now();
  const exitedAt = firstWorkerExit?.at;
  const result = message === undefined ? 'resolved' : `rejected: ${message}`;
  const exit =
    exitedAt === undefined ? 'worker still alive' : `exit at ${Math.round(exitedAt - started)} ms`;
  trace(`${label} ${result} (held ${Math.round(releasedAt - calledAt)} ms, ${exit})`, releasedAt);

  assert.ok(
    retirementRequestedAt !== undefined,
    `${label} settled before retirement was requested`
  );
  assert.ok(releasedAt - calledAt < retirementBudget, `${label} exceeded the caller-release bound`);
  if (exitedAt === undefined) {
    // Allow for millisecond timer rounding when measuring from the send to the rejection.
    assert.ok(releasedAt - retirementRequestedAt >= 495, `${label} timed out before 500 ms`);
    assert.equal(message, retirementTimeout.message);
  } else {
    // Allow scheduling slack when the exit event and deadline timer are both ready.
    assert.ok(exitedAt - retirementRequestedAt < 750, `${label} waited for a late worker exit`);
    assert.equal(message, errorAfterExit);
  }
}

try {
  if (blocked) execFileSync('mkfifo', [pipePath]);
  const pool = await getPool();
  await pool.runInTransaction(async conn => {
    await promisifyRun(conn, 'SET threads = 1');
    await promisifyRun(conn, 'CREATE TABLE retirement_probe (id INTEGER)');
    await promisifyRun(conn, 'INSERT INTO retirement_probe VALUES (1)');
  });

  const oldSession = await connectToWorker();
  const readRows = (from = pool) =>
    from.withConnection(conn => promisifyAll(conn, 'SELECT id FROM retirement_probe ORDER BY id'));
  const query = once(events, 'query');
  const rollingBack = once(events, 'rollback');
  const retiring = once(events, 'retire');
  const exited = once(events, 'exit');
  started = performance.now();
  const writerRejected = assertCallerReleased(
    'writer',
    pool.runInTransaction(async conn => {
      await promisifyRun(conn, 'DELETE FROM retirement_probe');
      await promisifyAll(conn, sql);
    }),
    'Worker operation timeout'
  );
  void writerRejected.catch(() => {});
  const queueReaders = () =>
    Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => traceRejection(`reader ${i + 1}`, readRows()))
    );
  const assertReadersRejected = async (
    readers: ReturnType<typeof queueReaders>,
    message: string
  ) => {
    for (const result of await readers) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.message, message);
    }
  };

  if (shutdown) {
    const readers = queueReaders();
    let pipe: number | undefined;
    const releasePipe = () => {
      if (pipe === undefined) return;
      trace('released native I/O');
      try {
        if (workersAlive > 0) writeSync(pipe, '1\n');
      } finally {
        closeSync(pipe);
        pipe = undefined;
      }
    };
    if (blocked) {
      await query;
      pipe = await openPipeWriter();
    }
    const fallback = blocked ? setTimeout(releasePipe, pipeFallbackMs) : undefined;
    let closing: Promise<void> | undefined;
    try {
      if (closeBeforeRetirement) {
        await rollingBack;
        await delay(50);
        assert.equal(
          retirementRequestedAt,
          undefined,
          'close must start before rollback times out'
        );
      } else {
        await retiring;
      }
      trace('closeGlobalPool started');
      closing = assertCallerReleased('first close', closeGlobalPool());
      const totalWhenClosing = pool.getStats().total;
      await Promise.all([
        closing,
        writerRejected,
        assertReadersRejected(readers, 'Pool is closing'),
      ]);
      trace('writer and all 8 readers released');
      assert.ok(
        performance.now() - started < retirementBudget,
        'shutdown exceeded the retirement budget'
      );
      if (blocked) assert.notEqual(pipe, undefined, 'callers must settle before I/O is released');
      assert.equal(totalWhenClosing, 0, 'pool must stop accepting leases when shutdown starts');
      if (blockedThread) {
        assert.equal(workersAlive, 1);
        await assert.rejects(traceRejection('second close', closeGlobalPool()), retirementTimeout);
        await delay(90);
        assert.equal(workersAlive, 1);
        await assert.rejects(traceRejection('third close', closeGlobalPool()), retirementTimeout);
      }
    } finally {
      clearTimeout(fallback);
      releasePipe();
      if (closing) await exited;
    }
    await closeGlobalPool();
    trace('closeGlobalPool completed after exit');
    assert.equal(workersAlive, 0, 'a worker survived shutdown');
    assert.equal(workersStarted, 1, 'a replacement worker started during shutdown');
    trace(`shutdown ${mode}: 8 readers rejected; 0 workers alive`);
  } else if (scenario === 'blocked') {
    await query;
    let pipe: number | undefined = await openPipeWriter();
    const releasePipe = () => {
      if (pipe === undefined) return;
      trace('released native I/O');
      try {
        writeSync(pipe, '1\n');
      } finally {
        closeSync(pipe);
        pipe = undefined;
      }
    };
    const fallback = setTimeout(releasePipe, pipeFallbackMs);
    try {
      const readers = queueReaders();
      await retiring;
      await assert.rejects(oldSession.dbAll('SELECT 1'), /worker terminated/);
      trace('old session rejected');
      await writerRejected;
      await assertReadersRejected(readers, retirementTimeout.message);
      assert.notEqual(pipe, undefined, 'writer and readers must settle before I/O is released');
      assert.equal(workersAlive, 1);
      await assert.rejects(readRows(), retirementTimeout);
      assert.equal(workersStarted, 1, 'cannot start a replacement before the retired thread exits');
      trace('fresh acquisition rejected before exit');
    } finally {
      clearTimeout(fallback);
      releasePipe();
      await exited;
    }
  } else {
    await writerRejected;
    await exited;
  }

  assert.ok(firstWorkerExit, 'the original worker must exit');
  if (mode === 'thread') {
    assert.equal(firstWorkerExit.code, 0, 'the worker thread must exit cleanly');
  } else {
    assert.equal(firstWorkerExit.signal, 'SIGKILL', 'the worker process must be retired');
  }
  if (mode === 'thread' && !blocked) {
    assert.match(
      queryError ?? '',
      /^database_interrupted$/,
      'DuckDB must report native cancellation'
    );
  }

  const recoveredPool = await getPool();
  if (shutdown) assert.notEqual(recoveredPool, pool);
  assert.deepEqual(await readRows(recoveredPool), [{ id: 1 }]);
  await recoveredPool.runInTransaction(conn =>
    promisifyRun(conn, 'INSERT INTO retirement_probe VALUES (2)')
  );
  assert.deepEqual(await readRows(recoveredPool), [{ id: 1 }, { id: 2 }]);
  trace(`timeout=${timeout}ms; committed rows after retirement=[1]; after next write=[1,2]`);
} finally {
  try {
    await closeGlobalPool();
    await closeDb();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
