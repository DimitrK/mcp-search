import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mcpServer } from '../../../src/mcp/mcpServer';
import { ReadFromPageInput } from '../../../src/mcp/schemas';

jest.mock('../../../src/core/content/httpContentFetcher', () => ({ fetchUrl: jest.fn() }));
jest.mock('../../../src/core/vector/store/documents', () => ({ getDocument: jest.fn() }));

const client = new Client({ name: 'find-test', version: '1' });
const name = 'web.readFromPage';

beforeAll(async () => {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(remote);
  await client.connect(local);
});

afterAll(() => client.close());

test('published find is optional and preserves the entire legacy input contract', async () => {
  const tool = (await client.listTools()).tools.find(tool => tool.name === name)!;
  // Compare all validation keywords, so this covers every old payload, including arrays.
  const schema = JSON.parse(
    JSON.stringify(tool.inputSchema, (key, value) => (key === 'description' ? undefined : value))
  );
  const [initial, continuation] = schema.oneOf;
  expect(continuation.required).toEqual(['cursor']);
  const { find, ...properties } = initial.properties;
  expect({ ...initial, properties }).toEqual({
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['url'],
    additionalProperties: false,
    properties: {
      url: { type: 'string' },
      query: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
      forceRefresh: { type: 'boolean', default: false },
      maxResults: { type: 'integer', minimum: 1, maximum: 50, default: 8 },
      includeMetadata: { type: 'boolean', default: true },
    },
  });
  expect(find).toMatchObject({
    type: 'object',
    required: ['pattern'],
    properties: {
      pattern: { type: 'string', maxLength: 1024 },
      caseSensitive: { default: false },
      wholeWord: { default: false },
      contextChars: { minimum: 0, maximum: 400, default: 120 },
      maxResults: { minimum: 1, maximum: 100, default: 20 },
    },
  });
});

test('limits supplementary characters to 1024 UTF-16 code units through MCP', async () => {
  const url = 'https://example.com';
  const pattern = '😀'.repeat(512);
  expect(ReadFromPageInput.parse({ url, find: { pattern } }).find?.pattern).toBe(pattern);
  await expect(
    client.callTool({ name, arguments: { url, find: { pattern: pattern + '😀' } } })
  ).rejects.toMatchObject({
    code: -32602,
    data: {
      issues: [
        {
          path: ['find', 'pattern'],
          code: 'out_of_bounds',
          message: expect.stringContaining('1024 UTF-16 code units'),
        },
      ],
    },
  });
});

test.each([
  ['missing pattern', { find: {} }, ['find', 'pattern']],
  ['empty pattern', { find: { pattern: '' } }, ['find', 'pattern']],
  ['blank pattern', { find: { pattern: ' \t\n' } }, ['find', 'pattern']],
  ['long pattern', { find: { pattern: 'a'.repeat(1025) } }, ['find', 'pattern']],
  ['negative context', { find: { pattern: 'x', contextChars: -1 } }, ['find', 'contextChars']],
  ['large context', { find: { pattern: 'x', contextChars: 401 } }, ['find', 'contextChars']],
  ['zero limit', { find: { pattern: 'x', maxResults: 0 } }, ['find', 'maxResults']],
  ['large limit', { find: { pattern: 'x', maxResults: 101 } }, ['find', 'maxResults']],
  ['query alongside find', { find: { pattern: 'x' }, query: [] }, ['query']],
] as const)('rejects %s through MCP InvalidParams', async (_label, args, path) => {
  await expect(
    client.callTool({ name, arguments: { url: 'https://example.com', ...args } })
  ).rejects.toMatchObject({ code: -32602, data: { issues: [{ path }] } });
});
