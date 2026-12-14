import { runInspection } from './watchdog';
import { currentSignal, scope } from '../budget';
import { logInbound } from '../../../utils/logger';
import { createHmac, randomBytes } from 'node:crypto';
import { policyVersion } from '../policy';
import type { ReadPayload, Payload, Source, Item } from '../../../mcp/results/contract';
import { scan, type Finding } from './scanner';

export type Fields = { text: string[]; metadata: string[] };

// The handler has access to the full extraction, including text outside
// all result windows. Keep it out of the payload and cursor serialization.
export const extractions = new WeakMap<Payload, Fields>();
type Link = {
  source: Source;
  item: Item;
  display: Pick<Item, 'displayLink' | 'formattedUrl'>;
  extraction?: Fields;
};

// Each representation has its own UTF-16 coordinate space, with one LF
// between adjacent nonempty fields.
// Inspect each independently so a field can't quote a subsequent field.
function fields(payload: Payload | null, links?: Link[]): Map<string, Fields> {
  const sources = new Map<string, Fields>();
  function add(id: string, kind: keyof Fields, ...parts: (string | null | undefined)[]) {
    const entry = sources.get(id) ?? { text: [], metadata: [] };
    for (const part of parts) if (typeof part === 'string' && part) entry[kind].push(part);
    sources.set(id, entry);
  }
  function chunks(items: ReadPayload['queries'][number]['results'], id?: string) {
    for (const c of items) {
      if (!c) continue; // Cursor snapshots preserve sparse chunk indices.
      add(id ?? c.sourceId, 'text', c.text);
      add(id ?? c.sourceId, 'metadata', ...(c.sectionPath ?? []));
    }
  }
  function addItem(item: Item, id: string, display: Link['display'] = item, page?: Fields) {
    add(id, 'text', item.snippet);
    add(id, 'metadata', item.title, item.link, display.displayLink, display.formattedUrl);
    if (page) {
      for (const text of page.text) add(id, 'text', text);
      for (const value of page.metadata) add(id, 'metadata', value);
    } else chunks(item.inPageMatchingReferences?.relevantChunks ?? [], id);
  }
  for (const link of links ?? [])
    addItem(link.item, link.source.sourceId, link.display, link.extraction);
  // Only the original provider item establishes that the snippet really
  // was empty. Empty fields on an already projected item may be redactions.
  for (const link of links ?? []) {
    const parts = sources.get(link.source.sourceId)!;
    if (!parts.text.length && link.item.snippet === '') parts.text.push('');
  }
  if (!payload) return sources;
  const extraction = extractions.get(payload);
  if (extraction && 'sourceId' in payload) return sources.set(payload.sourceId, extraction);
  if ('sourceId' in payload) {
    add(
      payload.sourceId,
      'metadata',
      'title' in payload ? payload.title : null,
      payload.url,
      'requestedUrl' in payload ? payload.requestedUrl : null
    );
  }
  if ('matches' in payload)
    for (const m of payload.matches) {
      add(m.sourceId, 'text', m.text, m.context);
      add(m.sourceId, 'metadata', ...m.sectionPath);
    }
  if ('queries' in payload)
    for (const q of payload.queries) {
      if ('results' in q) chunks(q.results);
      else for (const item of q.result?.items ?? []) addItem(item, item.sourceId);
    }
  return sources;
}

export function inspectSearch(links: Link[]): Inspection {
  const sources = [...new Set(links.map(link => link.source))];
  return inspect({ sources, payload: null }, links);
}

type Input = { sources: Source[]; payload: Payload | null; inspection?: Inspection };
type Detail = Finding & { modality: keyof Fields };
interface Report {
  sourceId: string;
  digest: string;
  coverage: Source['coverage'];
  findings: Detail[];
  findingsOmitted: number;
  wouldWithhold: boolean | null;
}
export interface Inspection {
  scannerMicros: number;
  reports: Map<string, Report>;
}
type Observation = {
  policyVersion: string;
  scannerMicros: number;
  sources: readonly (Omit<Report, 'digest' | 'findings'> & { findings: readonly Detail[] })[];
};

// Live observations have no ground-truth labels. Keep rates based on
// labelled examples separate from these production counts.
let total = 0,
  flagged = 0,
  unknown = 0;
const times: number[] = [];
export function flushObservations(log?: Parameters<typeof logInbound>[1]): void {
  if (!total) return;
  times.sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(p * times.length) - 1];
  try {
    logInbound(
      {
        sources: total,
        wouldWithholdCount: flagged,
        ...(unknown && { unknownCount: unknown }),
        ...(total > unknown && { wouldWithholdRate: flagged / (total - unknown) }),
        p50Micros: percentile(0.5),
        p95Micros: percentile(0.95),
      },
      log
    );
  } catch {
    // Telemetry must not affect publication.
  }
  total = flagged = unknown = times.length = 0;
}

// Private, process-local comparison window. Neither the keyed index nor
// source identities or content are logged. Replay never reruns a detector.
const key = randomBytes(32);
const recent = new Map<string, { original: string; admitted: string; observation: Observation }>();
const published = new WeakMap<Input, string>();
function fingerprint(sourceId: string, parts?: Fields): string {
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
  // Both identities live in one slot, so refresh and eviction are atomic.
  // A reconstruction without a unique match cannot choose an admission.
  let match: Observation | undefined;
  for (const { original, admitted, observation } of recent.values()) {
    if (!original.startsWith(lookup) && !admitted.startsWith(lookup)) continue;
    if (match) return;
    match = observation;
  }
  return match;
}

const maxUnits = 65536;
function initial(source: Source, parts?: Fields): Report {
  return {
    sourceId: source.sourceId,
    digest: fingerprint(source.sourceId, parts),
    coverage: { ...source.coverage },
    findings: [],
    findingsOmitted: source.findingsOmitted,
    wouldWithhold: null,
  };
}

function analyze(report: Report, kind: keyof Fields, values: string[]): void {
  const { findings, coverage } = report;
  let completed = 0,
    offset = 0;
  coverage[kind] = 'failed';
  for (const field of values) {
    if (offset >= maxUnits) break;
    let length = Math.min(field.length, maxUnits - offset);
    if (length < field.length && /[\ud800-\udbff]/.test(field[length - 1])) length--;
    if (!length && field.length) break;
    try {
      const hits = scan(field.slice(0, length));
      if (
        hits.some(
          f =>
            !Number.isSafeInteger(f.start) ||
            !Number.isSafeInteger(f.end) ||
            f.start < 0 ||
            f.end <= f.start ||
            f.end > length
        )
      )
        continue;
      for (const f of hits) {
        if (findings.length >= 64) report.findingsOmitted++;
        else findings.push({ ...f, modality: kind, start: offset + f.start, end: offset + f.end });
      }
      if (length === field.length) completed++;
      coverage[kind] = completed === values.length ? 'complete' : 'partial';
    } catch {
      // A decoder exception cannot affect the next field.
    } finally {
      offset += field.length + 1;
    }
  }
}

export function inspect({ sources, payload }: Input, links?: Link[]): Inspection {
  const start = performance.now();
  const input = fields(payload, links);
  const deadline = Math.min(start + 220, currentSignal() ? scope().end - 50 : Infinity);
  const reports = new Map<string, Report>();
  const jobs: (() => void)[] = [];
  for (const source of sources) {
    const parts = input.get(source.sourceId);
    const report = initial(source, parts);
    reports.set(source.sourceId, report);
    if (!parts) continue;
    for (const kind of ['text', 'metadata'] as const) {
      if (parts[kind].length) jobs.push(() => analyze(report, kind, parts[kind]));
    }
  }
  // Arm one watchdog for the batch. Advance before entering each modality
  // so an interruption skips only the interrupted job and can never retry it.
  let next = 0;
  const run = () => {
    while (next < jobs.length) jobs[next++]();
  };
  while (next < jobs.length) {
    const timeout = Math.min(100, Math.floor(deadline - performance.now()));
    if (timeout < 1) break;
    const before = next;
    try {
      runInspection(run, timeout);
    } catch {
      if (next === before) break;
    }
  }
  for (const source of sources) {
    const report = reports.get(source.sourceId)!;
    const { coverage, findings } = report;
    const positive = findings.length > 0 || !!source.findings?.length || source.findingsOmitted > 0;
    const complete =
      !!input.get(source.sourceId)?.text.length &&
      coverage.text === 'complete' &&
      coverage.metadata === 'complete';
    report.wouldWithhold = positive ? true : complete ? false : null;
  }
  return { reports, scannerMicros: Math.round((performance.now() - start) * 1000) };
}

// Reserve every omission first. Coordinates may replace an omission only
// after evidence has been admitted. Non-directional Unicode findings have
// no truthful code in v1.
export function reported(source: Source, inspection: Inspection, coordinates = false): Source {
  const report = inspection.reports.get(source.sourceId);
  if (!report) return source;
  const findings = [...(source.findings ?? [])];
  let findingsOmitted = report.findingsOmitted;
  for (const f of report.findings) {
    if (!coordinates || f.code === 'invisible_run' || f.code === 'confusable_mix') {
      findingsOmitted++;
      continue;
    }
    findings.push({
      code: f.code === 'unicode_direction_control' ? f.code : 'instruction_like_text',
      representation: f.modality === 'text' ? 'extracted_text' : 'metadata',
      unit: f.unit,
      offset: f.start,
      length: f.end - f.start,
    });
  }
  return {
    ...source,
    coverage: report.coverage,
    findingsOmitted,
    ...(findings.length && { findings }),
  };
}

export function recordObservation(sources: Source[], inspection: Inspection, plan?: Input): void {
  if (!sources.length && !plan?.sources.length) return;
  const observation = Object.freeze({
    policyVersion,
    scannerMicros: inspection.scannerMicros,
    sources: Object.freeze(
      sources.map(source => {
        const report = inspection.reports.get(source.sourceId) ?? initial(source);
        const { digest: _digest, ...detail } = report;
        return Object.freeze({
          ...detail,
          coverage: Object.freeze({ ...detail.coverage }),
          findings: Object.freeze(detail.findings.map(f => Object.freeze({ ...f }))),
        });
      })
    ),
  });
  total += sources.length;
  flagged += observation.sources.filter(s => s.wouldWithhold).length;
  unknown += observation.sources.filter(s => s.wouldWithhold === null).length;
  times.push(observation.scannerMicros);
  if (times.length >= 256) flushObservations();
  const binding = (list: Source[]): string => {
    const prefix = inputKey({ sources: list, payload: null, inspection }, policyVersion);
    return identity(prefix, list, inspection);
  };
  const admitted = binding(sources);
  const original = plan && plan.sources !== sources ? binding(plan.sources) : admitted;
  const id = original === admitted ? original : original + admitted;
  if (plan) published.set(plan, id);
  recent.delete(id);
  recent.set(id, { original, admitted, observation });
  if (recent.size > 1024) recent.delete(recent.keys().next().value!);
}
