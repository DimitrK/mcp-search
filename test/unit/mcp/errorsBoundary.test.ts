import { mcpServer } from '../../../src/mcp/mcpServer';
import { handleReadFromPage } from '../../../src/handlers';
import { ReadFromPageInput } from '../../../src/mcp/schemas';
import { toToolError, toolErrorCodes, toolErrorResult } from '../../../src/core/errors';

jest.mock('../../../src/handlers', () => ({
  handleReadFromPage: jest.fn(),
  handleWebSearch: jest.fn(),
}));

const boundary = (mcpServer as unknown as {
  _requestHandlers: Map<string, (request: unknown) => Promise<unknown>>;
})._requestHandlers.get('tools/call')!;
const callRead = (args: unknown) => boundary({ method: 'tools/call', params: { name: 'web.readFromPage', arguments: args } });

describe('MCP error boundary', () => {
  test('15. Missing url argument remains JSON-RPC InvalidParams', async () => {
    jest.mocked(handleReadFromPage).mockImplementation(async args => {
      ReadFromPageInput.parse(args);
      throw new Error('unreachable');
    });
    await expect(callRead({})).rejects.toMatchObject({ code: -32602 });
  });

  test('Contract: every error code crosses the MCP boundary with identical text and structured payload', async () => {
    for (const code of toolErrorCodes) {
      jest.mocked(handleReadFromPage).mockResolvedValueOnce(toolErrorResult(undefined, { code }));
      const response = await callRead({ url: 'https://example.com' }) as {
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
  test('Transport codes classify nested DNS, TLS, and undici timeouts without message parsing', () => {
    expect(toToolError(Object.assign(new Error('opaque'), { code: 'ENOTFOUND' })).code).toBe('network_error');
    expect(toToolError(Object.assign(new Error('opaque'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })).code).toBe('network_error');
    expect(toToolError(Object.assign(new Error('opaque'), { cause: Object.assign(new Error('opaque'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) })).code).toBe('timeout');
  });

});
