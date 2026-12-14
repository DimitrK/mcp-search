import { rmSync } from 'node:fs';
import process from 'node:process';

export default function databaseTeardown() {
  rmSync(globalThis.testDatabaseRoot, { recursive: true, force: true });
  delete process.env.MCP_TEST_DATABASE_ROOT;
}
