import { invalidateContinuations } from '../../security/continuations';
import { checkDocument, isQuarantined, markQuarantined } from '../../security/persistence';
import { randomUUID } from 'node:crypto';
import {
  decide,
  parseProvenance,
  requireDecision,
  type Provenance,
} from '../../security/provenance';
import {
  requireRetention,
  eligibleRecord,
  hasDecision,
  reconcileDocument,
} from '../../security/policy';
import { promisifyRunParams, promisifyAll, type DuckDbConnectionLike } from './connection';
import type pino from 'pino';
import { createChildLogger, withTiming } from '../../../utils/logger';
import { getPool } from './pool';
import { runIndexWrite } from './indexWrite';
import type { PageMetadata } from '../../content/metadata';

export interface DocumentRow {
  // Only live continuations use the Markdown and title identity.
  cursorHash?: string;
  provenance?: Provenance;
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
  await withTiming(log ?? (console as unknown as pino.Logger), 'db.upsertDocument', () =>
    runIndexWrite(pool, async conn => {
      const hash = await writeDocument(conn, doc);
      return { urls: [doc.url], invalidate: () => reconcileDocument(doc.url, hash) };
    })
  );
}

// Apply the same decision before materializing any retained content or
// validators. An inconsistent derivative invalidates the complete index.
export function documentFilter(url: string, indexed: boolean) {
  const current = decide('');
  const sql = `url = ? AND ? AND (provenance->>'contentHash') = content_hash
    AND (provenance->>'scope') = ? AND (provenance->>'policyVersion') = ?
    AND (provenance->>'scannerVersion') = ? AND (provenance->>'classification') = 'public'
    AND (provenance->'retain') = 'true'::JSON AND (provenance->'quarantined') = 'false'::JSON`;
  const consistent = indexed
    ? ` AND NOT EXISTS (
    SELECT 1 FROM chunks c WHERE c.url = documents.url
    AND c.provenance IS DISTINCT FROM documents.provenance)`
    : '';
  return {
    sql: sql + consistent,
    params: [url, current.retain, current.scope, current.policyVersion, current.scannerVersion],
  };
}

// The transaction owner publishes invalidations only after COMMIT succeeds.
export async function writeDocument(conn: DuckDbConnectionLike, doc: DocumentRow): Promise<string> {
  requireRetention();
  checkDocument(doc.url);
  const hash = doc.content_hash ?? randomUUID();
  const provenance = requireDecision(hash, doc.provenance);
  invalidateContinuations(doc.url, doc.cursorHash ?? hash);
  await promisifyRunParams(
    conn,
    `INSERT OR REPLACE INTO documents(url, title, etag, last_modified, last_crawled, content_hash, metadata, provenance)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      doc.url,
      doc.title ?? null,
      doc.etag ?? null,
      doc.last_modified ?? null,
      doc.last_crawled ?? null,
      hash,
      doc.metadata ? JSON.stringify(doc.metadata) : null,
      JSON.stringify(provenance),
    ]
  );
  return hash;
}
export async function getDocument(
  url: string,
  opts?: { correlationId?: string; includeDimension?: boolean }
): Promise<DocumentRow | null> {
  requireRetention();
  if (isQuarantined(url)) return null;
  const pool = await getPool(opts);
  if (!hasDecision('index:' + url) && !hasDecision('http:' + url)) {
    await getDocumentProvenance(url);
    return null;
  }
  return await pool.withConnection(async conn => {
    const dimension = opts?.includeDimension
      ? ", (SELECT value FROM meta WHERE key='embedding_dim') AS embedding_dim"
      : '';
    const filter = documentFilter(url, !!hasDecision('index:' + url));
    const [row] = await promisifyAll<
      Omit<DocumentRow, 'provenance'> & { provenance: string; embedding_dim?: string }
    >(
      conn,
      `SELECT url, title, etag, last_modified, last_crawled, content_hash, metadata, provenance${dimension} FROM documents WHERE ${filter.sql}`,
      filter.params
    );
    if (!row || isQuarantined(url)) {
      reconcileDocument(url);
      return null;
    }
    const hash = row.content_hash;
    if (!eligibleRecord('index:' + url, hash) && !eligibleRecord('http:' + url, hash)) return null;
    const provenance = parseProvenance(row.provenance);
    const { embedding_dim, ...document } = row;
    return {
      ...document,
      provenance,
      ...(opts?.includeDimension && { embeddingDimension: Number(embedding_dim) }),
      metadata: parseMetadata(row.metadata),
    };
  });
}

// Read security state without exposing restricted text or validators. A legacy
// hash proves no origin. Persist the restrictive assessment once, on access.
export async function getDocumentProvenance(url: string) {
  requireRetention();
  if (isQuarantined(url)) return { ...decide(''), quarantined: true, retain: false, embed: false };
  const pool = await getPool();
  return pool.runInTransaction(async conn => {
    const [row] = await promisifyAll<{ content_hash: string | null; provenance: string | null }>(
      conn,
      'SELECT content_hash, provenance FROM documents WHERE url = ?',
      [url]
    );
    if (!row) return;
    if (row.provenance != null) return parseProvenance(row.provenance);
    const restricted: Provenance = {
      ...decide(row.content_hash ?? ''),
      classification: 'unknown',
      retain: false,
      embed: false,
    };
    for (const table of ['documents', 'chunks']) {
      await promisifyRunParams(
        conn,
        `UPDATE ${table} SET provenance = ? WHERE url = ? AND provenance IS NULL`,
        [JSON.stringify(restricted), url]
      );
    }
    return restricted;
  });
}

export async function quarantineDocument(url: string) {
  markQuarantined(url);
  reconcileDocument(url);
  await deleteDocument(url);
}

export async function deleteDocument(
  url: string,
  opts?: { correlationId?: string }
): Promise<void> {
  const pool = await getPool(opts);
  await runIndexWrite(pool, async conn => {
    await promisifyRunParams(conn, `DELETE FROM documents WHERE url = ?`, [url]);
    await promisifyRunParams(conn, `DELETE FROM chunks WHERE url = ?`, [url]);
    return {
      urls: [url],
      invalidate: () => {
        invalidateContinuations(url);
        reconcileDocument(url);
      },
    };
  });
}
