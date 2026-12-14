import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

export default function databaseSetup() {
  const directory = mkdtempSync(join(tmpdir(), 'mcp-search-test-'));
  globalThis.testDatabaseRoot = directory;
  process.env.MCP_TEST_DATABASE_ROOT = directory;
}
