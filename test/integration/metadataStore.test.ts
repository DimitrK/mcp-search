import { DuckDBInstance } from '@duckdb/node-api';
import { Worker } from 'worker_threads';
import { mkdtempSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import { runSchema } from '../../src/core/vector/store/schema';
import type {
  DuckDbDatabaseLike,
  DuckDbConnectionLike,
} from '../../src/core/vector/store/connection';

const oldSchema =
  "CREATE TABLE documents (url TEXT PRIMARY KEY, title TEXT, etag TEXT, last_modified TEXT, last_crawled TIMESTAMP, content_hash TEXT); INSERT INTO documents(url, title) VALUES ('https://example.com', 'Old')";

test('9 existing database gains metadata column in inline and worker schema paths without recrawl', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.metadata-store-test-'));
  const oldSkip = process.env.SKIP_VSS_INSTALL;
  process.env.SKIP_VSS_INSTALL = '1';
  try {
    for (const mode of ['inline', 'worker']) {
      const path = join(dir, `${mode}.duckdb`);
      const instance = await DuckDBInstance.create(path);
      const connection = await instance.connect();
      await connection.run(oldSchema);
      connection.closeSync();
      if (mode === 'inline') {
        const adapter: DuckDbDatabaseLike = {
          connect: callback => {
            instance.connect().then(
              conn => {
                const adapted = {
                  run: (sql: string, done: (error: Error | null) => void) => {
                    conn.run(sql).then(
                      () => done(null),
                      error => done(error as Error)
                    );
                  },
                  all: (sql: string, done: (error: Error | null, rows?: unknown[]) => void) => {
                    conn.runAndReadAll(sql).then(
                      rows => done(null, rows.getRowObjects()),
                      error => done(error as Error)
                    );
                  },
                  close: () => conn.closeSync(),
                } as DuckDbConnectionLike;
                callback(null, adapted);
              },
              error => callback(error as Error, undefined as unknown as DuckDbConnectionLike)
            );
          },
        };
        await runSchema(adapter);
        await runSchema(adapter);
      } else {
        const worker = new Worker(resolve('src/core/vector/store/worker/db-worker.js'), {
          workerData: { dbPath: path },
        });
        const initialized = await new Promise<{ type: string; error?: string }>((done, fail) => {
          worker.once('message', done);
          worker.once('error', fail);
        });
        expect(initialized.type).toBe('init-success');
        const selected = await new Promise<{
          type: string;
          result: Array<Record<string, unknown>>;
        }>((done, fail) => {
          worker.once('message', done);
          worker.once('error', fail);
          worker.postMessage({
            id: 2,
            type: 'all',
            sql: 'SELECT url, title, metadata FROM documents',
          });
        });
        expect(selected.result).toMatchObject([
          { url: 'https://example.com', title: 'Old', metadata: null },
        ]);
        worker.postMessage({ id: 1, type: 'close' });
        await new Promise<void>(done => worker.once('exit', () => done()));
      }
      if (mode === 'inline') {
        const check = await instance.connect();
        const rows = await check.runAndReadAll('SELECT url, title, metadata FROM documents');
        expect(rows.getRowObjects()).toMatchObject([
          { url: 'https://example.com', title: 'Old', metadata: null },
        ]);
        check.closeSync();
      }
    }
  } finally {
    if (oldSkip === undefined) delete process.env.SKIP_VSS_INSTALL;
    else process.env.SKIP_VSS_INSTALL = oldSkip;
    rmSync(dir, { recursive: true, force: true });
  }
});
