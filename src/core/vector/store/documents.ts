import { invalidateContinuations } from '../../security/continuations';
import {
  requireRetention,
  eligibleRecord,
  hasDecision,
  invalidateRecord,
} from '../../security/policy';
import { promisifyRunParams, promisifyAll, type DuckDbConnectionLike } from './connection';
import type pino from 'pino';
import { createChildLogger, withTiming } from '../../../utils/logger';
import { getPool } from './pool';
import type { PageMetadata } from '../../content/metadata';

export interface DocumentRow {
  embeddingDimension?: number;
  url: string;
  title?: string;
  etag?: string;
  last_modified?: string;
  last_crawled?: string; // ISO string
  content_hash?: string;
  metadata?: PageMetadata | null;
}

function parseMetadata(value: unknown): PageMetadata | null {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as PageMetadata;
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' ? (value as PageMetadata) : null;
}

export async function upsertDocument(
  doc: DocumentRow,
  opts?: { correlationId?: string }
): Promise<void> {
  requireRetention();
  const log = opts?.correlationId ? createChildLogger(opts.correlationId) : undefined;
  const pool = await getPool(opts);
  await withTiming(log ?? (console as unknown as pino.Logger), 'db.upsertDocument', async () =>
    pool.runInTransaction(conn => writeDocument(conn, doc))
  );
}

function reconcileDocument(url: string, hash?: string) {
  for (const key of ['index:' + url, 'http:' + url]) {
    if (!eligibleRecord(key, hash)) invalidateRecord(key);
  }
}

export async function writeDocument(conn: DuckDbConnectionLike, doc: DocumentRow): Promise<void> {
  requireRetention();
  invalidateContinuations(doc.url, doc.content_hash);
  await promisifyRunParams(
    conn,
    `INSERT OR REPLACE INTO documents(url, title, etag, last_modified, last_crawled, content_hash, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      doc.url,
      doc.title ?? null,
      doc.etag ?? null,
      doc.last_modified ?? null,
      doc.last_crawled ?? null,
      doc.content_hash ?? null,
      doc.metadata ? JSON.stringify(doc.metadata) : null,
    ]
  );
  reconcileDocument(doc.url, doc.content_hash);
}
export async function getDocument(
  url: string,
  opts?: { correlationId?: string; includeDimension?: boolean }
): Promise<DocumentRow | null> {
  requireRetention();
  const pool = await getPool(opts);
  if (!hasDecision('index:' + url) && !hasDecision('http:' + url)) return null;
  return await pool.withConnection(async conn => {
    const dimension = opts?.includeDimension
      ? ", (SELECT value FROM meta WHERE key='embedding_dim') AS embedding_dim"
      : '';
    const rows = await promisifyAll<unknown>(
      conn,
      `SELECT url, title, etag, last_modified, last_crawled, content_hash, metadata${dimension} FROM documents WHERE url = ?`,
      [url]
    );
    if (!rows || rows.length === 0) return null;
    const row = rows[0];
    const hash = Array.isArray(row) ? row[5] : (row as DocumentRow).content_hash;
    if (!eligibleRecord('index:' + url, hash) && !eligibleRecord('http:' + url, hash)) return null;
    const index = opts?.includeDimension
      ? {
          embeddingDimension: Number(
            Array.isArray(row) ? row[7] : (row as Record<string, unknown>).embedding_dim
          ),
        }
      : {};
    if (Array.isArray(row)) {
      return {
        ...index,
        url: row[0] as string,
        title: row[1] as string | undefined,
        etag: row[2] as string | undefined,
        last_modified: row[3] as string | undefined,
        last_crawled: row[4] as string | undefined,
        content_hash: row[5] as string | undefined,
        metadata: parseMetadata(row[6]),
      };
    } else {
      const o = row as Record<string, unknown>;
      return {
        ...index,
        url: o.url as string,
        title: o.title as string | undefined,
        etag: o.etag as string | undefined,
        last_modified: o.last_modified as string | undefined,
        last_crawled: o.last_crawled as string | undefined,
        content_hash: o.content_hash as string | undefined,
        metadata: parseMetadata(o.metadata),
      };
    }
  });
}

export async function deleteDocument(
  url: string,
  opts?: { correlationId?: string }
): Promise<void> {
  const pool = await getPool(opts);
  await pool.runInTransaction(async conn => {
    await promisifyRunParams(conn, `DELETE FROM documents WHERE url = ?`, [url]);
    await promisifyRunParams(conn, `DELETE FROM chunks WHERE url = ?`, [url]);
    invalidateContinuations(url);
    reconcileDocument(url);
  });
}
