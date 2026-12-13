import '../../fixtures/publicDeployment';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mcpServer } from '../../../src/mcp/mcpServer';
import {
  ReadFromPageInput,
  ReadFromPageOutput,
  ScreenshotInput,
  SearchInput,
  SearchProviderItemMinimal,
} from '../../../src/mcp/schemas';
import baseline from '../../fixtures/tools-baseline.json';

jest.mock('../../../src/handlers', () => ({}));
jest.mock('../../../src/core/security/capabilities', () => ({
  capabilityState: () => ({
    capabilities: {
      httpExtraction: true,
      browserExtraction: true,
      screenshots: true,
      semanticSearch: true,
    },
    reasons: {},
  }),
}));

describe('tools/list schema parity', () => {
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
    client = undefined;
  });

  test('publishes the three independently captured tool schemas', async () => {
    client = new Client({ name: 'tool-parity-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    expect(JSON.stringify(tools)).toBe(JSON.stringify(baseline.tools));
  });
});

describe('runtime tool input parity', () => {
  test('search applies runtime defaults and rejects unknown keys', () => {
    expect(SearchInput.safeParse({ query: 'example', unknown: 'ignored' }).success).toBe(false);
    expect(SearchInput.parse({ query: 'example' })).toStrictEqual({
      query: 'example',
      resultsPerQuery: 5,
      includeMetadata: false,
    });
    expect(
      SearchInput.parse({ query: 'example', minimal: false, enableSimilaritySearch: false })
    ).toStrictEqual({
      query: 'example',
      resultsPerQuery: 5,
      includeMetadata: false,
      minimal: false,
      enableSimilaritySearch: false,
    });
  });

  test('page reads apply omitted defaults and preserve an explicit false', () => {
    const url = 'https://example.com/read-tool-parity';
    expect(ReadFromPageInput.safeParse({ url, unknown: true }).success).toBe(false);
    expect(ReadFromPageInput.parse({ url })).toStrictEqual({
      url,
      forceRefresh: false,
      maxResults: 8,
      includeMetadata: true,
    });
    expect(ReadFromPageInput.parse({ url, includeMetadata: false }).includeMetadata).toBe(false);
  });

  test('screenshots apply omitted defaults and preserve an explicit false', () => {
    const url = 'https://example.com/screenshot-tool-parity';
    expect(ScreenshotInput.safeParse({ url, unknown: true }).success).toBe(false);
    expect(ScreenshotInput.parse({ url })).toStrictEqual({
      url,
      capture: 'viewport',
      width: 1280,
      height: 800,
      quality: 80,
      dismissOverlays: true,
    });
    expect(ScreenshotInput.parse({ url, dismissOverlays: false }).dismissOverlays).toBe(false);
  });
});

test.each([
  ['search result link', SearchProviderItemMinimal.shape.link, ' https://example.com/search-link '],
  ['page read URL', ReadFromPageOutput.shape.url, ' https://example.com/read-url '],
] as const)('the output schema preserves the original %s text', (_field, schema, url) => {
  expect(schema.parse(url)).toBe(url);
  expect(schema.safeParse('invalid URL').success).toBe(false);
});
