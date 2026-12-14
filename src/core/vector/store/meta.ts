import { invalidateContinuations } from '../../security/continuations';
import { getEnvironment } from '../../../config/environment';
import { invalidateIndexes, requireRetention } from '../../security/policy';
import { DatabaseError } from '../../../mcp/errors';
import {
  promisifyAll,
  promisifyRunParams,
  promisifyRun,
  type DuckDbConnectionLike,
} from './connection';
import type pino from 'pino';
import { createChildLogger, withTiming } from '../../../utils/logger';
import { getPool } from './pool';

// v1 wrote unit directions through DuckDB's lossy DECIMAL -> FLOAT cast.
const embeddingFormat = 'unit-v2';

// Standalone configuration has only model and width in meta. Its schema
// marker can certify an empty table, never previously stored rows.
async function emptyTableFormat(conn: DuckDbConnectionLike) {
  const [table] = await promisifyAll<{ format: string | null }>(
    conn,
    `SELECT comment AS format FROM duckdb_tables()
     WHERE database_name = current_database() AND schema_name = current_schema()
       AND table_name = 'chunks'
       AND NOT EXISTS (SELECT 1 FROM meta WHERE key='embedding_format')
       AND NOT EXISTS (SELECT 1 FROM chunks)`
  );
  return table?.format;
}

export async function markFirstEmbeddingWrite(conn: DuckDbConnectionLike) {
  if ((await emptyTableFormat(conn)) === embeddingFormat) {
    await promisifyRunParams(conn, 'INSERT INTO meta(key, value) VALUES (?, ?)', [
      'embedding_format',
      embeddingFormat,
    ]);
  }
}

export async function ensureEmbeddingConfig(
  modelName: string,
  dimension: number,
  opts?: { correlationId?: string }
): Promise<void> {
  requireRetention();
  const log = opts?.correlationId ? createChildLogger(opts.correlationId) : undefined;
  const deployment = getEnvironment();
  const pool = await getPool(opts);
  const recreated = await pool.runInTransaction(conn =>
    ensureEmbeddingConfigOnConnection(conn, modelName, dimension, log)
  );
  if (recreated && deployment === getEnvironment()) invalidateIndexes();
}

export async function ensureEmbeddingConfigOnConnection(
  conn: DuckDbConnectionLike,
  modelName: string,
  dimension: number,
  log?: pino.Logger
): Promise<boolean> {
  return withTiming(
    log ?? (console as unknown as pino.Logger),
    'db.ensureEmbeddingConfig',
    async () => {
      const modelRows = await promisifyAll<{ value: string }>(
        conn,
        `SELECT value FROM meta WHERE key='embedding_model'`
      );
      const dimRows = await promisifyAll<{ value: string; format: string | null }>(
        conn,
        `SELECT value, (SELECT value FROM meta WHERE key='embedding_format') AS format
         FROM meta WHERE key='embedding_dim'`
      );

      requireRetention();
      const existingModel = modelRows[0]?.value;
      const existingDim = dimRows[0]?.value ? Number(dimRows[0].value) : undefined;

      if (existingModel && existingModel !== modelName) {
        throw new DatabaseError('model mismatch');
      }

      // Raw FLOAT rows cannot be repaired by normalizing the stored values.
      // Replace the model cache and its validators in the indexing transaction.
      let format = dimRows[0]?.format;
      if (existingDim === dimension && !format) format = await emptyTableFormat(conn);
      const needsChunksTable = existingDim !== dimension || format !== embeddingFormat;
      if (needsChunksTable) {
        if (existingDim !== undefined) {
          log?.warn({ existingDim, dimension, modelName }, 'Rebuilding embedding index');
          invalidateContinuations();
          await promisifyRun(conn, 'DELETE FROM documents');
        }
        if (existingDim === undefined) {
          log?.info({ dimension, modelName }, 'Creating chunks table for new model');
        }

        // Drop and recreate chunks table with correct dimension
        await promisifyRun(conn, `DROP TABLE IF EXISTS chunks;`);
        await promisifyRun(
          conn,
          `CREATE TABLE chunks (
               id TEXT PRIMARY KEY,
               url TEXT NOT NULL,
               section_path TEXT,
               text TEXT NOT NULL,
               tokens INTEGER NOT NULL,
               embedding FLOAT[${dimension}],
               provenance JSON,
               created_at TIMESTAMP DEFAULT now(),
               updated_at TIMESTAMP DEFAULT now()
             );`
        );
        await promisifyRun(conn, `COMMENT ON TABLE chunks IS '${embeddingFormat}'`);
        await promisifyRun(conn, `CREATE INDEX IF NOT EXISTS chunks_url_idx ON chunks(url);`);
        await promisifyRun(conn, "DELETE FROM meta WHERE key='embedding_format'");

        log?.info({ dimension, modelName }, 'Chunks table ready with correct embedding dimension');
      }

      // Update embedding configuration metadata
      if (!existingModel) {
        await promisifyRunParams(
          conn,
          `INSERT INTO meta(key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          ['embedding_model', modelName]
        );
      }
      if (needsChunksTable) {
        await promisifyRunParams(
          conn,
          `INSERT INTO meta(key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          ['embedding_dim', String(dimension)]
        );
      }
      return needsChunksTable;
    }
  );
}

export async function clearEmbeddingConfig(opts?: { correlationId?: string }): Promise<void> {
  requireRetention();
  const log = opts?.correlationId ? createChildLogger(opts.correlationId) : undefined;
  const deployment = getEnvironment();
  const pool = await getPool(opts);
  await withTiming(
    log ?? (console as unknown as pino.Logger),
    'db.clearEmbeddingConfig',
    async () =>
      pool.runInTransaction(async conn => {
        requireRetention();
        // Clear all embedding-related data for clean slate
        await promisifyRun(conn, `DROP TABLE IF EXISTS chunks;`);
        await promisifyRun(
          conn,
          `DELETE FROM meta WHERE key IN ('embedding_model','embedding_dim','embedding_format')`
        );

        log?.info({}, 'Cleared embedding configuration and chunks table');
      })
  );
  if (deployment === getEnvironment()) {
    invalidateContinuations();
    invalidateIndexes();
  }
}
