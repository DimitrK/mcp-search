import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { getPool, closeGlobalPool } from '../../src/core/vector/store/pool';
import { promisifyAll, promisifyRun } from '../../src/core/vector/store/connection';

const timeout = Number(process.argv[2] ?? '2000');
Object.assign(process.env, {
  NODE_ENV: 'test',
  SEARCH_PROVIDER: 'duckduckgo',
  EMBEDDING_SERVER_URL: 'https://test.embedding.server',
  EMBEDDING_SERVER_API_KEY: 'test-key',
  EMBEDDING_MODEL_NAME: 'busy-worker-retirement',
  DATA_DIR: process.cwd(),
  VECTOR_DB_MODE: 'thread',
  VECTOR_DB_RESTART_ON_CRASH: 'true',
  VECTOR_DB_WORKER_PATH: fileURLToPath(
    new URL('../../src/core/vector/store/worker/db-worker.js', import.meta.url)
  ),
  WORKER_INIT_TIMEOUT_MS: '20000',
  REQUEST_TIMEOUT_MS: String(timeout),
  SKIP_VSS_INSTALL: '1',
});

try {
  const pool = await getPool();
  await pool.runInTransaction(async conn => {
    await promisifyRun(conn, 'SET threads = 1');
    await promisifyRun(conn, 'CREATE TABLE retirement_probe (id INTEGER)');
    await promisifyRun(conn, 'INSERT INTO retirement_probe VALUES (1)');
  });

  await assert.rejects(
    pool.runInTransaction(async conn => {
      await promisifyRun(conn, 'DELETE FROM retirement_probe');
      await promisifyAll(conn, 'SELECT sum(sqrt(i)) FROM range(2000000000) t(i)');
    }),
    { message: 'Worker operation timeout' }
  );

  const readRows = () =>
    pool.withConnection(conn => promisifyAll(conn, 'SELECT id FROM retirement_probe ORDER BY id'));
  assert.deepEqual(await readRows(), [{ id: 1 }]);
  await pool.runInTransaction(conn => promisifyRun(conn, 'INSERT INTO retirement_probe VALUES (2)'));
  assert.deepEqual(await readRows(), [{ id: 1 }, { id: 2 }]);
  console.log(`timeout=${timeout}ms; committed rows after retirement=[1]; after next write=[1,2]`);
} finally {
  await closeGlobalPool();
}
