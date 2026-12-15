import { Settlement, checkDeadline, requireLimit, scope, type Budget } from '../security/budget';
import { ceilings } from '../security/limits';
import type { RelevantChunkType } from '../../mcp/schemas';

interface Evidence {
  query: string;
  source: string;
  text: string;
  score: number;
  offset?: number;
}

interface Capacity {
  bytes: number;
  tokens: number;
}

interface Portion {
  text: string;
  truncated: boolean;
  cursor?: number;
}

const responseBytes = 24 * 1024;
const poolTokens = 2400;
const sourceTokens = 800;
const preference = 100;
const charsPerToken = 4;

// The caller supplies only eligible candidates and the capacity left after
// mandatory fields. Offsets count raw UTF-8 bytes. The response pays for
// JSON escapes as well. A scalar is indivisible in either representation.
function allocate(
  rows: (Evidence & { occurrence: number; workBytes?: number })[],
  capacity: Capacity,
  sourceLimit = sourceTokens
): Portion[] {
  let bytes = Math.min(responseBytes, capacity.bytes);
  const responseTokens = scope().budget.limits.resultTokens;
  let unitsLeft = Math.min(responseTokens, poolTokens, capacity.tokens) * charsPerToken;
  const bySource = new Map<string, number>();
  const byQuery = new Map<number, Map<string, number>>();
  for (const { occurrence, source } of rows) {
    if (!byQuery.has(occurrence)) byQuery.set(occurrence, new Map());
    byQuery.get(occurrence)!.set(source, 0);
  }
  const states = rows.map(
    ({ source, text, query, score, occurrence, offset = 0, workBytes = Infinity }) => {
      requireLimit(Number.isSafeInteger(offset) && offset >= 0);
      const raw = offset ? Buffer.from(text) : undefined;
      if (raw)
        requireLimit(offset === raw.length || (offset < raw.length && (raw[offset] & 192) !== 128));
      const rest = raw ? raw.toString('utf8', offset) : text;
      return { source, query, score, occurrence, offset, rest, workBytes, units: 0, delivered: 0 };
    }
  );
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const ranked = [...states].sort(
    (a, b) =>
      b.score - a.score ||
      compare(a.query, b.query) ||
      compare(a.source, b.source) ||
      a.occurrence - b.occurrence
  );
  // Continuations know their scores up front. Reserve source shares before
  // reading any text, including an exhausted or empty continuation.
  const sourceOwners = new Map<string, Set<number>>();
  for (const { source, occurrence, workBytes } of ranked) {
    if (!workBytes) continue;
    if (!sourceOwners.has(source)) sourceOwners.set(source, new Set());
    sourceOwners.get(source)!.add(occurrence);
  }
  for (const floor of [preference, Infinity]) {
    for (const state of ranked) {
      checkDeadline();
      const { source, occurrence, rest } = state;
      let used = bySource.get(source) ?? 0;
      const sources = byQuery.get(occurrence)!;
      let spent = sources.get(source)!;
      const owners = sourceOwners.get(source);
      if (!owners?.has(occurrence)) continue;
      const grant =
        owners.values().next().value === occurrence
          ? sourceLimit - preference * (owners.size - 1)
          : preference;
      const limit = Math.min(grant, Math.floor(floor / sources.size));
      for (const point of rest.slice(state.units)) {
        const extra =
          Math.ceil((state.units + point.length) / charsPerToken) -
          Math.ceil(state.units / charsPerToken);
        if (used + extra > sourceLimit || spent + extra > limit) break;
        const escaped = JSON.stringify(point);
        if (escaped.length - 2 > unitsLeft) break;
        const cost = Buffer.byteLength(escaped) - 2;
        const size = Buffer.byteLength(point);
        if (cost > bytes || state.delivered + size > state.workBytes) break;
        state.units += point.length;
        state.delivered += size;
        bytes -= cost;
        unitsLeft -= escaped.length - 2;
        used += extra;
        spent += extra;
      }
      bySource.set(source, used);
      sources.set(source, spent);
    }
  }
  return states.map(({ rest, offset, units, delivered }) => {
    const truncated = units < rest.length;
    return {
      text: rest.slice(0, units),
      truncated,
      ...(truncated && delivered > 0 && { cursor: offset + delivered }),
    };
  });
}

// Continuations are new calls. Only the trusted reader supplies eligible
// text and an offset. No caller-supplied offset conveys authorization.
export function settleEvidence(rows: Evidence[], capacity: Capacity) {
  const settlement = new Settlement(rows.map(row => row.query));
  const owners = settlement.owners;
  const portions = allocate(
    rows.map((row, i) => ({
      ...row,
      occurrence: i,
      workBytes: owners[i]?.remaining('textBytes') ?? 0,
    })),
    capacity
  );
  portions.forEach(({ text }, i) => {
    owners[i]?.queries(rows[i].query);
    owners[i]?.charge('textBytes', Buffer.byteLength(text));
  });
  return portions;
}

interface Group {
  preferFirst?: boolean;
  occurrence: number;
  query: string;
  source: string;
  chunks: RelevantChunkType[];
  truncate: () => void;
}

// Rank all completed results before delivery. A display title or metadata
// never participates in admission. Keep the provider's presentation order.
export function deliverEvidence<T>(
  groups: Group[],
  payload: { queries: T[]; warnings?: string[]; note?: string },
  owners: (Budget | undefined)[],
  compact: (occurrence: number, omitEvidence: boolean) => T
) {
  const rows = groups.flatMap(({ occurrence, query, source, chunks, truncate, preferFirst }) =>
    chunks.map((chunk, index) => ({
      query,
      source,
      occurrence,
      // Tie the leading literal hit with this source's best score. Stable
      // allocation preserves its position without changing any public score.
      score:
        preferFirst && index === 0
          ? Math.max(...chunks.map(row => row.score ?? 0))
          : chunk.score ?? 0,
      text: chunk.text,
      chunk,
      group: chunks,
      truncate,
    }))
  );
  const priority = groups.some(group => group.preferFirst);
  // Decide priority before measuring any frames. Only delivery capacity
  // is shared here. Each occurrence keeps its original work and source caps.
  const ranked = owners.flatMap((owner, occurrence) => {
    if (!owner) return [];
    const selected = rows.filter(row => row.occurrence === occurrence);
    if (priority) selected.sort((a, b) => b.score - a.score);
    return [{ owner, occurrence, selected }];
  });
  if (priority)
    ranked.sort((a, b) => {
      const left = a.selected[0];
      const right = b.selected[0];
      if (!left || !right) return Number(!!right) - Number(!!left);
      return (
        right.score - left.score ||
        (left.query < right.query ? -1 : left.query > right.query ? 1 : a.occurrence - b.occurrence)
      );
    });
  // Measure the exact response skeleton. Reserve the larger of the two
  // truncation markers for each group before admitting any evidence.
  const chunks = new Set(rows.map(row => row.chunk));
  const frame = (part: unknown) =>
    JSON.stringify(part, function (key, value) {
      if (key === 'text' && chunks.has(this)) return '';
      return typeof value === 'bigint' ? value.toString() : value;
    });
  // A sibling may add a degradation notice or return no chunks at all.
  // Reserve common fields and every owner's omission record first.
  const header = frame({
    ...payload,
    queries: [],
    warnings: ['raw_fallback', 'embedding_unavailable'],
    note: undefined,
  });
  const common =
    Math.max(0, payload.queries.length - 1) +
    Math.max(160, Buffer.byteLength(frame(payload.note ?? '')) + 8);
  let bytes = responseBytes - Buffer.byteLength(header) - common;
  // Settlement prices one copy of the ranked state. The publisher applies
  // the configured wire limit to both copies after choosing a page.
  let units = ceilings.resultTokens * charsPerToken - header.length - common;
  const minimum = payload.queries.map((_, i) => frame(compact(i, !!owners[i])));
  minimum.forEach((entry, i) => {
    if (owners[i]) return;
    bytes -= Buffer.byteLength(entry);
    units -= entry.length;
  });
  const count = ranked.length;
  const byteTarget = Math.floor(bytes / count);
  const unitTarget = Math.floor(units / count);
  for (const { occurrence } of ranked) {
    bytes -= Buffer.byteLength(minimum[occurrence]);
    units -= minimum[occurrence].length;
  }
  requireLimit(bytes >= 0 && units >= 0);
  ranked.forEach(({ owner, occurrence, selected }) => {
    bytes += Buffer.byteLength(minimum[occurrence]);
    units += minimum[occurrence].length;
    const entry = frame(compact(occurrence, false));
    const markers =
      groups.filter(group => group.occurrence === occurrence).length * ',"note":"truncated"'.length;
    let frameBytes = Buffer.byteLength(entry) + markers;
    let frameUnits = entry.length + markers;
    let byteShare = byteTarget;
    let unitShare = unitTarget;
    if (priority) {
      // A lower-ranked candidate's frame must not displace the leading text.
      // Price the escaped prefix that could actually use this source's grant.
      const first = JSON.stringify(selected[0]?.text.slice(0, preference * charsPerToken) ?? '');
      const neededBytes = Buffer.byteLength(first) - 2;
      const neededUnits = Math.ceil((first.length - 2) / charsPerToken) * charsPerToken;
      while (
        selected.length > 1 &&
        (frameBytes + neededBytes > Math.min(bytes, byteTarget) ||
          frameUnits + neededUnits > Math.min(units, unitTarget))
      ) {
        const row = selected.pop()!;
        const removed = frame(row.chunk);
        const comma = Number(row.group.length > 1);
        row.group.splice(row.group.indexOf(row.chunk), 1);
        row.truncate();
        frameBytes -= Buffer.byteLength(removed) + comma;
        frameUnits -= removed.length + comma;
      }
      // A leading hit can exceed an equal share. Fund it in the already
      // determined order, before a cheaper sibling can consume its space.
      byteShare = Math.min(bytes, Math.max(byteTarget, frameBytes + neededBytes));
      unitShare = Math.min(units, Math.max(unitTarget, frameUnits + neededUnits));
    }
    const freeBytes = byteShare - frameBytes;
    const freeUnits = unitShare - frameUnits;
    const capacity = { bytes: freeBytes, tokens: Math.floor(freeUnits / charsPerToken) };
    if (capacity.bytes < 0 || capacity.tokens < 0) {
      // Oversized mandatory fields must not revoke a sibling's success.
      const minimal = compact(occurrence, true);
      if (!priority)
        requireLimit(
          minimum[occurrence].length <= unitShare &&
            Buffer.byteLength(minimum[occurrence]) <= byteShare
        );
      bytes -= Buffer.byteLength(minimum[occurrence]);
      units -= minimum[occurrence].length;
      payload.queries[occurrence] = minimal;
      return;
    }
    bytes -= byteShare;
    units -= unitShare;
    const sourceLimit = owner.allowance?.rank
      ? preference
      : sourceTokens - preference * (count - 1);
    const portions = allocate(selected, capacity, sourceLimit);
    portions.forEach(({ text, truncated }, i) => {
      if (!truncated) return;
      selected[i].truncate();
      selected[i].chunk.text = text;
    });
    // Restore optional display data only when the complete representation fits.
    const full = JSON.stringify(payload.queries[occurrence]);
    if (full.length > unitShare || Buffer.byteLength(full) > byteShare)
      payload.queries[occurrence] = compact(occurrence, false);
  });
  for (const { chunks } of groups) {
    for (let i = chunks.length - 1; i >= 0; i--) if (!chunks[i].text) chunks.splice(i, 1);
  }
}
