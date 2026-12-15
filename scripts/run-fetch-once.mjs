#!/usr/bin/env node
import { withTemporaryDatabase } from './temporary-database.mjs';
import { fetchAndPersistDocument } from '../dist/core/content/httpFetchAndPersist.js';
import dotenv from 'dotenv';

dotenv.config();

async function main() {
  const mode = (process.env.VECTOR_DB_MODE || 'inline').toLowerCase();
  console.log(`[fetch-once] db-mode=${mode}`);
  console.error('[fetch-once] start');
  const url = process.argv[2];
  if (!url) {
    console.error('Usage: node scripts/run-fetch-once.mjs <url>');
    process.exit(1);
  }
  process.env.SKIP_VSS_INSTALL = '1';
  const res = await withTemporaryDatabase(() => fetchAndPersistDocument(url));
  console.error('[fetch-once] fetch done');
  console.log(JSON.stringify(res, null, 2));
  console.error('[fetch-once] done');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
