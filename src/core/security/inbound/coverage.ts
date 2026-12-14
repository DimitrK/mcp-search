import { Script, createContext } from 'node:vm';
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
function fields(payload: Payload | null, links?: Link[]) {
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

export function inspectSearch(links: Link[]) {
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
export function flushObservations(log?: Parameters<typeof logInbound>[1]) {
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
const recent = new Map<string, Observation>();
const published = new WeakMap<Input, string>();
function fingerprint(parts?: Fields) {
  const digest = createHmac('sha256', key);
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

function inputKey({ sources, payload, inspection }: Input, version: string) {
  const input = inspection ? undefined : fields(payload);
  const digest = createHmac('sha256', key).update(version);
  for (const s of sources) {
    const hash = inspection?.reports.get(s.sourceId)?.digest ?? fingerprint(input?.get(s.sourceId));
    digest.update(JSON.stringify([s, hash]));
  }
  return digest.digest('base64url');
}

// Equal inputs can produce different observations. Timing is telemetry, not
// a decision input. Republishing the same facts refreshes the same entry.
function identity(prefix: string, sources: Source[], inspection: Inspection) {
  const digest = createHmac('sha256', key);
  for (const source of sources) {
    const report = inspection.reports.get(source.sourceId);
    if (!report) digest.update('absent');
    else {
      const { coverage, findings, findingsOmitted } = report;
      digest.update(JSON.stringify([coverage, findings, findingsOmitted]));
    }
  }
  return prefix + digest.digest('base64url');
}

export function recorded(input: Input, version: string) {
  const prefix = inputKey(input, version);
  if (input.inspection) return recent.get(identity(prefix, input.sources, input.inspection));
  const id = published.get(input);
  if (id) return id.startsWith(prefix) ? recent.get(id) : undefined;
  // A reconstructed plan has no inspection handle. Only a unique match
  // in the bounded window can answer this legacy lookup.
  let match: Observation | undefined;
  for (const [candidate, observation] of recent) {
    if (!candidate.startsWith(prefix)) continue;
    if (match) return;
    match = observation;
  }
  return match;
}

// A synchronous regexp cannot be interrupted by a Promise timeout. Only
// this fixed trampoline is compiled. Evidence is always data, never code.
const watchdog = new Script('run()');
const context = createContext();
const maxUnits = 65536;
function initial(source: Source, parts?: Fields): Report {
  return {
    sourceId: source.sourceId,
    digest: fingerprint(parts),
    coverage: { ...source.coverage },
    findings: [],
    findingsOmitted: source.findingsOmitted,
    wouldWithhold: null,
  };
}

function analyze(report: Report, kind: keyof Fields, values: string[]) {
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
      context.run = run;
      watchdog.runInContext(context, { timeout });
    } catch {
      if (next === before) break;
    } finally {
      delete context.run;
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

export function recordObservation(sources: Source[], inspection: Inspection, plan?: Input) {
  if (!sources.length) return;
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
  const prefix = inputKey({ sources, payload: null, inspection }, policyVersion);
  const id = identity(prefix, sources, inspection);
  if (plan) published.set(plan, id);
  recent.delete(id);
  recent.set(id, observation);
  if (recent.size > 1024) recent.delete(recent.keys().next().value!);
}
