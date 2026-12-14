import { logInbound } from '../../../utils/logger';
import { createHmac, randomBytes } from 'node:crypto';
import { policyVersion } from '../policy';
import type { ReadPayload, Payload, Source } from '../../../mcp/results/contract';
import { scan, type Finding } from './scanner';

type Fields = { text: string[]; metadata: string[] };

// Source-local coordinate space: nonempty text fields in delivery order,
// then metadata in delivery order. One LF separates adjacent fields.
// Inspect each independently so a field can't quote a subsequent field.
function fields(payload: Payload | null) {
  const sources = new Map<string, Fields>();
  function add(id: string, kind: keyof Fields, ...parts: (string | null | undefined)[]) {
    const entry = sources.get(id) ?? { text: [], metadata: [] };
    for (const part of parts) if (part) entry[kind].push(part);
    sources.set(id, entry);
  }
  function chunks(items: ReadPayload['queries'][number]['results']) {
    for (const c of items) {
      add(c.sourceId, 'text', c.text);
      add(c.sourceId, 'metadata', ...(c.sectionPath ?? []));
    }
  }
  if (!payload) return sources;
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
      else
        for (const item of q.result?.items ?? []) {
          add(item.sourceId, 'text', item.snippet);
          add(
            item.sourceId,
            'metadata',
            item.title,
            item.link,
            item.displayLink,
            item.formattedUrl
          );
          chunks(item.inPageMatchingReferences?.relevantChunks ?? []);
        }
    }
  return sources;
}

type Input = { sources: Source[]; payload: Payload | null };
type Observation = {
  policyVersion: string;
  scannerMicros: number;
  sources: readonly { sourceId: string; wouldWithhold: boolean; coverage: Source['coverage'] }[];
};

// Live observations have no ground-truth labels. Keep rates based on
// labelled examples separate from these production counts.
let total = 0,
  flagged = 0;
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
        wouldWithholdRate: flagged / total,
        p50Micros: percentile(0.5),
        p95Micros: percentile(0.95),
      },
      log
    );
  } catch {
    // Telemetry must not affect publication.
  }
  total = flagged = times.length = 0;
}

// Private, process-local comparison window. Neither the keyed index nor
// source identities or content are logged. Replay never reruns a detector.
const key = randomBytes(32);
const recent = new Map<string, Observation>();
function identity(sources: Source[], input: Map<string, Fields>, version: string) {
  const digest = createHmac('sha256', key).update(version);
  for (const s of sources)
    digest.update(
      JSON.stringify([s.sourceId, s.classification, s.decision, input.get(s.sourceId)])
    );
  return digest.digest('base64url');
}

export function recorded({ sources, payload }: Input, version: string) {
  return recent.get(identity(sources, fields(payload), version));
}

export function inspect({ sources, payload }: Input) {
  const start = performance.now();
  const input = fields(payload);
  const inspected = sources.map(source => {
    const parts = input.get(source.sourceId);
    if (!parts) return source;
    const coverage = { ...source.coverage };
    const findings: Finding[] = [];
    let offset = 0,
      findingsOmitted = source.findingsOmitted;
    for (const kind of ['text', 'metadata'] as const) {
      let completed = 0;
      for (const field of parts[kind]) {
        try {
          for (const f of scan(field)) {
            // More than this could never fit the logical envelope.
            if (findings.length >= 64) findingsOmitted++;
            else findings.push({ ...f, start: offset + f.start, end: offset + f.end });
          }
          completed++;
        } catch {
          // A failed analysis is local to this field. Do not copy exception
          // data into the response or skip later fields.
        }
        offset += field.length + 1;
      }
      if (parts[kind].length)
        coverage[kind] =
          completed === parts[kind].length ? 'complete' : completed ? 'partial' : 'failed';
    }
    return {
      ...source,
      coverage,
      findingsOmitted,
      ...(findings.length && { findings: [...(source.findings ?? []), ...findings] }),
    };
  });

  const observation = Object.freeze({
    policyVersion,
    scannerMicros: Math.round((performance.now() - start) * 1000),
    sources: Object.freeze(
      inspected.map(s =>
        Object.freeze({
          sourceId: s.sourceId,
          coverage: Object.freeze({ ...s.coverage }),
          wouldWithhold: !!s.findings?.length || s.findingsOmitted > 0,
        })
      )
    ),
  });
  return {
    sources: inspected,
    record() {
      if (!sources.length) return;
      total += sources.length;
      flagged += observation.sources.filter(s => s.wouldWithhold).length;
      times.push(observation.scannerMicros);
      if (times.length >= 256) flushObservations();
      const id = identity(sources, input, policyVersion);
      recent.delete(id);
      recent.set(id, observation);
      if (recent.size > 1024) recent.delete(recent.keys().next().value!);
    },
  };
}
