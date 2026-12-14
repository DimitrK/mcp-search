import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearEnvironmentCache } from '../dist/config/environment.js';
import { closeGlobalPool } from '../dist/core/vector/store/pool.js';

// A URL does not establish ownership. Keep development writes, including
// schema changes, entirely outside the operator's store.
export async function withTemporaryDatabase(work) {
  const previous = process.env.DATA_DIR;
  const directory = await mkdtemp(join(tmpdir(), 'mcp-search-'));
  process.env.DATA_DIR = directory;
  clearEnvironmentCache();
  try {
    return await work();
  } finally {
    try {
      await closeGlobalPool();
      await rm(directory, { recursive: true, force: true });
    } finally {
      if (previous === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previous;
      clearEnvironmentCache();
    }
  }
}
