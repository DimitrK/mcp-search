import { runInspection } from './watchdog';
import { currentSignal, scope } from '../budget';
import { logInbound } from '../../../utils/logger';
import { policyVersion } from '../policy';
import type { Payload, Source } from '../../../mcp/results/contract';
import { scan, type Finding } from './scanner';
import { fields, type Fields, type InspectionLink } from './fields';
import { fingerprint, remember } from './replay';

export { extractions, type Fields } from './fields';
export { bindProjection, matchesInspection, recorded } from './replay';

export function inspectSearch(links: InspectionLink[]): Inspection {
  const sources = [...new Set(links.map(link => link.source))];
  return inspect({ sources, payload: null }, links);
}

export type Input = { sources: Source[]; payload: Payload | null; inspection?: Inspection };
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
export type Observation = {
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

export function inspect({ sources, payload }: Input, links?: InspectionLink[]): Inspection {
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
export function reported(
  source: Source,
  inspection: Inspection,
  { shouldIncludeCoordinates = false }: { shouldIncludeCoordinates?: boolean } = {}
): Source {
  const report = inspection.reports.get(source.sourceId);
  if (!report) return source;
  const findings = [...(source.findings ?? [])];
  let findingsOmitted = report.findingsOmitted;
  for (const f of report.findings) {
    if (!shouldIncludeCoordinates || f.code === 'invisible_run' || f.code === 'confusable_mix') {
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

export function recordObservation(
  sources: Source[],
  inspection: Inspection,
  plan?: Input,
  delivered?: Payload | null
): void {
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
  remember(observation, sources, inspection, plan, delivered);
}
