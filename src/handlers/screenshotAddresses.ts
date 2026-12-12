import { isIP } from 'node:net';
import { UrlInputError } from '../core/errors';

export class BlockedAddressError extends Error {
  constructor() {
    super('Private or metadata address blocked');
    this.name = 'BlockedAddressError';
  }
}

function blockedIpv4(address: string): boolean {
  const octets = address.split('.').map(Number);
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b === 100 && octets[2] === 100 && octets[3] === 200)
  );
}

function blockedIpv6(address: string): boolean {
  const value = address.toLowerCase();
  if (value === '::' || value === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(value);
  if (mapped) return blockedIpv4(mapped[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(value);
  if (mappedHex) {
    const high = Number.parseInt(mappedHex[1], 16);
    const low = Number.parseInt(mappedHex[2], 16);
    return blockedIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  const first = Number.parseInt(value.replace(/^\[/, '').split(':')[0] || '0', 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0;
}

const METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'instance-data.ec2.internal',
  'metadata.azure.internal',
  'metadata.tencentyun.com',
  'metadata.internal',
]);

export function assertPublicHttpUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new UrlInputError('invalid_url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new UrlInputError('unsupported_scheme');
  const hostname = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    METADATA_HOSTS.has(hostname) ||
    (isIP(hostname) === 4 && blockedIpv4(hostname)) ||
    (isIP(hostname) === 6 && blockedIpv6(hostname))
  )
    throw new BlockedAddressError();
  return parsed.href;
}

export function assertPublicWebSocketUrl(value: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')
    throw new UrlInputError('unsupported_scheme');
  parsed.protocol = parsed.protocol === 'ws:' ? 'http:' : 'https:';
  assertPublicHttpUrl(parsed.href);
  return value;
}
