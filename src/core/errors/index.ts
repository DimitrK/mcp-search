import { DatabaseError, EmbeddingError, ExtractionError, NetworkError, TimeoutError } from '../../mcp/errors';

export const toolErrorCodes = [
  'invalid_url', 'unsupported_scheme', 'invalid_input', 'auth_required', 'forbidden',
  'not_found', 'rate_limited', 'http_error', 'timeout', 'network_error',
  'extraction_failed', 'browser_failed', 'all_queries_failed', 'internal_error',
] as const;
export type ToolErrorCode = (typeof toolErrorCodes)[number];
export const warningCodes = ['embedding_unavailable', 'raw_fallback'] as const;
export type WarningCode = (typeof warningCodes)[number];

export interface ToolError {
  code: ToolErrorCode;
  message: string;
  status?: number;
  retryAfterMs?: number;
}
export interface ToolErrorContext {
  code?: ToolErrorCode;
  status?: number;
  retryAfterMs?: number;
  authMarker?: boolean;
}
export interface ToolResult {
  isError: true;
  content: [{ type: 'text'; text: string }];
  structuredContent: { error: ToolError; queries?: unknown[] };
}

export class HttpStatusError extends Error {
  constructor(public readonly status: number, public readonly authMarker = false, public readonly retryAfterMs?: number) {
    super(`HTTP ${status}`);
    this.name = 'HttpStatusError';
  }
}
export class BrowserFailureError extends Error {
  constructor() {
    super('Browser runtime failed');
    this.name = 'BrowserFailureError';
  }
}
export class UrlInputError extends Error {
  constructor(public readonly code: 'invalid_url' | 'unsupported_scheme') {
    super(code);
    this.name = 'UrlInputError';
  }
}

const messages: Record<ToolErrorCode, string> = {
  invalid_url: 'The URL is invalid.',
  unsupported_scheme: 'The URL scheme is unsupported.',
  invalid_input: 'The input is invalid.',
  auth_required: 'Authentication is required for this resource.',
  forbidden: 'Access to this resource is forbidden.',
  not_found: 'The resource was not found.',
  rate_limited: 'The server rate limited the request.',
  http_error: 'The server returned an HTTP error.',
  timeout: 'The request timed out.',
  network_error: 'The network request failed.',
  extraction_failed: 'No usable page text could be extracted.',
  browser_failed: 'The browser could not process the page.',
  all_queries_failed: 'Every search query failed.',
  internal_error: 'The tool could not complete the request.',
};

export function toToolError(cause: unknown, ctx: ToolErrorContext = {}): ToolError {
  const status = ctx.status ?? (cause instanceof HttpStatusError ? cause.status : undefined);
  const authMarker = ctx.authMarker ?? (cause instanceof HttpStatusError && cause.authMarker);
  let code: ToolErrorCode = ctx.code ?? 'internal_error';
  if (!ctx.code) {
    if (cause instanceof UrlInputError) code = cause.code;
    else if (status === 401 || (status === 403 && authMarker)) code = 'auth_required';
    else if (status === 403) code = 'forbidden';
    else if (status === 404 || status === 410) code = 'not_found';
    else if (status === 429) code = 'rate_limited';
    else if (status !== undefined) code = 'http_error';
    else if (cause instanceof TimeoutError) code = 'timeout';
    else if (cause instanceof BrowserFailureError) code = 'browser_failed';
    else if (cause instanceof ExtractionError) code = 'extraction_failed';
    else if (cause instanceof NetworkError) code = 'network_error';
    else if (cause instanceof DatabaseError || cause instanceof EmbeddingError) code = 'internal_error';
    else if (cause instanceof Error && (cause as NodeJS.ErrnoException).code &&
      ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'CERT_HAS_EXPIRED'].includes((cause as NodeJS.ErrnoException).code!)) code = 'network_error';
  }
  const retryAfterMs = ctx.retryAfterMs ?? (cause instanceof HttpStatusError ? cause.retryAfterMs : undefined);
  return {
    code,
    message: messages[code],
    ...(status !== undefined && { status }),
    ...(retryAfterMs !== undefined && retryAfterMs > 0 && { retryAfterMs }),
  };
}

export function toolErrorResult(cause: unknown, ctx: ToolErrorContext = {}, queries?: unknown[]): ToolResult {
  const payload = { error: toToolError(cause, ctx), ...(queries && { queries }) };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

export function minimalToolError(error: ToolError): Omit<ToolError, 'message'> {
  const { message: _message, ...minimal } = error;
  return minimal;
}
