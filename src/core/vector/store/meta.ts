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
      const dimRows = await promisifyAll<{ value: string }>(
        conn,
        `SELECT value FROM meta WHERE key='embedding_dim'`
      );

      requireRetention();
      const existingModel = modelRows[0]?.value;
      const existingDim = dimRows[0]?.value ? Number(dimRows[0].value) : undefined;

      if (existingModel && existingModel !== modelName) {
        throw new DatabaseError('model mismatch');
      }

      // Dimension mismatch with same model indicates configuration change
      // With per-model DBs, we can safely recreate without losing other models' data
      if (existingDim !== undefined && existingDim !== dimension) {
        log?.warn(
          { existingDim, newDim: dimension, modelName },
          `Embedding dimension changed for model ${modelName} - recreating chunks table. ` +
            `This will delete all cached embeddings for this model.`
        );
        // The replacement table discards every URL's index for this model.
        // Remove its cached metadata and validators in the same transaction.
        await promisifyRun(conn, 'DELETE FROM documents');
      }

      // Handle chunks table creation/recreation
      const needsChunksTable = existingDim === undefined || existingDim !== dimension;

      if (needsChunksTable) {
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
               created_at TIMESTAMP DEFAULT now(),
               updated_at TIMESTAMP DEFAULT now()
             );`
        );
        await promisifyRun(conn, `CREATE INDEX IF NOT EXISTS chunks_url_idx ON chunks(url);`);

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
      if (existingDim === undefined || existingDim !== dimension) {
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
          `DELETE FROM meta WHERE key IN ('embedding_model','embedding_dim')`
        );

        log?.info({}, 'Cleared embedding configuration and chunks table');
      })
  );
  if (deployment === getEnvironment()) invalidateIndexes();
}
