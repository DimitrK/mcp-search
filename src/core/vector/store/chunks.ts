import { invalidateContinuations } from '../../security/continuations';
import { runIndexWrite } from './indexWrite';
import { checkDocument, isQuarantined } from '../../security/persistence';
import {
  decide,
  parseProvenance,
  requireDecision,
  type Provenance,
} from '../../security/provenance';
import { boundedCosine, unitVector, validateVector } from '../validateVector';
import { DatabaseError, EmbeddingError } from '../../../mcp/errors';
import { chargeStoredChunks, chargeStoredVector } from '../../content/chunkBudget';
import { sha256Hex } from '../../../utils/contentHash';
import { getEnvironment } from '../../../config/environment';
import {
  requireRetention,
  admitRecord,
  indexGeneration,
  admittedIndexDimension,
  eligibleRecord,
  hasDecision,
  invalidateRecord,
  invalidateIndexes,
  reconcileDocument,
} from '../../security/policy';
import { promisifyRunParams, promisifyAll, type DuckDbConnectionLike } from './connection';
import type pino from 'pino';
import { createChildLogger, withTiming } from '../../../utils/logger';
import { getPool } from './pool';
import { ensureEmbeddingConfigOnConnection, markFirstEmbeddingWrite } from './meta';
import { documentFilter, getDocument, writeDocument, type DocumentRow } from './documents';

export interface ChunkRow {
  provenance?: Provenance;
  id: string;
  url: string;
  section_path?: string;
  text: string;
  tokens: number;
  embedding: number[];
}

type StoredChunk = Omit<ChunkRow, 'embedding'> & { embedding: number[] | null };

export interface SimilarChunkRow {
  provenance?: Provenance;
  embedded?: boolean;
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
  for (const url of new Set(chunks.map(chunk => chunk.url))) checkDocument(url);
  chargeStoredChunks(chunks);
  for (const chunk of chunks)
    chunk.provenance = requireDecision(
      chunk.provenance?.contentHash ?? sha256Hex(chunk.text),
      chunk.provenance
    );

  const log = opts?.correlationId ? createChildLogger(opts.correlationId) : undefined;
  const pool = await getPool(opts);
  const affected = new Set(chunks.map(chunk => chunk.url));
  await withTiming(log ?? (console as unknown as pino.Logger), 'db.upsertChunks', async () =>
    runIndexWrite(pool, async conn => {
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
      return {
        urls: affected,
        invalidate: () => {
          for (const url of affected) {
            invalidateRecord('index:' + url);
            invalidateContinuations(url);
          }
        },
      };
    })
  );
}

export async function replaceChunksForUrl(
  url: string,
  chunks: Omit<StoredChunk, 'url'>[],
  opts?: {
    correlationId?: string;
    embeddingConfig?: { modelName: string; dimension: number };
    document?: Omit<DocumentRow, 'url' | 'last_crawled'>;
  }
): Promise<void> {
  requireRetention();
  checkDocument(url);
  const deployment = getEnvironment();
  chargeStoredChunks(chunks);
  // Snapshot the width verified by the fixed-size FLOAT column on insert.
  // Empty replacements without an embedding config have nothing to rank.
  const dimension = opts?.embeddingConfig?.dimension ?? chunks[0]?.embedding?.length ?? 0;
  const identity =
    opts?.document?.content_hash ??
    chunks[0]?.provenance?.contentHash ??
    sha256Hex(JSON.stringify(chunks.map(row => [row.section_path, row.text])));
  let provenance = requireDecision(identity, opts?.document?.provenance);
  const rows = new Map<string, StoredChunk>();
  for (const chunk of chunks) {
    // Repeated text in the same section has the same ID. Keep its first position.
    if (chunk.provenance) {
      const inherited = requireDecision(identity, chunk.provenance);
      if (!inherited.embed) provenance = inherited;
    }
    if (chunk.embedding !== null) validateVector(chunk.embedding, dimension);
    if (!rows.has(chunk.id)) rows.set(chunk.id, { ...chunk, url });
  }
  for (const row of rows.values()) row.provenance = provenance;

  const log = opts?.correlationId ? createChildLogger(opts.correlationId) : undefined;
  const pool = await getPool(opts);
  let reset = false;
  const revoke = () => {
    if (reset) invalidateIndexes();
    else invalidateRecord('index:' + url);
    reconcileDocument(url, identity);
  };
  await withTiming(log ?? (console as unknown as pino.Logger), 'db.replaceChunksForUrl', () =>
    runIndexWrite(pool, async conn => {
      if (opts?.embeddingConfig) {
        const { modelName, dimension } = opts.embeddingConfig;
        reset = await ensureEmbeddingConfigOnConnection(conn, modelName, dimension, log);
      }

      await promisifyRunParams(conn, 'DELETE FROM chunks WHERE url = $1', [url]);
      await writeChunkBatches(conn, [...rows.values()], true);

      await writeDocument(conn, {
        ...opts?.document,
        content_hash: identity,
        provenance,
        url,
        last_crawled: new Date().toISOString(),
      });
      return { urls: [reset ? undefined : url], invalidate: revoke };
    })
  );
  if (deployment === getEnvironment()) {
    checkDocument(url);
    // A standalone schema installation does not attest to the model that
    // produced these rows. Keep document access separate from ranking.
    admitRecord('index:' + url, identity, {
      dimension: opts?.embeddingConfig ? dimension : 0,
      isIncomplete: !rows.size || [...rows.values()].some(row => row.embedding === null),
      cursorHash: opts?.document?.cursorHash,
    });
  }
}

// The first transaction installed every lexical row. Fill only missing
// vectors on that exact generation, preserving order and document validators.
export async function fillChunkEmbeddings(
  url: string,
  generation: ReturnType<typeof indexGeneration>,
  batch: { id: string; embedding: number[] }[],
  { isIncomplete }: { isIncomplete: boolean }
): Promise<void> {
  checkDocument(url);
  if (!generation?.dimension || !generation.incomplete)
    throw new DatabaseError('index_invalidated');
  const { identity, dimension, cursorHash } = generation;
  const params = batch.flatMap(({ id, embedding }) => {
    chargeStoredVector(embedding, false);
    return [id, unitVector(embedding, dimension)];
  });
  const pool = await getPool();
  await runIndexWrite(pool, async conn => {
    checkDocument(url);
    if (generation !== indexGeneration(url)) throw new DatabaseError('index_invalidated');
    const changed = await promisifyAll(
      conn,
      `UPDATE chunks SET embedding = source.vector
       FROM (VALUES ${batch.map(() => '(?, ?)').join(',')}) AS source(id, vector)
       WHERE chunks.url = ? AND chunks.id = source.id AND chunks.embedding IS NULL
       RETURNING chunks.id`,
      [...params, url]
    );
    if (changed.length !== batch.length || generation !== indexGeneration(url))
      throw new DatabaseError('index_invalidated');
    return { urls: [url], invalidate: () => invalidateRecord('index:' + url) };
  });
  checkDocument(url);
  admitRecord('index:' + url, identity, { dimension, isIncomplete, cursorHash });
}

async function writeChunkBatches(
  conn: DuckDbConnectionLike,
  chunks: StoredChunk[],
  ordered: boolean
): Promise<void> {
  requireRetention();
  const batchSize = 100;
  const insert = ordered ? 'INSERT' : 'INSERT OR REPLACE';
  const columns = `id, url, section_path, text, tokens, embedding${ordered ? ', created_at, provenance' : ''}`;

  if (chunks.length) await markFirstEmbeddingWrite(conn);

  for (let start = 0; start < chunks.length; start += batchSize) {
    const batch = chunks.slice(start, start + batchSize);
    const embeddingDim = batch.find(row => row.embedding)?.embedding?.length || 1536;
    const values = batch
      .map((_, index) => {
        const base = index * 6;
        // DuckDB's default now() is constant within a transaction. Store the input order
        // in microsecond increments so document order is independent of physical row order.
        const timestamp = ordered
          ? `, CURRENT_TIMESTAMP::TIMESTAMP + INTERVAL ${start + index} MICROSECOND, $${batch.length * 6 + 1}`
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
      chunk.embedding === null || (!ordered && chunk.embedding.every(n => n === 0))
        ? null
        : unitVector(chunk.embedding, embeddingDim),
    ]);
    if (ordered) params.push(JSON.stringify(batch[0].provenance));
    await promisifyRunParams(conn, `${insert} INTO chunks(${columns}) VALUES ${values}`, params);
    if (!ordered) {
      // Standalone edits have no verified parent index. Keep the six typed
      // value bindings per row and stamp each text in the same transaction.
      await promisifyAll(
        conn,
        `UPDATE chunks SET provenance = source.decision
         FROM (VALUES ${batch.map(() => '(?, ?)').join(',')}) AS source(id,decision)
         WHERE chunks.id = source.id RETURNING chunks.id`,
        batch.flatMap(row => [row.id, JSON.stringify(row.provenance)])
      );
    }
  }
}

async function eligibleIndex(url: string) {
  const document = await getDocument(url);
  if (eligibleRecord('index:' + url, document?.content_hash)) return document;
}
export async function similaritySearch(
  url: string,
  embedding: number[],
  limit: number,
  _dimensionHint?: number
): Promise<SimilarChunkRow[]> {
  const dimension = admittedIndexDimension(url);
  if (!dimension || isQuarantined(url)) return [];
  const query = unitVector(embedding, dimension);
  const pool = await getPool();
  // Rebuilds use the same transaction queue. Read the hash and width in the
  // ranking snapshot, since a queued replacement can preserve the hash.
  return pool.runInTransaction(async conn => {
    if (!hasDecision('index:' + url)) return [];
    const filter = documentFilter(url, true);
    const [document] = await promisifyAll<{
      content_hash: string;
      provenance: string;
      embedding_dim?: string;
    }>(
      conn,
      `SELECT content_hash, provenance, (SELECT value FROM meta WHERE key='embedding_dim') AS embedding_dim ` +
        'FROM documents WHERE ' +
        filter.sql,
      filter.params
    );
    const identity = document?.content_hash;
    if (!eligibleRecord('index:' + url, identity)) return [];
    const provenance = parseProvenance(document.provenance);
    if (
      admittedIndexDimension(url) !== dimension ||
      (document.embedding_dim != null && Number(document.embedding_dim) !== dimension)
    )
      throw new EmbeddingError('Index dimension changed during ranking');
    // Widen the two identical FLOAT representations for accumulation only.
    // Distance can round two distinct similarities to the same value.
    // Break those ties and filter thresholds with the direct cosine.
    // documentFilter verified the provenance of every row in this snapshot.
    const sql = `WITH candidates AS (
       SELECT id, text, section_path, created_at,
              embedding::DOUBLE[${dimension}] AS doc, $3::DOUBLE[${dimension}] AS query_vector
       FROM chunks WHERE url = $1 AND embedding IS NOT NULL
     )
     SELECT id, text, section_path, array_cosine_similarity(doc, query_vector) AS score
     FROM candidates
     ORDER BY doc <=> query_vector, score DESC, created_at, id
     LIMIT $2`;
    const rows = await promisifyAll<SimilarChunkRow>(conn, sql, [url, limit, query]);
    return !isQuarantined(url) && eligibleRecord('index:' + url, identity)
      ? rows.map(row => ({ ...row, provenance, score: boundedCosine(row.score) }))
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
  const document = await eligibleIndex(url);
  if (!document) return [];
  const identity = document.content_hash;
  const log = opts?.correlationId ? createChildLogger(opts.correlationId) : undefined;
  const pool = await getPool(opts);

  return await withTiming(
    log ?? (console as unknown as pino.Logger),
    'db.getAllChunksByUrl',
    async () =>
      pool.withConnection(async conn => {
        const sql = `SELECT id, text, section_path, provenance, embedding IS NOT NULL AS embedded
         FROM chunks
         WHERE url = $1
         ORDER BY created_at ASC, rowid ASC`;
        const rows = await promisifyAll<Omit<SimilarChunkRow, 'score'>>(conn, sql, [url]);
        if (isQuarantined(url) || !eligibleRecord('index:' + url, identity)) return [];
        return rows.map(row => {
          const provenance = parseProvenance(row.provenance);
          if (!provenance || !decide(identity!, provenance).retain)
            throw new Error('unverified_record');
          return { ...row, provenance };
        });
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
