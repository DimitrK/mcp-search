import { issuedForRead } from '../../core/security/continuations';
import { z } from 'zod';
import { getEnvironment } from '../../config/environment';
import { toToolError, type ToolErrorContext, type ToolErrorCode } from '../../core/errors';
import { requireLimit, scope, withCall } from '../../core/security/budget';
import { capabilityState } from '../../core/security/capabilities';
import { Result, Meta, type Body, type Payload } from './contract';
import {
  caps,
  eligible,
  envelope,
  jsonBytes,
  record,
  tokens,
  trimFindings,
  type Plan,
} from './envelope';

const imageBlock = z.strictObject({
  type: z.literal('image'),
  mimeType: z.literal('image/jpeg'),
  data: z.base64(),
});
type Image = z.infer<typeof imageBlock>;
type Text = { type: 'text'; text: string };
export type Published = {
  content: [Text] | [Text, Image];
  structuredContent: Body;
  _meta: ReturnType<typeof capabilityState>;
  isError?: true;
};
const issued = new WeakSet<Published>();
export function isPublished(value: Published) {
  return issued.has(value);
}

export function evidence(payload: Payload | null) {
  if (payload && 'matches' in payload) {
    // All literal windows belong to the same verified page.
    let bytes = payload.title ? Buffer.byteLength(payload.title) : 0;
    for (const m of payload.matches) {
      bytes += Buffer.byteLength(m.text) + Buffer.byteLength(m.context);
      for (const heading of m.sectionPath) bytes += Buffer.byteLength(heading);
    }
    const peak = tokens(bytes);
    return { tokens: peak, peak };
  }
  const bySource = new Map<string, number>();
  const add = (id: string, ...strings: (string | null | undefined)[]) => {
    let bytes = bySource.get(id) ?? 0;
    for (const s of strings) if (s) bytes += Buffer.byteLength(s);
    bySource.set(id, bytes);
  };
  if (payload) {
    if ('title' in payload) add(payload.sourceId, payload.title);
    if ('queries' in payload)
      for (const q of payload.queries) {
        if ('results' in q) {
          for (const c of q.results) add(c.sourceId, c.text, ...(c.sectionPath ?? []));
        } else
          for (const item of q.result?.items ?? []) {
            add(
              item.sourceId,
              item.link,
              item.title,
              item.snippet,
              item.displayLink,
              item.formattedUrl
            );
            for (const c of item.inPageMatchingReferences?.relevantChunks ?? [])
              add(c.sourceId, c.text, ...(c.sectionPath ?? []));
          }
      }
  }
  const costs = [...bySource.values()].map(tokens);
  return { tokens: costs.reduce((a, b) => a + b, 0), peak: Math.max(0, ...costs) };
}
function linked(plan: Plan, payload: Payload | null) {
  if (payload && 'matches' in payload)
    return (
      plan.sources.length === 1 &&
      eligible(plan.sources[0]) &&
      payload.sourceId === plan.sources[0].sourceId &&
      payload.matches.every(m => m.sourceId === payload.sourceId)
    );
  const ids = new Set(plan.sources.filter(eligible).map(s => s.sourceId));
  if (new Set(plan.sources.map(s => s.sourceId)).size !== plan.sources.length) return false;
  if (!payload) return true;
  if ('sourceId' in payload && !ids.has(payload.sourceId)) return false;
  if ('queries' in payload)
    for (const q of payload.queries) {
      if ('results' in q) {
        if (!('sourceId' in payload) || q.results.some(c => c.sourceId !== payload.sourceId))
          return false;
      } else
        for (const item of q.result?.items ?? []) {
          const refs = item.inPageMatchingReferences;
          if (
            !ids.has(item.sourceId) ||
            (refs &&
              (refs.sourceId !== item.sourceId ||
                refs.relevantChunks.some(c => c.sourceId !== item.sourceId)))
          )
            return false;
        }
    }
  return true;
}
export function withinLimits(
  envelopeBytes: number,
  textBytes: number,
  totalBytes: number,
  evidenceTokens: number,
  peak: number,
  estimated = tokens(textBytes)
) {
  return (
    envelopeBytes <= caps.envelope &&
    textBytes <= caps.text &&
    estimated <= caps.tokens &&
    totalBytes <= caps.total &&
    evidenceTokens <= getEnvironment().MAX_EVIDENCE_TOKENS &&
    peak <= caps.source
  );
}

function assemble(plan: Plan, final: boolean, image?: Image) {
  const { result, bytes } = envelope(plan);
  let body: Body = {
    ...result,
    ...(plan.retrieval && { retrieval: plan.retrieval }),
    ...(plan.error && { error: plan.error }),
    payload: plan.payload,
  };
  let meta = capabilityState();
  if (final) {
    if (
      plan.cursor !== body.delivery.cursor ||
      (plan.cursor &&
        (!body.payload ||
          !('lastCrawled' in body.payload) ||
          !issuedForRead(plan.cursor, body.payload.url)))
    )
      throw new Error('invalid_result');
    const parsed = Result.safeParse(body);
    const validated = Meta.safeParse(meta);
    if (!parsed.success || !validated.success || !linked(plan, parsed.data.payload))
      throw new Error('invalid_result');
    body = parsed.data;
    meta = validated.data;
  }
  const text: Text = { type: 'text', text: JSON.stringify(body) };
  const output: Published = {
    content: image ? [text, image] : [text],
    structuredContent: body,
    _meta: meta,
    ...(body.error && { isError: true }),
  };
  const total = jsonBytes(output);
  const textBytes = total - (image?.data.length ?? 0);
  const cost = evidence(body.payload);
  return {
    output,
    bytes,
    total,
    textBytes,
    cost,
    ok: withinLimits(bytes, textBytes, total, cost.tokens, cost.peak),
  };
}
export function fits(plan: Plan) {
  return assemble(plan, false).ok;
}

export function publish(plan: Plan, jpeg?: string): Published {
  const output = tryPublish(plan, jpeg);
  requireLimit(!!output);
  return output;
}
export function tryPublish(plan: Plan, jpeg?: string) {
  let image: Image | undefined;
  if (jpeg !== undefined) {
    image = imageBlock.parse({ type: 'image', mimeType: 'image/jpeg', data: jpeg });
    requireLimit(
      !!plan.payload &&
        'bytes' in plan.payload &&
        Buffer.byteLength(jpeg, 'base64') === plan.payload.bytes
    );
  }
  if (plan.sources.some(s => s.findings?.length))
    trimFindings(plan, () => assemble(plan, false, image).ok);
  const { output, bytes, total, textBytes, cost, ok } = assemble(plan, true, image);
  if (!ok) return;
  const { budget } = scope();
  budget.meter('resultBytes', total);
  budget.meter('resultTextBytes', textBytes);
  budget.meter('resultTokens', tokens(textBytes));
  budget.meter('envelopeBytes', bytes);
  budget.meter('evidenceTokens', cost.tokens);
  issued.add(output);
  return output;
}
export function denied(code: ToolErrorCode) {
  return [
    'blocked_address',
    'disclosure_denied',
    'endpoint_denied',
    'credential_detected',
    'inspection_failed',
    'classification_deferred',
    'cursor_revoked',
  ].includes(code);
}
export function sourceUnavailable(code: ToolErrorCode) {
  return [
    'network_error',
    'http_error',
    'rate_limited',
    'timeout',
    'not_found',
    'auth_required',
    'forbidden',
    'extraction_failed',
    'browser_failed',
  ].includes(code);
}
export function failure(cause: unknown, ctx: ToolErrorContext = {}) {
  const error = toToolError(cause, ctx);
  const unavailable = sourceUnavailable(error.code);
  return publish({
    sources: denied(error.code) ? [record('s1', error.code)] : [],
    payload: null,
    error,
    conditions: unavailable ? ['source_unavailable'] : [],
  });
}
export async function runTool(work: () => Promise<Published>) {
  return withCall(async () => {
    try {
      return await work();
    } catch (cause) {
      return failure(cause);
    }
  }).catch(cause => withCall(async () => failure(cause)));
}
