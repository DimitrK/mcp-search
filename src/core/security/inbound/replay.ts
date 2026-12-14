import { createHmac, randomBytes } from 'node:crypto';
import type { Payload, Source } from '../../../mcp/results/contract';
import type { Inspection, Observation, Input } from './coverage';
import { fields, type Fields } from './fields';

// Private, process-local comparison window. Neither the keyed index nor
// source identities or content are logged. Replay never reruns a detector.
const key = randomBytes(32);
type Entry = { original: string; admitted: string; visible?: string; observation: Observation };
const recent = new Map<string, Entry>();
const published = new WeakMap<Input, string>();
export function fingerprint(sourceId: string, parts?: Fields): string {
  const digest = createHmac('sha256', key).update(JSON.stringify(sourceId));
  if (parts) {
    for (const kind of ['text', 'metadata'] as const) {
      digest.update(kind);
      for (const field of parts[kind]) {
        digest.update(String(field.length) + ':').update(field, 'utf16le');
      }
    }
  }
  return digest.digest('base64url');
}

// Canonicalize record keys recursively. Arrays retain their evidence order.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, part: unknown) =>
    part && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : part
  );
}

function inputKey({ sources, payload, inspection }: Input, version: string): string {
  const input = inspection ? undefined : fields(payload);
  const digest = createHmac('sha256', key).update(version);
  for (const s of sources) {
    const hash =
      inspection?.reports.get(s.sourceId)?.digest ??
      fingerprint(s.sourceId, input?.get(s.sourceId));
    digest.update(canonical([s, hash]));
  }
  return digest.digest('base64url');
}

// Only selectors that inspected the original extraction can attest a clipped
// view. Keep both fingerprints off the wire and recheck the view at publication.
type Projection = { original: string; projected: string };
const projections = new WeakMap<Payload, Map<string, Projection>>();

export function bindProjection<T extends Input>(plan: T): T {
  const { payload, sources, inspection } = plan;
  if (!payload || !inspection) return plan;
  const input = fields(payload);
  const bindings = new Map<string, Projection>();
  for (const { sourceId } of sources) {
    const report = inspection.reports.get(sourceId);
    if (!report) continue;
    bindings.set(sourceId, {
      original: report.digest,
      projected: fingerprint(sourceId, input.get(sourceId)),
    });
  }
  projections.set(payload, bindings);
  return plan;
}

export function matchesInspection({ payload, sources, inspection }: Input): boolean {
  if (!inspection) return false;
  const input = fields(payload);
  const bindings = payload && projections.get(payload);
  return sources.every(({ sourceId }) => {
    const report = inspection.reports.get(sourceId);
    const parts = input.get(sourceId);
    if (!report) return !parts;
    if (report.sourceId !== sourceId) return false;
    const digest = fingerprint(sourceId, parts);
    const binding = bindings?.get(sourceId);
    return binding
      ? binding.original === report.digest && binding.projected === digest
      : report.digest === digest;
  });
}

// Equal inputs can produce different observations. Timing is telemetry, not
// a decision input. Republishing the same facts refreshes the same entry.
function identity(prefix: string, sources: Source[], inspection: Inspection): string {
  const digest = createHmac('sha256', key);
  for (const source of sources) {
    const report = inspection.reports.get(source.sourceId);
    if (!report) digest.update('absent');
    else {
      const { coverage, findings, findingsOmitted } = report;
      digest.update(canonical([coverage, findings, findingsOmitted]));
    }
  }
  return prefix + digest.digest('base64url');
}

export function recorded(input: Input, version: string): Observation | undefined {
  if (input.inspection && !matchesInspection(input)) return;
  const prefix = inputKey(input, version);
  const lookup = input.inspection ? identity(prefix, input.sources, input.inspection) : prefix;
  const id = input.inspection ? undefined : published.get(input);
  if (id) return id.startsWith(lookup) ? recent.get(id)?.observation : undefined;
  // Count matches by slot, even when several keys match the same publication.
  // A reconstruction without a unique match cannot choose an admission.
  let match: Observation | undefined;
  for (const { original, admitted, visible, observation } of recent.values()) {
    if (!original.startsWith(lookup) && !admitted.startsWith(lookup) && visible !== lookup)
      continue;
    if (match) return;
    match = observation;
  }
  return match;
}

export function remember(
  observation: Observation,
  sources: Source[],
  inspection: Inspection,
  plan?: Input,
  delivered?: Payload | null
): void {
  const { policyVersion } = observation;
  const binding = (list: Source[]): string => {
    const prefix = inputKey({ sources: list, payload: null, inspection }, policyVersion);
    return identity(prefix, list, inspection);
  };
  const admitted = binding(sources);
  const original = plan && plan.sources !== sources ? binding(plan.sources) : admitted;
  // Direct admission may shorten a retained field. Hash the validated reply
  // without the original inspection. This alias cannot attest an inspection.
  const projected =
    delivered === undefined ? undefined : inputKey({ sources, payload: delivered }, policyVersion);
  const visible = projected && !admitted.startsWith(projected) ? projected : undefined;
  const id = (original === admitted ? original : original + admitted) + (visible ?? '');
  if (plan) published.set(plan, id);
  recent.delete(id);
  recent.set(id, { original, admitted, visible, observation });
  if (recent.size > 1024) recent.delete(recent.keys().next().value!);
}
