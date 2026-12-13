import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { fetchUrl } from '../../../../src/core/content/httpContentFetcher';
import { toToolError, toolErrorResult } from '../../../../src/core/errors';
import { clearEnvironmentCache } from '../../../../src/config/environment';

// Simple mock that works around method chaining issues
const mockRequest = jest.fn() as jest.MockedFunction<any>;
const mockDestroy = jest.fn();

jest.mock('undici', () => ({
  Client: jest.fn().mockImplementation(() => ({
    request: mockRequest,
    destroy: mockDestroy,
    compose: jest.fn().mockReturnThis(),
  })),
  interceptors: {
    redirect: jest.fn().mockReturnValue(() => ({})),
  },
  Dispatcher: {},
}));

type UndiciTextBody = { text: () => Promise<string> };
type UndiciResponse = {
  statusCode: number;
  headers: Record<string, unknown>;
  body: UndiciTextBody;
};

describe('httpContentFetcher', () => {
  beforeEach(() => {
    mockRequest.mockReset();
    mockDestroy.mockReset();
    process.env.REQUEST_TIMEOUT_MS = '2000';
    clearEnvironmentCache();
  });

  test('fetches content with 200 and returns headers and body', async () => {
    const bodyText = 'Hello world';
    mockRequest.mockResolvedValue({
      statusCode: 200,
      headers: { etag: 'W/"abc"', 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' },
      body: {
        text: () => Promise.resolve(bodyText),
        arrayBuffer: () => Promise.resolve(new TextEncoder().encode(bodyText).buffer),
      } as unknown as UndiciTextBody,
    } as unknown as UndiciResponse);

    const res = await fetchUrl('https://example.com/test');
    expect(res.statusCode).toBe(200);
    expect(res.bodyText).toBe(bodyText);
    expect(res.etag).toBe('W/"abc"');
    expect(res.lastModified).toBe('Mon, 01 Jan 2024 00:00:00 GMT');
  });

  test('sends If-None-Match and handles 304 Not Modified', async () => {
    mockRequest.mockResolvedValue({
      statusCode: 304,
      headers: {},
      body: {
        text: () => Promise.resolve(''),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      } as unknown as UndiciTextBody,
    } as unknown as UndiciResponse);

    const res = await fetchUrl('https://example.com/page', { etag: 'W/"abc"' });
    expect(res.notModified).toBe(true);
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        path: expect.any(String),
        headers: expect.objectContaining({ 'if-none-match': 'W/"abc"' }),
      })
    );
  });

  test('times out according to REQUEST_TIMEOUT_MS', async () => {
    mockRequest.mockImplementation(
      () =>
        new Promise(resolve => {
          const timer = setTimeout(
            () =>
              resolve({
                statusCode: 200,
                headers: {},
                body: {
                  text: () => Promise.resolve('late'),
                  arrayBuffer: () => Promise.resolve(new TextEncoder().encode('late').buffer),
                },
              }),
            5000
          );
          if (
            typeof timer === 'object' &&
            timer !== null &&
            'unref' in timer &&
            typeof (timer as NodeJS.Timeout).unref === 'function'
          ) {
            (timer as NodeJS.Timeout).unref();
          }
        })
    );

    await expect(fetchUrl('https://example.com/slow', { timeoutMs: 50 })).rejects.toThrow(
      'timeout'
    );
  });

  test('rejects non-http(s) URLs', async () => {
    await expect(fetchUrl('file:///etc/passwd')).rejects.toThrow();
  });
  function respond(statusCode: number, headers: Record<string, unknown> = {}, text = ''): void {
    mockRequest.mockResolvedValue({
      statusCode,
      headers,
      body: { arrayBuffer: () => Promise.resolve(new TextEncoder().encode(text).buffer) },
    });
  }

  test('1. A 404 returns not_found with mirrored error channels and no MCP prefix', async () => {
    respond(404);
    let cause: unknown;
    try { await fetchUrl('https://example.com/missing'); } catch (error) { cause = error; }
    const result = toolErrorResult(cause);
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({ code: 'not_found', status: 404 });
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    expect(result.content[0].text).not.toContain('MCP error -32603');
  });

  test('2. A 429 with Retry-After 30 carries 30000 ms', async () => {
    respond(429, { 'retry-after': '30' });
    await expect(fetchUrl('https://example.com')).rejects.toMatchObject({ status: 429, retryAfterMs: 30000 });
  });

  test('3. A 429 with HTTP-date carries a positive derived delay', async () => {
    const future = new Date(Date.now() + 30000).toUTCString();
    respond(429, { 'retry-after': future });
    let cause: unknown;
    try { await fetchUrl('https://example.com'); } catch (error) { cause = error; }
    expect(toToolError(cause).retryAfterMs).toBeGreaterThan(28000);
  });

  test('4. A 429 without Retry-After omits retryAfterMs', async () => {
    respond(429);
    let cause: unknown;
    try { await fetchUrl('https://example.com'); } catch (error) { cause = error; }
    expect(toToolError(cause)).toMatchObject({ code: 'rate_limited', status: 429 });
    expect(toToolError(cause)).not.toHaveProperty('retryAfterMs');
  });

  test('5. A 503 with zero or garbage Retry-After omits retryAfterMs', async () => {
    for (const value of ['0', 'garbage']) {
      respond(503, { 'retry-after': value });
      let cause: unknown;
      try { await fetchUrl('https://example.com'); } catch (error) { cause = error; }
      expect(toToolError(cause)).not.toHaveProperty('retryAfterMs');
    }
  });

  test('6. 401 and marked 403 require auth; unmarked 403 is forbidden', async () => {
    for (const [status, body, code] of [[401, '', 'auth_required'], [403, '<p>Please sign in</p>', 'auth_required'], [403, 'Denied', 'forbidden']] as const) {
      respond(status, {}, body);
      let cause: unknown;
      try { await fetchUrl('https://example.com'); } catch (error) { cause = error; }
      expect(toToolError(cause).code).toBe(code);
    }
  });

});
