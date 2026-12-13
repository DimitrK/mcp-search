import {
  DatabaseError,
  EmbeddingError,
  ExtractionError,
  NetworkError,
  TimeoutError,
} from '../../mcp/errors';

export const toolErrorCodes = [
  'invalid_cursor',
  'cursor_stale',
  'cursor_revoked',
  'classification_deferred',
  'credential_detected',
  'inspection_failed',
  'embedding_unavailable',
  'limit_exceeded',
  'capability_unavailable',
  'disclosure_denied',
  'endpoint_denied',
  'invalid_url',
  'unsupported_scheme',
  'blocked_address',
  'invalid_input',
  'auth_required',
  'forbidden',
  'not_found',
  'rate_limited',
  'http_error',
  'timeout',
  'network_error',
  'extraction_failed',
  'browser_failed',
  'all_queries_failed',
  'internal_error',
] as const;
export type ToolErrorCode = (typeof toolErrorCodes)[number];
export const warningCodes = ['embedding_unavailable', 'raw_fallback'] as const;
export type WarningCode = (typeof warningCodes)[number];

export const recovery = Object.freeze({
  invalid_cursor: 'none',
  cursor_stale: 'narrow_request',
  cursor_revoked: 'none',
  classification_deferred: 'requires_operator',
  credential_detected: 'none',
  inspection_failed: 'none',
  embedding_unavailable: 'use_alternative',
  limit_exceeded: 'narrow_request',
  capability_unavailable: 'use_alternative',
  disclosure_denied: 'none',
  endpoint_denied: 'none',
  invalid_url: 'narrow_request',
  unsupported_scheme: 'narrow_request',
  blocked_address: 'none',
  invalid_input: 'narrow_request',
  auth_required: 'none',
  forbidden: 'none',
  not_found: 'none',
  rate_limited: 'retry_later',
  http_error: 'retry_later',
  timeout: 'retry_later',
  network_error: 'retry_later',
  extraction_failed: 'none',
  browser_failed: 'use_alternative',
  all_queries_failed: 'none',
  internal_error: 'none',
  more_available: 'continue',
} as const satisfies Record<ToolErrorCode | 'more_available', string>);

export interface ToolError {
  recovery: (typeof recovery)[ToolErrorCode];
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

export class ControlError extends Error {
  constructor(
    public readonly reason:
      | 'invalid_cursor'
      | 'cursor_stale'
      | 'cursor_revoked'
      | 'inspection_failed'
      | 'classification_deferred'
      | 'limit_exceeded'
      | 'capability_unavailable'
      | 'disclosure_denied'
      | 'endpoint_denied'
  ) {
    super(reason);
  }
}

export class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    public readonly authMarker = false,
    public readonly retryAfterMs?: number
  ) {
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
  invalid_cursor: 'Invalid continuation.',
  cursor_stale: 'Continuation expired or superseded.',
  cursor_revoked: 'Continuation revoked.',
  classification_deferred: 'Trusted resolution required.',
  credential_detected: 'Disclosure prohibited.',
  inspection_failed: 'Mandatory check incomplete.',
  embedding_unavailable: 'Semantic retrieval unavailable.',
  limit_exceeded: 'Resource limit exceeded.',
  capability_unavailable: 'Operation unavailable in this deployment.',
  disclosure_denied: 'Disclosure is not authorized.',
  endpoint_denied: 'Service address or operation is not authorized.',
  invalid_url: 'The URL is invalid.',
  unsupported_scheme: 'The URL scheme is unsupported.',
  blocked_address: 'Access to a private or metadata address is blocked.',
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

const timeoutCodes = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
const networkCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
]);

function transportCode(cause: unknown): string | undefined {
  if (!cause || typeof cause !== 'object') return undefined;
  const candidate = cause as { code?: unknown; cause?: unknown };
  if (typeof candidate.code === 'string') return candidate.code;
  return candidate.cause && candidate.cause !== cause ? transportCode(candidate.cause) : undefined;
}

export function toToolError(cause: unknown, ctx: ToolErrorContext = {}): ToolError {
  const status =
    ctx.status ??
    (cause instanceof HttpStatusError
      ? cause.status
      : cause instanceof NetworkError
        ? cause.statusCode
        : undefined);
  const authMarker = ctx.authMarker ?? (cause instanceof HttpStatusError && cause.authMarker);
  let code: ToolErrorCode = ctx.code ?? 'internal_error';
  if (!ctx.code) {
    if (cause instanceof ControlError) code = cause.reason;
    else if (cause instanceof UrlInputError) code = cause.code;
    else if (cause instanceof Error && cause.name === 'BlockedAddressError')
      code = 'blocked_address';
    else if (status === 401 || (status === 403 && authMarker)) code = 'auth_required';
    else if (status === 403) code = 'forbidden';
    else if (status === 404 || status === 410) code = 'not_found';
    else if (status === 429) code = 'rate_limited';
    else if (status !== undefined) code = 'http_error';
    else if (cause instanceof TimeoutError) code = 'timeout';
    else if (cause instanceof BrowserFailureError) code = 'browser_failed';
    else if (cause instanceof ExtractionError) code = 'extraction_failed';
    else if (cause instanceof NetworkError) code = 'network_error';
    else if (cause instanceof DatabaseError || cause instanceof EmbeddingError)
      code = 'internal_error';
    else if (timeoutCodes.has(transportCode(cause) ?? '')) code = 'timeout';
    else if (networkCodes.has(transportCode(cause) ?? '')) code = 'network_error';
  }
  const retryAfterMs =
    ctx.retryAfterMs ?? (cause instanceof HttpStatusError ? cause.retryAfterMs : undefined);
  return {
    code,
    message: messages[code],
    recovery: recovery[code],
    ...(status !== undefined && { status }),
    ...(retryAfterMs !== undefined && retryAfterMs > 0 && { retryAfterMs }),
  };
}

export function toolErrorResult(
  cause: unknown,
  ctx: ToolErrorContext = {},
  queries?: unknown[]
): ToolResult {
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
