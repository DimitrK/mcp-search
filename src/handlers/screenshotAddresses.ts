import { UrlInputError } from '../core/errors';
import { assertPublicHttpUrl } from '../core/security/publicHttpUrl';

export function assertPublicWebSocketUrl(value: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')
    throw new UrlInputError('unsupported_scheme');
  parsed.protocol = parsed.protocol === 'ws:' ? 'http:' : 'https:';
  assertPublicHttpUrl(parsed.href);
  return value;
}
