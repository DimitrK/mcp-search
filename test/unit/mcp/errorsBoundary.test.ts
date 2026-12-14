import { onCancel } from '../../../src/core/security/budget';
import { beginRead } from '../../../src/core/security/continuations';
import { readPage } from '../../../src/mcp/results/pages';
import { holdClaim } from '../../../src/transport/deliveryGuard';
import { failure } from '../../../src/mcp/results/publish';
import { z as zod3 } from 'zod/v3';
import { mcpServer } from '../../../src/mcp/mcpServer';
import { handleReadFromPage, handleScreenshot, handleWebSearch } from '../../../src/handlers';
import { invalidToolArguments } from '../../../src/mcp/invalidToolArguments';
import { ReadFromPageInput, ScreenshotInput, SearchInput } from '../../../src/mcp/schemas';
import { toToolError, toolErrorCodes } from '../../../src/core/errors';

jest.mock('../../../src/handlers', () => ({
  handleReadFromPage: jest.fn(),
  handleWebSearch: jest.fn(),
  handleScreenshot: jest.fn(),
}));

const boundary = (
  mcpServer as unknown as {
    _requestHandlers: Map<string, (request: unknown) => Promise<unknown>>;
  }
)._requestHandlers.get('tools/call')!;
const callTool = (name: string, args: unknown) =>
  boundary({ method: 'tools/call', params: { name, arguments: args } });
const callRead = (args: unknown) => callTool('web.readFromPage', args);

const validationCases = [
  {
    tool: 'web.readFromPage',
    args: {},
    message: 'url: Required',
    issues: [{ path: ['url'], code: 'required', message: 'Required' }],
  },
  {
    tool: 'web.readFromPage',
    args: { url: 123 },
    message: 'url: Expected string, received number',
    issues: [{ path: ['url'], code: 'invalid_type', message: 'Expected string, received number' }],
  },
  {
    tool: 'web.screenshot',
    args: { url: 'https://example.com', width: 319, capture: 'desktop' },
    message: 'capture: Expected an allowed value, width: Value is out of bounds',
    issues: [
      { path: ['capture'], code: 'invalid_value', message: 'Expected an allowed value' },
      { path: ['width'], code: 'out_of_bounds', message: 'Value is out of bounds' },
    ],
  },
  {
    tool: 'web.screenshot',
    args: { url: 'https://example.com/viewport', width: 319, height: 239 },
    message: 'height: Value is out of bounds, width: Value is out of bounds',
    issues: [
      { path: ['height'], code: 'out_of_bounds', message: 'Value is out of bounds' },
      { path: ['width'], code: 'out_of_bounds', message: 'Value is out of bounds' },
    ],
  },
  {
    tool: 'web.screenshot',
    args: { url: 'https://example.com', width: JSON.parse('1e999') },
    message: 'width: Expected an integer, received a non-finite number',
    issues: [
      {
        path: ['width'],
        code: 'invalid_type',
        message: 'Expected an integer, received a non-finite number',
      },
    ],
  },
  {
    tool: 'web.screenshot',
    args: { url: 'https://example.com', width: 1.5 },
    message: 'width: Expected an integer',
    issues: [{ path: ['width'], code: 'invalid_type', message: 'Expected an integer' }],
  },
  {
    tool: 'web.search',
    args: { query: false },
    message: 'query: Value does not match any allowed type',
    issues: [
      { path: ['query'], code: 'invalid_union', message: 'Value does not match any allowed type' },
    ],
  },
  {
    tool: 'web.search',
    args: { query: [17, false] },
    message:
      'query[0]: Expected string, received number, query[1]: Expected string, received boolean',
    issues: [
      { path: ['query', 0], code: 'invalid_type', message: 'Expected string, received number' },
      { path: ['query', 1], code: 'invalid_type', message: 'Expected string, received boolean' },
    ],
  },
] as const;

describe('MCP error boundary', () => {
  async function checkPublishedClaim({ shouldInvalidate }: { shouldInvalidate: boolean }) {
    const url = 'https://example.test/article';
    const query = 'missing';
    let checkedAfterCleanup = false;
    jest.mocked(handleReadFromPage).mockImplementationOnce(async () => {
      const result = readPage(
        {
          generation: beginRead(url),
          hash: 'fixture',
          input: { url, query, maxResults: 1, forceRefresh: false, includeMetadata: false },
          payload: {
            sourceId: 's1',
            url,
            title: null,
            lastCrawled: '2026-01-01T00:00:00.000Z',
            queries: [
              { query, method: 'hybrid', outcome: 'no_match', note: 'no_match', results: [] },
            ],
            note: 'no_relevant_content',
          },
          retrieval: {
            method: 'hybrid',
            lexicalCoverage: 'complete',
            semanticCoverage: 'complete',
            embeddedChunks: 2,
            totalChunks: 2,
          },
        },
        'direct'
      );
      let cleanedUp = false;
      holdClaim(result, () => {
        if (!cleanedUp) return;
        checkedAfterCleanup = true;
        if (shouldInvalidate) throw new Error('index_invalidated');
      });
      onCancel(async () => {
        cleanedUp = true;
      });
      return result;
    });

    // Inspect the SDK fields before the serializer gets another chance to check the claim.
    const response = (await callRead({ url, query })) as {
      isError?: boolean;
      structuredContent?: unknown;
    };
    if (shouldInvalidate) {
      expect(response.isError).toBe(true);
      expect(response.structuredContent).toMatchObject({
        error: { code: 'internal_error' },
        payload: null,
      });
    } else {
      expect(response.isError).not.toBe(true);
      expect(response.structuredContent).toMatchObject({
        payload: { queries: [{ query, outcome: 'no_match', results: [] }] },
      });
    }
    expect(checkedAfterCleanup).toBe(true);
  }

  test('direct tools/call rejects a claim invalidated during cleanup before serialization', () =>
    checkPublishedClaim({ shouldInvalidate: true }));
  test('direct tools/call retains a stable published empty result before serialization', () =>
    checkPublishedClaim({ shouldInvalidate: false }));

  test.each(validationCases)(
    '$tool rejects with InvalidParams for $message',
    async ({ tool, args, message, issues }) => {
      const handlers = {
        'web.readFromPage': { handler: handleReadFromPage, schema: ReadFromPageInput },
        'web.screenshot': { handler: handleScreenshot, schema: ScreenshotInput },
        'web.search': { handler: handleWebSearch, schema: SearchInput },
      };
      const { handler, schema } = handlers[tool];
      jest.mocked(handler).mockImplementationOnce(async input => {
        schema.parse(input);
        throw new Error('Expected validation to fail');
      });
      await expect(callTool(tool, args)).rejects.toMatchObject({
        code: -32602,
        message: `MCP error -32602: Invalid tool arguments (${message})`,
        data: { issues },
      });
    }
  );

  test('formats Zod 3 and Zod 4 issues identically regardless of issue order', () => {
    const oldValidators = {
      'web.readFromPage': zod3.object({ url: zod3.string() }),
      'web.screenshot': zod3.object({
        url: zod3.string(),
        width: zod3.number().int().min(320).max(1920),
        height: zod3.number().int().min(240).max(1200).default(800),
        capture: zod3.enum(['viewport', 'content', 'fullPage']).default('viewport'),
      }),
      'web.search': zod3.object({ query: zod3.union([zod3.string(), zod3.array(zod3.string())]) }),
    };
    for (const { tool, args, message, issues } of validationCases) {
      const result = oldValidators[tool].safeParse(args);
      expect(result.success).toBe(false);
      if (result.success) throw new Error('Expected Zod 3 validation to fail');
      const error = invalidToolArguments([...result.error.issues].reverse(), args);
      expect(error).toMatchObject({
        code: -32602,
        message: `MCP error -32602: Invalid tool arguments (${message})`,
        data: { issues },
      });
    }
  });

  test('Contract: every error code crosses the MCP boundary with identical text and structured payload', async () => {
    for (const code of toolErrorCodes) {
      jest
        .mocked(handleReadFromPage)
        .mockImplementationOnce(async () => failure(undefined, { code }));
      const response = (await callRead({ url: 'https://example.com' })) as {
        isError: boolean;
        content: Array<{ text: string }>;
        structuredContent: unknown;
      };
      expect(response.isError).toBe(true);
      expect(JSON.parse(response.content[0].text)).toEqual(response.structuredContent);
      expect(response.content[0].text).not.toContain('MCP error -32603');
      expect((response.structuredContent as { error: { code: string } }).error.code).toBe(code);
    }
  });

  test.each([
    ['invalid_url', 'The URL is invalid.'],
    ['blocked_address', 'Access to a private or metadata address is blocked.'],
  ] as const)('preserves the authored %s tool error text', async (code, message) => {
    jest
      .mocked(handleReadFromPage)
      .mockImplementationOnce(async () => failure(undefined, { code }));
    await expect(callRead({ url: 'https://example.com' })).resolves.toMatchObject({
      isError: true,
      _meta: { capabilities: { httpExtraction: true } },
      structuredContent: { error: { code, message }, security: { origin: 'untrusted_web' } },
    });
  });
  test('Transport codes classify nested DNS, TLS, and undici timeouts without message parsing', () => {
    expect(toToolError(Object.assign(new Error('opaque'), { code: 'ENOTFOUND' })).code).toBe(
      'network_error'
    );
    expect(
      toToolError(Object.assign(new Error('opaque'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })).code
    ).toBe('network_error');
    expect(
      toToolError(
        Object.assign(new Error('opaque'), {
          cause: Object.assign(new Error('opaque'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
        })
      ).code
    ).toBe('timeout');
  });
});
