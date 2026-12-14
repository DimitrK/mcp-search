import { invalidateContinuations } from '../../security/continuations';
import { boundedCosine, unitVector, validateVector } from '../validateVector';
import { EmbeddingError } from '../../../mcp/errors';
import { chargeStoredChunks } from '../../content/chunkBudget';
import { randomUUID } from 'node:crypto';
import { getEnvironment } from '../../../config/environment';
import {
  requireRetention,
  admitRecord,
  admittedIndexDimension,
  eligibleRecord,
  hasDecision,
  invalidateRecord,
  invalidateIndexes,
} from '../../security/policy';
import { promisifyRunParams, promisifyAll, type DuckDbConnectionLike } from './connection';
import type pino from 'pino';
import { createChildLogger, withTiming } from '../../../utils/logger';
import { getPool } from './pool';
import { ensureEmbeddingConfigOnConnection, markFirstEmbeddingWrite } from './meta';
import { getDocument, writeDocument, type DocumentRow } from './documents';

export interface ChunkRow {
  id: string;
  url: string;
  section_path?: string;
  text: string;
  tokens: number;
  embedding: number[];
}

export interface SimilarChunkRow {
  id: string;
  text: string;
  section_path?: string;
  score: number;
}

export async function upsertChunks(
  chunks: ChunkRow[],
  opts?: { correlationId?: string }
): Promise<void> {
  requireRetention();
  if (chunks.length === 0) return;
  chunks = chunks.map(chunk => ({ ...chunk }));
  chargeStoredChunks(chunks);

  const log = opts?.correlationId ? createChildLogger(opts.correlationId) : undefined;
  const pool = await getPool(opts);
  const affected = new Set(chunks.map(chunk => chunk.url));
  await withTiming(log ?? (console as unknown as pino.Logger), 'db.upsertChunks', async () =>
    pool.runInTransaction(async conn => {
      // The primary key is the ID. Capture existing owners before any batch
      // can replace a row, even when its supplied URL differs.
      for (let start = 0; start < chunks.length; start += 100) {
        const ids = chunks.slice(start, start + 100).map(chunk => chunk.id);
        const owners = await promisifyAll<{ url: string }>(
          conn,
          `SELECT DISTINCT url FROM chunks WHERE id IN (${ids.map(() => '?').join(', ')})`,
          ids
        );
        for (const owner of owners) affected.add(owner.url);
      }
      await writeChunkBatches(conn, chunks, false);
    })
  );
  for (const url of affected) {
    invalidateRecord('index:' + url);
    invalidateContinuations(url);
  }
}

export async function replaceChunksForUrl(
  url: string,
  chunks: Omit<ChunkRow, 'url'>[],
  opts?: {
    correlationId?: string;
    embeddingConfig?: { modelName: string; dimension: number };
    document?: Omit<DocumentRow, 'url' | 'last_crawled'>;
  }
): Promise<void> {
  requireRetention();
  const deployment = getEnvironment();
  chargeStoredChunks(chunks);
  // Snapshot the width verified by the fixed-size FLOAT column on insert.
  // Empty replacements without an embedding config have nothing to rank.
  const dimension = opts?.embeddingConfig?.dimension ?? chunks[0]?.embedding?.length ?? 0;
  const identity = opts?.document?.content_hash ?? randomUUID();
  const rows = new Map<string, ChunkRow>();
  for (const chunk of chunks) {
    // Repeated text in the same section has the same ID. Keep its first position.
    validateVector(chunk.embedding, dimension);
    if (!rows.has(chunk.id)) rows.set(chunk.id, { ...chunk, url });
  }

  const log = opts?.correlationId ? createChildLogger(opts.correlationId) : undefined;
  const pool = await getPool(opts);
  const recreated = await withTiming(
    log ?? (console as unknown as pino.Logger),
    'db.replaceChunksForUrl',
    () =>
      pool.runInTransaction(async conn => {
        let reset = false;
        if (opts?.embeddingConfig) {
          const { modelName, dimension } = opts.embeddingConfig;
          reset = await ensureEmbeddingConfigOnConnection(conn, modelName, dimension, log);
        }

        await promisifyRunParams(conn, 'DELETE FROM chunks WHERE url = $1', [url]);
        await writeChunkBatches(conn, [...rows.values()], true);

        await writeDocument(conn, {
          ...opts?.document,
          content_hash: identity,
          url,
          last_crawled: new Date().toISOString(),
        });
        return reset;
      })
  );
  // A later insert may roll back the table replacement. Publish only after commit.
  if (deployment === getEnvironment()) {
    if (recreated) invalidateIndexes();
    // A standalone schema installation does not attest to the model that
    // produced these rows. Keep document access separate from ranking.
    admitRecord('index:' + url, identity, opts?.embeddingConfig ? dimension : 0);
  }
}

async function writeChunkBatches(
  conn: DuckDbConnectionLike,
  chunks: ChunkRow[],
  ordered: boolean
): Promise<void> {
  requireRetention();
  const batchSize = 100;
  const insert = ordered ? 'INSERT' : 'INSERT OR REPLACE';
  const columns = `id, url, section_path, text, tokens, embedding${ordered ? ', created_at' : ''}`;

  if (chunks.length) await markFirstEmbeddingWrite(conn);

  for (let start = 0; start < chunks.length; start += batchSize) {
    const batch = chunks.slice(start, start + batchSize);
    const embeddingDim = batch[0]?.embedding?.length || 1536;
    const values = batch
      .map((_, index) => {
        const base = index * 6;
        // DuckDB's default now() is constant within a transaction. Store the input order
        // in microsecond increments so document order is independent of physical row order.
        const timestamp = ordered
          ? `, CURRENT_TIMESTAMP::TIMESTAMP + INTERVAL ${start + index} MICROSECOND`
          : '';
        const fields = Array.from({ length: 6 }, (_, i) => '$' + (base + i + 1));
        return `(${fields.join(', ')}${timestamp})`;
      })
      .join(', ');
    const params = batch.flatMap(chunk => [
      chunk.id,
      chunk.url,
      chunk.section_path ?? null,
      chunk.text,
      chunk.tokens,
      // Unranked CRUD accepts a zero placeholder and invalidates admission.
      !ordered && chunk.embedding.every(n => n === 0)
        ? null
        : unitVector(chunk.embedding, embeddingDim),
    ]);
    await promisifyRunParams(conn, `${insert} INTO chunks(${columns}) VALUES ${values}`, params);
  }
}

async function eligibleIndex(url: string) {
  if (!hasDecision('index:' + url)) return;
  const document = await getDocument(url);
  if (eligibleRecord('index:' + url, document?.content_hash)) return document!.content_hash;
}
export async function similaritySearch(
  url: string,
  embedding: number[],
  limit: number,
  _dimensionHint?: number
): Promise<SimilarChunkRow[]> {
  const dimension = admittedIndexDimension(url);
  if (!dimension) return [];
  const query = unitVector(embedding, dimension);
  const pool = await getPool();
  // Rebuilds use the same transaction queue. Read the hash and width in the
  // ranking snapshot, since a queued replacement can preserve the hash.
  return pool.runInTransaction(async conn => {
    if (!hasDecision('index:' + url)) return [];
    const [document] = await promisifyAll<{ content_hash: string; embedding_dim?: string }>(
      conn,
      `SELECT content_hash, (SELECT value FROM meta WHERE key='embedding_dim') AS embedding_dim ` +
        'FROM documents WHERE url = ?',
      [url]
    );
    const identity = document?.content_hash;
    if (!eligibleRecord('index:' + url, identity)) return [];
    if (
      admittedIndexDimension(url) !== dimension ||
      (document.embedding_dim != null && Number(document.embedding_dim) !== dimension)
    )
      throw new EmbeddingError('Index dimension changed during ranking');
    // Widen the two identical FLOAT representations for accumulation only.
    // Distance can round two distinct similarities to the same value.
    // Break those ties and filter thresholds with the direct cosine.
    const sql = `WITH candidates AS (
       SELECT id, text, section_path, created_at,
              embedding::DOUBLE[${dimension}] AS doc, $3::DOUBLE[${dimension}] AS query_vector
       FROM chunks WHERE url = $1
     )
     SELECT id, text, section_path, array_cosine_similarity(doc, query_vector) AS score
     FROM candidates
     ORDER BY doc <=> query_vector, score DESC, created_at, id
     LIMIT $2`;
    const rows = await promisifyAll<SimilarChunkRow>(conn, sql, [url, limit, query]);
    return eligibleRecord('index:' + url, identity)
      ? rows.map(row => ({ ...row, score: boundedCosine(row.score) }))
      : [];
  });
}

/**
 * Retrieve all chunks for a given URL in document order (by creation timestamp).
 * Returns chunks without similarity scoring - useful for retrieving complete page content.
 *
 * @param url - The URL to retrieve chunks for
 * @param opts - Optional correlation ID for logging
 * @returns Array of chunks ordered by creation time (document flow order)
 */
export async function getAllChunksByUrl(
  url: string,
  opts?: { correlationId?: string }
): Promise<Omit<SimilarChunkRow, 'score'>[]> {
  requireRetention();
  const identity = await eligibleIndex(url);
  if (!identity) return [];
  const log = opts?.correlationId ? createChildLogger(opts.correlationId) : undefined;
  const pool = await getPool(opts);

  return await withTiming(
    log ?? (console as unknown as pino.Logger),
    'db.getAllChunksByUrl',
    async () =>
      pool.withConnection(async conn => {
        const sql = `SELECT id, text, section_path
         FROM chunks
         WHERE url = $1
         ORDER BY created_at ASC, rowid ASC`;
        const rows = await promisifyAll<Omit<SimilarChunkRow, 'score'>>(conn, sql, [url]);
        return eligibleRecord('index:' + url, identity) ? rows : [];
      })
  );
}

export async function deleteChunkById(id: string): Promise<void> {
  const pool = await getPool();
  await pool.withConnection(async conn => {
    const removed = await promisifyAll<{ url: string }>(
      conn,
      'DELETE FROM chunks WHERE id = ? RETURNING url',
      [id]
    );
    for (const row of removed) {
      invalidateRecord('index:' + row.url);
      invalidateContinuations(row.url);
    }
  });
}

export async function deleteChunksByUrl(url: string): Promise<void> {
  const pool = await getPool();
  await pool.withConnection(async conn => {
    await promisifyRunParams(conn, `DELETE FROM chunks WHERE url = ?`, [url]);
    invalidateRecord('index:' + url);
    invalidateContinuations(url);
  });
}
