import { Client } from 'undici';
import type { LookupFunction } from 'node:net';
import { Writable, Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';
import { ControlError, HttpStatusError } from '../errors';
import { browserRequest, checkDeadline, requireLimit, scope, withRequest } from './budget';
import {
  publicDestination,
  serviceDestination,
  type Operation,
  type ServiceRequest,
} from './policy';

async function readBody(body: Readable, encoding: string) {
  const { budget, signal } = scope();
  let wire = 0,
    decoded = 0;
  const pieces: Buffer[] = [];
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      try {
        checkDeadline();
        wire += chunk.length;
        requireLimit(wire <= budget.limits.wireBytes);
        budget.meter('wireBytes', chunk.length);
        done(null, chunk);
      } catch (error) {
        done(error as Error);
      }
    },
  });
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      try {
        checkDeadline();
        decoded += chunk.length;
        requireLimit(decoded <= budget.limits.decodedBytes);
        budget.meter('decodedBytes', chunk.length);
        pieces.push(chunk);
        done();
      } catch (error) {
        done(error as Error);
      }
    },
  });
  switch (encoding.trim().toLowerCase()) {
    case '':
    case 'identity':
      await pipeline(body, meter, sink, { signal });
      break;
    case 'gzip':
      await pipeline(body, meter, createGunzip(), sink, { signal });
      break;
    case 'deflate':
      await pipeline(body, meter, createInflate(), sink, { signal });
      break;
    case 'br':
      await pipeline(body, meter, createBrotliDecompress(), sink, { signal });
      break;
    default:
      body.on('error', () => {}).destroy();
      throw new ControlError('limit_exceeded');
  }
  return Buffer.concat(pieces, decoded);
}

const redirects = new Set([300, 301, 302, 303, 307, 308]);
async function exchange({
  url,
  lookup,
  method,
  headers,
  body,
}: ServiceRequest & { url: URL; lookup: LookupFunction }) {
  const { signal, budget } = scope();
  return budget.slot(async () => {
    const client = new Client(url.origin, {
      connect: { lookup, signal },
      pipelining: 0,
      maxHeaderSize: 16384,
    });
    try {
      const response = await client.request({
        path: url.pathname + url.search,
        method,
        headers,
        body,
        signal,
      });
      const { statusCode, headers: received } = response;
      const location = received.location;
      if ((redirects.has(statusCode) && location) || statusCode === 304) {
        response.body.on('error', () => {}).destroy();
        return {
          statusCode,
          headers: received,
          bytes: Buffer.alloc(0),
          location: Array.isArray(location) ? location[0] : location,
        };
      }
      const bytes = await readBody(response.body, String(received['content-encoding'] ?? ''));
      return { statusCode, headers: received, bytes };
    } finally {
      await client.destroy();
    }
  });
}

export async function publicRequest(url: URL, headers: Record<string, string>, browser = false) {
  for (let hop = 0; ; hop++) {
    if (browser && hop > 0) browserRequest();
    const response = await exchange({
      url,
      method: 'GET',
      headers,
      lookup: publicDestination(url),
    });
    if (!response.location) return { ...response, url };
    if (hop === 3) {
      const error = new HttpStatusError(response.statusCode);
      error.message += ': Too many redirects (maximum 3)';
      throw error;
    }
    try {
      url = new URL(response.location, url);
    } catch {
      throw new HttpStatusError(response.statusCode);
    }
  }
}

export function serviceRequest(
  raw: string,
  request: ServiceRequest,
  op: Operation,
  timeoutMs?: number
) {
  return withRequest(async () => {
    const response = await exchange(serviceDestination(op, raw, request));
    if (response.statusCode >= 300 && response.statusCode < 400)
      throw new ControlError('endpoint_denied');
    const text = response.bytes.toString('utf8');
    return { ...response, body: { json: async (): Promise<unknown> => JSON.parse(text) } };
  }, timeoutMs);
}
