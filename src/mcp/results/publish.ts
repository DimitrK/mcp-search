import {
  inspect,
  matchesInspection,
  reported,
  recordObservation,
} from '../../core/security/inbound/coverage';
import { issuedForRead } from '../../core/security/continuations';
import { z } from 'zod';
import {
  ControlError,
  toToolError,
  type ToolErrorContext,
  type ToolErrorCode,
} from '../../core/errors';
import { effectiveLimits, requireLimit, scope, withCall } from '../../core/security/budget';
import { capabilityState } from '../../core/security/capabilities';
import { Result, Meta, find, literalRetrieval, type Body, type Payload } from './contract';
import {
  eligible,
  envelope,
  jsonBytes,
  record,
  pageRecord,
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

export function evidence(payload: Payload | null, bySource = new Map<string, number>()) {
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
          for (const c of q.results) if (c?.text) add(c.sourceId, c.text, ...(c.sectionPath ?? []));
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
              if (c?.text) add(c.sourceId, c.text, ...(c.sectionPath ?? []));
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
  const limits = effectiveLimits();
  return (
    envelopeBytes <= limits.envelopeBytes &&
    textBytes <= limits.resultTextBytes &&
    estimated <= limits.resultTokens &&
    totalBytes <= 9_000_000 &&
    evidenceTokens <= limits.evidenceTokens &&
    peak <= limits.sourceTokens
  );
}

// A serialized JSON fragment contains no raw control characters or lone
// surrogates. Only quotes and backslashes expand in the outer text string.
export function bothCopies(json: string) {
  let bytes = 2 * Buffer.byteLength(json);
  for (let i = json.indexOf('"'); i >= 0; i = json.indexOf('"', i + 1)) bytes++;
  for (let i = json.indexOf('\\'); i >= 0; i = json.indexOf('\\', i + 1)) bytes++;
  return bytes;
}
const framing = new WeakMap<Published['_meta'], number>();
function frameBytes(meta: Published['_meta']) {
  let bytes = framing.get(meta);
  if (bytes === undefined) {
    if (!Meta.safeParse(meta).success) throw new Error('invalid_result');
    // Replace the four bytes of null and the empty text's contents below.
    bytes =
      jsonBytes({ content: [{ type: 'text', text: '' }], structuredContent: null, _meta: meta }) -
      4;
    framing.set(meta, bytes);
  }
  return bytes;
}

// Cache only the validated, deeply frozen server fields. The payload is
// always parsed by the same strict schema used in Result and linked anew.
const literalHeaders = new WeakMap<object, { prefix: string; bytes: number }>();
function literalHeader(result: ReturnType<typeof envelope>['result']) {
  let header = literalHeaders.get(result);
  if (!header) {
    const fixed = { ...result, retrieval: literalRetrieval };
    if (!Result.safeParse({ ...fixed, payload: null }).success) throw new Error('invalid_result');
    const prefix = JSON.stringify(fixed).slice(0, -1) + ',"payload":';
    header = { prefix, bytes: bothCopies(prefix + '}') };
    literalHeaders.set(result, header);
  }
  return header;
}

function assemble(plan: Plan, final: boolean, image?: Image, reports?: Plan['sources']) {
  const { result, bytes } = envelope(plan, true, reports);
  const meta = capabilityState();
  const frame = frameBytes(meta);
  let body: Body;
  let header;
  if (final && plan.retrieval === literalRetrieval && Object.isFrozen(result)) {
    header = literalHeader(result);
    const parsed = find.safeParse(plan.payload);
    if (!parsed.success || !linked(plan, parsed.data)) throw new Error('invalid_result');
    body = { ...result, retrieval: literalRetrieval, payload: parsed.data };
  } else {
    body = {
      ...result,
      ...(plan.retrieval && { retrieval: plan.retrieval }),
      ...(plan.error && { error: plan.error }),
      payload: plan.payload,
    };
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
      if (!parsed.success || !linked(plan, parsed.data.payload)) throw new Error('invalid_result');
      body = parsed.data;
    }
  }
  const json = JSON.stringify(header ? body.payload : body);
  const text: Text = { type: 'text', text: header ? header.prefix + json + '}' : json };
  const output: Published = {
    content: image ? [text, image] : [text],
    structuredContent: body,
    _meta: meta,
    ...(body.error && { isError: true }),
  };
  const total =
    frame +
    (header?.bytes ?? 0) +
    bothCopies(json) +
    (image ? 1 + jsonBytes(image) : 0) +
    (body.error ? ',"isError":true'.length : 0);
  const textBytes = total - (image?.data.length ?? 0);
  const bySource = new Map<string, number>();
  const cost = evidence(body.payload, bySource);
  return {
    output,
    bytes,
    total,
    textBytes,
    cost,
    bySource,
    ok: withinLimits(bytes, textBytes, total, cost.tokens, cost.peak),
  };
}
export function fits(plan: Plan) {
  return assemble(plan, false).ok;
}

export type Take = (sourceId: string, bytes: number, wire: number, equivalent?: string) => boolean;

// The remaining wire allowance includes both JSON copies, with escaping.
// A source keeps its own rounding remainder across all of its aliases.
export function capacity(plan: Plan, reservedWire = 0): Take {
  const { textBytes, cost, bySource } = assemble(plan, false);
  const limits = effectiveLimits();
  return allowance(
    Math.min(limits.resultTextBytes, 4 * limits.resultTokens) - textBytes - reservedWire,
    limits.evidenceTokens - cost.tokens,
    limits.sourceTokens,
    bySource
  );
}

// Price settled occurrences against a fixed frame. Missing hits, cheaper
// encodings and unused source grants never increase another owner's balance.
export function ownerCapacities(
  frame: Plan,
  ranks: (number | undefined)[],
  overhead: number[] = []
): Take[] {
  const count = ranks.filter(rank => rank !== undefined).length;
  const wire = remainingWire(frame);
  return grants(ranks, (rank, i) => share(wire, count, rank) - (overhead[i] ?? 0));
}

export function remainingWire(frame: Plan): number {
  const limits = effectiveLimits();
  return (
    Math.min(limits.resultTextBytes, 4 * limits.resultTokens) - assemble(frame, false).textBytes
  );
}

export function share(total: number, count: number, rank: number): number {
  return Math.floor(total / count) + Number(rank < total % count);
}

// On a tight read, the frame already contains every query outcome. Hold
// each affordable first scalar (including its chunk) before dividing the
// remaining wire. Source and evidence grants still use the original ranks.
export function openingCapacities(
  frame: Plan,
  ranks: (number | undefined)[],
  prices: number[],
  omissions: number[]
) {
  // Opening a row replaces its omission note. Reserve all explanations
  // before spending the balance on scalars and optional score fields.
  let wire = remainingWire(frame) - omissions.reduce((sum, n) => sum + n, 0);
  const admitted = new Map<number, number>();
  // A scalar needs one token on each ledger, even when wire is plentiful.
  const probe = grants(ranks, () => wire);
  const ordered = ranks
    .flatMap((rank, i) => (rank === undefined || !prices[i] ? [] : [{ rank, i }]))
    .sort((a, b) => a.rank - b.rank);
  for (const { i } of ordered) {
    const extra = prices[i] - omissions[i];
    if (extra > wire || !probe[i]('s1', 1, extra)) continue;
    wire -= extra;
    admitted.set(i, admitted.size);
  }
  const owners = grants(ranks, (_, i) => {
    const index = admitted.get(i);
    return index === undefined ? 0 : prices[i] + share(wire, admitted.size, index);
  });
  return { owners, count: admitted.size };
}

function grants(ranks: (number | undefined)[], wire: (rank: number, i: number) => number): Take[] {
  const limits = effectiveLimits();
  const count = ranks.filter(rank => rank !== undefined).length;
  // Every admitted owner could return the same URL. Reserve its share even
  // if it later produces no links, or its only link is withheld.
  return ranks.map((rank, i) => {
    if (rank === undefined) return () => false;
    // Settlement grants the first owner the surplus above the 100-token
    // preference. A lower operator ceiling can reduce that preference.
    const preference = Math.min(100, Math.floor(limits.sourceTokens / count));
    const grant = rank ? preference : limits.sourceTokens - preference * (count - 1);
    return allowance(wire(rank, i), share(limits.evidenceTokens, count, rank), grant, new Map());
  });
}

function allowance(
  wire: number,
  pool: number,
  sourceTokens: number,
  bySource: Map<string, number>
) {
  return (id: string, bytes: number, encoded: number, equivalent = id) => {
    if (equivalent !== id && bySource.has(id)) return false;
    const previous = bySource.get(equivalent) ?? 0;
    const total = previous + bytes;
    const charge = tokens(total) - tokens(previous);
    if (total > sourceTokens * 4 || charge > pool || encoded > wire) return false;
    wire -= encoded;
    pool -= charge;
    if (equivalent !== id) bySource.delete(equivalent);
    bySource.set(id, total);
    return true;
  };
}

function admitDirect(plan: Plan, image?: Image): Plan {
  const payload = structuredClone(plan.payload);
  const frame = { ...plan, payload, truncated: true };
  const affordable = () => assemble(frame, false, image).ok;
  if (payload && 'queries' in payload) {
    for (const q of [...payload.queries].reverse()) {
      if ('results' in q) {
        for (const chunk of [...q.results].reverse()) {
          if (prefix(chunk.text, value => (chunk.text = value))) return frame;
          q.results.pop();
          if (affordable()) return frame;
        }
      } else if (q.result) {
        for (const item of [...q.result.items].reverse()) {
          if (
            prefix(item.snippet, value => (item.snippet = value)) ||
            prefix(item.title, value => (item.title = value))
          )
            return frame;
          q.result.items.pop();
          if (
            !payload.queries.some(
              other =>
                'result' in other && other.result?.items.some(i => i.sourceId === item.sourceId)
            )
          )
            frame.sources = frame.sources.filter(s => s.sourceId !== item.sourceId);
          if (affordable()) return frame;
        }
      }
    }
    if ('title' in payload) payload.title = null;
  } else if (payload && 'matches' in payload) {
    payload.truncated = true;
    payload.title = null;
    while (payload.matches.length && !affordable()) payload.matches.pop();
  } else if (payload && 'requestedUrl' in payload) delete payload.requestedUrl;
  return frame;

  function prefix(text: string, set: (value: string) => void) {
    set('');
    if (!affordable()) return false;
    const scalars = Array.from(text);
    let lo = 0,
      hi = scalars.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      set(scalars.slice(0, mid).join(''));
      if (affordable()) lo = mid;
      else hi = mid - 1;
    }
    set(scalars.slice(0, lo).join(''));
    return true;
  }
}

export function publish(plan: Plan, jpeg?: string): Published {
  const output = tryPublish(plan, jpeg);
  requireLimit(!!output);
  return output;
}
export function tryPublish(plan: Plan, jpeg?: string): Published | undefined {
  let image: Image | undefined;
  if (jpeg !== undefined) {
    image = imageBlock.parse({ type: 'image', mimeType: 'image/jpeg', data: jpeg });
    requireLimit(
      !!plan.payload &&
        'bytes' in plan.payload &&
        Buffer.byteLength(jpeg, 'base64') === plan.payload.bytes
    );
  }
  if (plan.inspection && !matchesInspection(plan)) throw new ControlError('inspection_failed');
  const original = plan;
  const inspection = plan.inspection ?? inspect(plan);
  let sources = plan.sources.map(s => reported(s, inspection, { shouldIncludeCoordinates: true }));
  if (
    plan.retrieval === literalRetrieval &&
    sources.length === 1 &&
    sources[0].sourceId === 's1' &&
    !sources[0].findings?.length &&
    !sources[0].findingsOmitted &&
    eligible(sources[0])
  )
    sources[0] = pageRecord(sources[0].coverage);
  const observed = { ...plan, sources };
  if (sources.some(s => s.findings?.length))
    trimFindings(observed, () => assemble(plan, false, image, sources).ok);
  let candidate = assemble(plan, true, image, sources);
  if (!candidate.ok && !plan.inspection && assemble(plan, false, image).ok) {
    // Direct publication can receive an already filled I1b frame. Price
    // prefixes against the actual mandatory reports just as the selectors do.
    plan = admitDirect({ ...plan, inspection }, image);
    sources = plan.sources.map(s => reported(s, inspection));
    candidate = assemble(plan, true, image, sources);
  }
  if (!candidate.ok) return;
  const { output, bytes, total, textBytes, cost } = candidate;
  const { budget } = scope();
  budget.meter('resultBytes', total);
  budget.meter('resultTextBytes', textBytes);
  budget.meter('resultTokens', tokens(textBytes));
  budget.meter('envelopeBytes', bytes);
  budget.meter('evidenceTokens', cost.tokens);
  const delivered = plan === original ? undefined : output.structuredContent.payload;
  recordObservation(plan.sources, inspection, original, delivered);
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
