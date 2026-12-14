import { allPathsMissed } from '../../core/similarity/retrieval';
import { effectiveLimits } from '../../core/security/budget';
import { issue, type PageState, type Position } from '../../core/security/continuations';
import { flows } from '../../core/security/policy';
import { allocate, type Offer } from './allocation';
import { boundedPath, boundedText } from './fields';
import { cursorBytes, literalRetrieval, type FindPayload, type ReadPayload } from './contract';
import { pageRecord, type Plan } from './envelope';
import { bothCopies, fits, publish, tryPublish } from './publish';

export function findPage(payload: FindPayload) {
  const titleField = payload.title && boundedText(payload.title, 'title');
  let clipped = titleField !== payload.title;
  const windows = payload.matches.map(m => {
    const sectionPath = boundedPath(m.sectionPath);
    if (sectionPath !== m.sectionPath) clipped = true;
    return { ...m, sectionPath };
  });
  payload = {
    ...payload,
    title: titleField,
    matches: windows,
    truncated: clipped || payload.truncated,
  };
  const plan: Plan = {
    sources: [pageRecord()],
    payload,
    retrieval: literalRetrieval,
    truncated: payload.truncated,
    conditions: payload.totalMatches ? [] : ['no_relevant_content'],
  };
  // Overlapping literal matches can merge into a single multi-megabyte
  // range. Do not materialize two serialized copies of an oversized window.
  const sourceBytes = effectiveLimits().sourceTokens * 4;
  const large = (s: string) => Buffer.byteLength(s) > sourceBytes;
  const oversized = (m: FindPayload['matches'][number]) =>
    large(m.text) || large(m.context) || m.sectionPath.some(large);
  if (!(payload.title && large(payload.title)) && !payload.matches.some(oversized)) {
    const full = tryPublish(plan);
    if (full) return full;
  }
  plan.truncated = payload.truncated = true;
  const { matches, title } = payload;
  payload.matches = [];
  payload.title = null;
  for (const match of matches) {
    if (large(match.text) || large(match.context)) break;
    payload.matches.push({ ...match, sectionPath: [] });
    if (!fits(plan)) {
      payload.matches.pop();
      break;
    }
  }
  for (const [i, match] of payload.matches.entries()) {
    const path = matches[i].sectionPath;
    if (!path.length || path.some(large)) continue;
    match.sectionPath = path;
    if (!fits(plan)) match.sectionPath = [];
  }
  if (title && !large(title)) {
    payload.title = title;
    if (!fits(plan)) payload.title = null;
  }
  return publish(plan);
}

// The handle has a fixed wire cost. Only nonterminal pages need this frame.
const cursorReserve = 'x'.repeat(cursorBytes);
type ReadPlan = Plan & { payload: ReadPayload };

function remaining(state: PageState, positions: Position[]): ReadPlan {
  const { payload, retrieval } = state;
  const title = payload.title && boundedText(payload.title, 'title');
  let truncated = title !== payload.title || payload.queries.some(q => q.note === 'truncated');
  const queries = payload.queries.map((q, i) => {
    const { index, offset } = positions[i];
    const results: typeof q.results = [];
    for (let j = index; j < q.results.length; j++) {
      const chunk = q.results[j];
      if (!chunk?.text) continue;
      const text = j === index ? chunk.text.slice(offset) : chunk.text;
      if (!text) continue;
      const sectionPath = chunk.sectionPath && boundedPath(chunk.sectionPath);
      if (sectionPath !== chunk.sectionPath) truncated = true;
      results.push({ ...chunk, text, ...(sectionPath && { sectionPath }) });
    }
    return { ...q, results };
  });
  return {
    sources: [pageRecord()],
    payload: { ...payload, title, queries },
    retrieval,
    truncated,
    conditions:
      retrieval.semanticCoverage === 'complete' && allPathsMissed(queries)
        ? ['no_relevant_content']
        : [],
  };
}

// A terminal response never pays for a continuation, including when its
// metadata must be omitted. Keep this same decision for the replay check.
function terminal(plan: ReadPlan) {
  const { payload } = plan;
  const limit = 4 * Math.min(effectiveLimits().sourceTokens, effectiveLimits().evidenceTokens);
  let bytes = 0;
  for (const q of payload.queries) {
    for (const c of q.results) {
      bytes += Buffer.byteLength(c.text);
      if (bytes > limit) return false;
    }
  }
  if (fits(plan)) return true;
  if (payload.title !== null) {
    payload.title = null;
    plan.truncated = true;
    if (fits(plan)) return true;
  }
  for (const q of payload.queries) for (const c of q.results) delete c.sectionPath;
  plan.truncated = true;
  return fits(plan);
}

export function readPage(
  state: PageState,
  session: string,
  position?: Position[],
  previous?: string
) {
  const positions = state.payload.queries.map((_, i) => ({
    index: 0,
    offset: 0,
    ...position?.[i],
  }));
  const plan = remaining(state, positions);
  if (!state.continuation && terminal(plan)) return publish(plan);
  if (state.continuation) {
    const { continuation, ...snapshot } = state;
    state = { ...snapshot, payload: { ...snapshot.payload, queries: continuation } };
  }
  plan.truncated = true;
  plan.payload.title = null;
  const retain = flows().retain;
  const groups = plan.payload.queries.map(q => {
    const chunks = q.results;
    q.results = [];
    return chunks.map(
      ({ sectionPath: _path, ...c }, index): Offer => ({
        framing: bothCopies(JSON.stringify({ ...c, text: '' })) + (index ? 2 : 0),
        sourceId: c.sourceId,
        text: boundedText(c.text, 'reference'),
        score: c.score ?? 0,
        set(text) {
          q.results.push({ ...c, text });
        },
      })
    );
  });
  const lengths = allocate(retain ? { ...plan, cursor: cursorReserve } : plan, groups);
  let more = false;
  for (const [i, group] of groups.entries()) {
    const pos = positions[i];
    const chunks = state.payload.queries[i].results;
    let j = 0;
    while (pos.index < chunks.length) {
      const text = chunks[pos.index]?.text;
      if (text && pos.offset < text.length) {
        pos.offset += lengths.get(group[j++]) ?? 0;
        if (pos.offset < text.length) {
          more = true;
          break;
        }
      }
      pos.index++;
      pos.offset = 0;
    }
  }
  if (retain && more && lengths.size) {
    const next = remaining(state, positions);
    if (terminal(next) || canContinue(next))
      plan.cursor = issue(state, positions, session, previous);
  }
  return publish(plan);
}

function canContinue(plan: ReadPlan) {
  const queries = plan.payload.queries.map(q => ({ ...q, results: [] as typeof q.results }));
  const payload = { ...plan.payload, title: null, queries };
  return plan.payload.queries.some((q, i) => {
    if (!q.results.length) return false;
    const { sectionPath: _path, ...chunk } = q.results[0];
    const text = String.fromCodePoint(chunk.text.codePointAt(0)!);
    queries[i].results.push({ ...chunk, text });
    const ok = fits({ ...plan, payload, truncated: true, cursor: cursorReserve });
    queries[i].results.pop();
    return ok;
  });
}
