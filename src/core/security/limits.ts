import { z } from 'zod';

const MiB = 1024 * 1024;
export const ceilings = Object.freeze({
  queries: 4,
  queryBytes: 1024,
  pages: 8,
  concurrency: 2,
  wireBytes: 2 * MiB,
  decodedBytes: 6 * MiB,
  textBytes: 32 * MiB,
  resultTextBytes: 24 * 1024,
  resultTokens: 2000,
  envelopeBytes: 4096,
  sourceTokens: 800,
  evidenceTokens: 2400,
  chunks: 2000,
  embeddingInputs: 32,
  browserRequests: 40,
  pageMs: 20000,
  callMs: 45000,
  images: 4,
  imageBytes: 1500000,
  pixels: 1150000,
  memoryBytes: 64 * MiB,
});
export type Limits = Readonly<Record<keyof typeof ceilings, number>>;
const bounded = (key: keyof Limits) =>
  z.coerce.number().int().positive().max(ceilings[key]).default(ceilings[key]);

export const limitSettings = {
  MAX_QUERIES: bounded('queries'),
  MAX_QUERY_BYTES: bounded('queryBytes'),
  MAX_PAGES: bounded('pages'),
  CONCURRENCY: bounded('concurrency'),
  MAX_WIRE_BYTES: bounded('wireBytes'),
  MAX_DECOMPRESSED_BYTES: bounded('decodedBytes'),
  MAX_TEXT_BYTES: bounded('textBytes'),
  MAX_RESPONSE_BYTES: bounded('resultTextBytes'),
  MAX_RESPONSE_TOKENS: bounded('resultTokens'),
  MAX_ENVELOPE_BYTES: bounded('envelopeBytes'),
  MAX_SOURCE_TOKENS: bounded('sourceTokens'),
  MAX_EVIDENCE_TOKENS: bounded('evidenceTokens'),
  MAX_CHUNKS: bounded('chunks'),
  MAX_EMBEDDING_INPUTS: bounded('embeddingInputs'),
  MAX_BROWSER_REQUESTS: bounded('browserRequests'),
  REQUEST_TIMEOUT_MS: bounded('pageMs'),
  CALL_TIMEOUT_MS: bounded('callMs'),
  MAX_BUFFER_BYTES: bounded('memoryBytes'),
};

export function operatorLimits(env: Record<keyof typeof limitSettings, number>): Limits {
  const limits = {
    ...ceilings,
    queries: env.MAX_QUERIES,
    queryBytes: env.MAX_QUERY_BYTES,
    pages: env.MAX_PAGES,
    concurrency: env.CONCURRENCY,
    wireBytes: env.MAX_WIRE_BYTES,
    decodedBytes: env.MAX_DECOMPRESSED_BYTES,
    textBytes: env.MAX_TEXT_BYTES,
    resultTextBytes: env.MAX_RESPONSE_BYTES,
    resultTokens: env.MAX_RESPONSE_TOKENS,
    envelopeBytes: env.MAX_ENVELOPE_BYTES,
    sourceTokens: env.MAX_SOURCE_TOKENS,
    evidenceTokens: env.MAX_EVIDENCE_TOKENS,
    chunks: env.MAX_CHUNKS,
    embeddingInputs: env.MAX_EMBEDDING_INPUTS,
    browserRequests: env.MAX_BROWSER_REQUESTS,
    pageMs: env.REQUEST_TIMEOUT_MS,
    callMs: env.CALL_TIMEOUT_MS,
    memoryBytes: env.MAX_BUFFER_BYTES,
  };
  return validateLimits(limits);
}
function validateLimits(limits: Limits) {
  // Reserve one compressed body and both streaming and contiguous decoded buffers per slot.
  const buffers = limits.concurrency * (limits.wireBytes + 2 * limits.decodedBytes);
  if (
    buffers + Math.max(limits.textBytes, limits.queries * limits.decodedBytes) >
      limits.memoryBytes ||
    limits.pageMs > limits.callMs ||
    limits.concurrency > Math.max(limits.pages, limits.queries) ||
    limits.wireBytes > limits.decodedBytes ||
    // Leave room for a denied source, its error, both notices and MCP framing.
    limits.envelopeBytes < 1024 ||
    limits.envelopeBytes > limits.resultTextBytes ||
    Math.min(limits.resultTextBytes, 4 * limits.resultTokens) < 3072
  )
    throw new Error('invalid_limit_combination');
  return Object.freeze(limits);
}

export function reduceLimits(base: Limits, requested: Partial<Limits>): Limits {
  const effective = { ...base };
  for (const key of Object.keys(ceilings) as (keyof Limits)[]) {
    const value = requested[key] ?? base[key];
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('invalid_limit');
    effective[key] = Math.min(ceilings[key], base[key], value);
  }
  effective.pageMs = Math.min(effective.pageMs, effective.callMs);
  return validateLimits(effective);
}
