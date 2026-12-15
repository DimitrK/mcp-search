/* global process */
import { parentPort as threadParentPort, workerData, isMainThread } from 'worker_threads';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
import { setInterval, clearInterval } from 'node:timers';

const parentPort = isMainThread ? null : threadParentPort;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS documents (
  url TEXT PRIMARY KEY,
  title TEXT,
  etag TEXT,
  last_modified TEXT,
  last_crawled TIMESTAMP,
  content_hash TEXT,
  metadata JSON,
  provenance JSON
);
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  section_path TEXT,
  text TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  embedding FLOAT[1536],
  created_at TIMESTAMP DEFAULT now(),
  updated_at TIMESTAMP DEFAULT now(),
  provenance JSON
);
ALTER TABLE documents ADD COLUMN IF NOT EXISTS provenance JSON;
ALTER TABLE chunks ADD COLUMN IF NOT EXISTS provenance JSON;
CREATE INDEX IF NOT EXISTS chunks_url_idx ON chunks(url);
`;

if (!parentPort && typeof process.send !== 'function') {
  throw new Error('This script must be run as a worker thread or child process.');
}

const dbPath = (workerData && workerData.dbPath) || process.env.DB_PATH;
const cancelled = () => workerData?.cancelled && Atomics.load(workerData.cancelled, 0);

let duckdb;
let instance;
let conn;
const initialization = (async () => {
  try {
    // A retirement message can be queued before this thread starts listening.
    if (cancelled()) return;
    duckdb = await import('@duckdb/node-api');
    const { DuckDBInstance } = duckdb;
    // 0 = starting, 1 = cancelled, 2 = native code may own a database.
    if (workerData?.cancelled && Atomics.compareExchange(workerData.cancelled, 0, 0, 2) !== 0)
      return;
    mkdirSync(dirname(dbPath), { recursive: true });
    instance = await DuckDBInstance.create(dbPath, {
      allow_unsigned_extensions: 'true',
    });
    conn = await instance.connect();
    await conn.run(SCHEMA);
    const metadataColumn = await conn.runAndReadAll(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'documents' AND column_name = 'metadata'"
    );
    if (metadataColumn.getRowObjects().length === 0)
      await conn.run('ALTER TABLE documents ADD COLUMN metadata JSON');

    // Persist legacy ALTERs before a worker can be retired during a query.
    await conn.run('CHECKPOINT');

    (parentPort ? parentPort.postMessage.bind(parentPort) : process.send.bind(process))({
      type: 'init-success',
    });
  } catch {
    (parentPort ? parentPort.postMessage.bind(parentPort) : process.send.bind(process))({
      type: 'init-error',
      error: 'database_failed',
    });
  }
})().catch(() => {
  (parentPort ? parentPort.postMessage.bind(parentPort) : process.send.bind(process))({
    type: 'init-error',
    error: 'database_failed',
  });
});

const convertToPositionalParams = sql => {
  let paramIndex = 1;
  return sql.replace(/\?/g, () => `$${paramIndex++}`);
};

const onMessage = async msg => {
  const { id, type, sql, params } = msg;
  if (type === 'close') {
    try {
      closeDatabase();
      (parentPort ? parentPort.postMessage.bind(parentPort) : process.send.bind(process))({
        id,
        type: 'close-success',
      });
    } finally {
      if (parentPort) parentPort.close();
      else process.exit(0);
    }
    return;
  }
  if (!conn) {
    (parentPort ? parentPort.postMessage.bind(parentPort) : process.send.bind(process))({
      id,
      type: 'error',
      error: 'Database not initialized',
    });
    return;
  }

  try {
    // IPC preserves component values but cannot preserve DuckDB classes.
    const types = [];
    const values = params?.map((value, i) => {
      if (!Array.isArray(value)) return value;
      types[i] = duckdb.ARRAY(duckdb.FLOAT, value.length);
      return duckdb.arrayValue(value);
    });
    if (type === 'run') {
      const sqlWithPositionalParams =
        params && params.length > 0 ? convertToPositionalParams(sql) : sql;
      await conn.run(sqlWithPositionalParams, values?.length ? values : undefined, types);
      (parentPort ? parentPort.postMessage.bind(parentPort) : process.send.bind(process))({
        id,
        type: 'run-success',
        result: null,
      });
    } else if (type === 'all') {
      const sqlWithPositionalParams =
        params && params.length > 0 ? convertToPositionalParams(sql) : sql;
      const rs = await conn.runAndReadAll(
        sqlWithPositionalParams,
        values?.length ? values : undefined,
        types
      );
      const arr = rs.getRowObjects();
      const rows = arr.map(row => {
        const o = {};
        for (const [k, v] of Object.entries(row)) {
          o[k.toLowerCase()] = v;
        }
        return o;
      });
      const payload = parentPort
        ? rows
        : JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      (parentPort ? parentPort.postMessage.bind(parentPort) : process.send.bind(process))({
        id,
        type: 'all-success',
        result: payload,
      });
    }
  } catch (error) {
    (parentPort ? parentPort.postMessage.bind(parentPort) : process.send.bind(process))({
      id,
      type: 'error',
      error: /^INTERRUPT Error: Interrupted!/.test(error.message)
        ? 'database_interrupted'
        : 'database_failed',
    });
  }
};

function closeDatabase() {
  try {
    conn?.closeSync();
  } finally {
    instance?.closeSync();
  }
}

// Even if the caller times out waiting for a statement, finish it before starting the next one.
let pending = initialization;
let retiring = false;
const enqueueMessage = msg => {
  if (retiring) return;
  if (msg.type === 'retire' && parentPort) {
    retiring = true;
    // Interrupt outside the queue. A parameterized query can move from preparation
    // to execution after the first interrupt, so keep interrupting until it settles.
    conn?.interrupt();
    const interrupt = setInterval(() => conn?.interrupt(), 25);
    void pending.finally(() => {
      clearInterval(interrupt);
      try {
        closeDatabase();
      } finally {
        parentPort.close();
      }
    });
    return;
  }
  pending = pending.then(() => {
    if (!retiring) return onMessage(msg);
  });
};
if (parentPort) parentPort.on('message', enqueueMessage);
else process.on('message', enqueueMessage);
