import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mcpServer } from '../../../src/mcp/mcpServer';
import { ReadFromPageInput, ScreenshotInput, SearchInput } from '../../../src/mcp/schemas';
import baseline from '../../fixtures/tools-baseline.json';

jest.mock('../../../src/handlers', () => ({}));

test('tools/list publishes the three independently captured tool schemas', async () => {
  const client = new Client({ name: 'tool-parity-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  try {
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    expect(JSON.stringify(tools)).toBe(JSON.stringify(baseline.tools));
  } finally {
    await client.close();
  }
});

describe('runtime tool input parity', () => {
  const url = 'https://example.com';

  test('search applies runtime defaults and strips unknown keys', () => {
    expect(SearchInput.parse({ query: 'example', unknown: 'ignored' })).toStrictEqual({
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
    expect(ReadFromPageInput.parse({ url, unknown: true })).toStrictEqual({
      url,
      forceRefresh: false,
      maxResults: 8,
      includeMetadata: true,
    });
    expect(ReadFromPageInput.parse({ url, includeMetadata: false }).includeMetadata).toBe(false);
  });

  test('screenshots apply omitted defaults and preserve an explicit false', () => {
    expect(ScreenshotInput.parse({ url, unknown: true })).toStrictEqual({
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
