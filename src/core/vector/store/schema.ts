import { promisifyConnect, promisifyRun, promisifyAll, DuckDbDatabaseLike } from './connection';

export async function runSchema(db: DuckDbDatabaseLike): Promise<void> {
  const conn = await promisifyConnect(db);
  try {
    // DuckDB's built-in array distance operators require no extension download.
    await promisifyRun(conn, `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);`);
    await promisifyRun(
      conn,
      `CREATE TABLE IF NOT EXISTS documents (
         url TEXT PRIMARY KEY,
         title TEXT,
         etag TEXT,
         last_modified TEXT,
         last_crawled TIMESTAMP,
         content_hash TEXT,
         metadata JSON,
         provenance JSON
       );`
    );
    const metadataColumn = await promisifyAll(
      conn,
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'documents' AND column_name = 'metadata'`
    );
    if (metadataColumn.length === 0)
      await promisifyRun(conn, `ALTER TABLE documents ADD COLUMN metadata JSON`);
    // Get embedding dimension from meta table, default to 1536 for backward compatibility
    let embeddingDim = 1536;
    try {
      const dimRows = await promisifyAll<{ value: string }>(
        conn,
        `SELECT value FROM meta WHERE key='embedding_dim'`
      );
      if (dimRows && dimRows.length > 0) {
        embeddingDim = parseInt(dimRows[0].value, 10);
      }
    } catch {
      // Meta table might not exist yet, use default dimension
    }

    await promisifyRun(
      conn,
      `CREATE TABLE IF NOT EXISTS chunks (
         id TEXT PRIMARY KEY,
         url TEXT NOT NULL,
         section_path TEXT,
         text TEXT NOT NULL,
         tokens INTEGER NOT NULL,
         embedding FLOAT[${embeddingDim}],
         created_at TIMESTAMP DEFAULT now(),
         updated_at TIMESTAMP DEFAULT now(),
         provenance JSON
       );`
    );
    await promisifyRun(conn, 'ALTER TABLE documents ADD COLUMN IF NOT EXISTS provenance JSON');
    await promisifyRun(conn, 'ALTER TABLE chunks ADD COLUMN IF NOT EXISTS provenance JSON');
    await promisifyRun(conn, `CREATE INDEX IF NOT EXISTS chunks_url_idx ON chunks(url);`);

    // DuckDB cannot always replay legacy ALTERs after an abrupt shutdown.
    await promisifyRun(conn, 'CHECKPOINT');

    // Note: VSS extension in DuckDB uses table functions (vss_match, array_cosine_similarity)
    // instead of indexes for similarity search. No VSS index creation needed.
  } finally {
    conn.close();
  }
}
