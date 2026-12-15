// Jest setup file for global test configuration
import { join } from 'node:path';

// Set test environment variables
process.env.NODE_ENV = 'test';
process.env.SEARCH_PROVIDER = 'google';
process.env.SEARCH_ENGINE_API_KEY = 'test-google-api-key';
process.env.GOOGLE_SEARCH_ENGINE_ID = 'test-search-engine-id';
process.env.EMBEDDING_SERVER_URL = 'https://test.embedding.server';
process.env.EMBEDDING_SERVER_API_KEY = 'test-embedding-api-key';
process.env.EMBEDDING_MODEL_NAME = 'text-embedding-ada-002';
process.env.DATA_DIR = join(process.env.MCP_TEST_DATABASE_ROOT!, process.env.JEST_WORKER_ID!);

// Global mocks for all tests
jest.mock('../src/utils/getTransport', () => ({
  getTransport: () => null,
}));

// Global test utilities can be added here

export {};
