import { Settlement, checkDeadline, requireLimit } from '../security/budget';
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
const responseTokens = 2000;
const poolTokens = 2400;
const sourceTokens = 800;
const preference = 100;
const charsPerToken = 4;

// The caller supplies only eligible candidates and the capacity left after
// mandatory fields. Offsets count raw UTF-8 bytes. The response pays for
// JSON escapes as well. A scalar is indivisible in either representation.
function allocate(
  rows: (Evidence & { occurrence: number; workBytes?: number })[],
  capacity: Capacity
): Portion[] {
  let bytes = Math.min(responseBytes, capacity.bytes);
  let tokens = Math.min(responseTokens, poolTokens, capacity.tokens);
  const bySource = new Map<string, number>();
  const byQuery = new Map<number, number>();
  const states = rows.map(
    ({ source, text, query, score, occurrence, offset = 0, workBytes = Infinity }) => {
      requireLimit(Number.isSafeInteger(offset) && offset >= 0);
      const raw = offset ? Buffer.from(text) : undefined;
      if (raw) requireLimit(offset <= raw.length && (raw[offset] & 192) !== 128);
      const rest = raw ? raw.toString('utf8', offset) : text;
      return { source, query, score, occurrence, offset, rest, workBytes, units: 0, delivered: 0 };
    }
  );
  const ranked = [...states].sort(
    (a, b) =>
      b.score - a.score ||
      a.query.localeCompare(b.query) ||
      a.source.localeCompare(b.source) ||
      a.occurrence - b.occurrence
  );
  for (const floor of [preference, Infinity]) {
    for (const state of ranked) {
      checkDeadline();
      const { source, occurrence, rest } = state;
      let used = bySource.get(source) ?? 0;
      let spent = byQuery.get(occurrence) ?? 0;
      for (const point of rest.slice(state.units)) {
        const extra =
          Math.ceil((state.units + point.length) / charsPerToken) -
          Math.ceil(state.units / charsPerToken);
        if (extra > tokens || used + extra > sourceTokens || spent + extra > floor) break;
        const cost = Buffer.byteLength(JSON.stringify(point)) - 2;
        const size = Buffer.byteLength(point);
        if (cost > bytes || state.delivered + size > state.workBytes) break;
        state.units += point.length;
        state.delivered += size;
        bytes -= cost;
        tokens -= extra;
        used += extra;
        spent += extra;
      }
      bySource.set(source, used);
      byQuery.set(occurrence, spent);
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
  const owners = settlement.requested.map(({ index }) => settlement.slots[index]?.child);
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
  occurrence: number;
  query: string;
  source: string;
  chunks: RelevantChunkType[];
  truncate: () => void;
}

// Rank all completed results before delivery. A display title or metadata
// never participates in admission. Keep the provider's presentation order.
export function deliverEvidence(groups: Group[]) {
  const rows = groups.flatMap(({ occurrence, query, source, chunks, truncate }) =>
    chunks.map(chunk => ({
      query,
      source,
      occurrence,
      score: chunk.score ?? 0,
      text: chunk.text,
      chunk,
      truncate,
    }))
  );
  if (!rows.length) return;
  const portions = allocate(rows, { bytes: responseBytes, tokens: responseTokens });
  portions.forEach(({ text, truncated }, i) => {
    if (!truncated) return;
    rows[i].truncate();
    rows[i].chunk.text = text;
  });
  for (const { chunks } of groups) {
    for (let i = chunks.length - 1; i >= 0; i--) if (!chunks[i].text) chunks.splice(i, 1);
  }
}
