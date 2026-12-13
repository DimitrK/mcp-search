import { effectiveLimits } from '../../core/security/budget';
import { issue, type PageState, type Position } from '../../core/security/continuations';
import { flows } from '../../core/security/policy';
import { allocate, type Offer } from './allocation';
import { literalRetrieval, type FindPayload, type ReadPayload } from './contract';
import { pageRecord, type Plan } from './envelope';
import { fits, publish, tryPublish } from './publish';

export function findPage(payload: FindPayload) {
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
export function readPage(
  state: PageState,
  session: string,
  position?: Position[],
  previous?: string
) {
  const { payload: original, retrieval } = state;
  const positions = original.queries.map((_, i) => ({ index: 0, offset: 0, ...position?.[i] }));
  const payload: ReadPayload = {
    ...original,
    queries: original.queries.map((q, i) => {
      const { index, offset } = positions[i];
      const results = q.results.slice(index);
      if (offset) results[0] = { ...results[0], text: results[0].text.slice(offset) };
      return { ...q, results };
    }),
  };
  const plan: Plan = {
    sources: [pageRecord()],
    payload,
    retrieval,
    conditions: payload.queries.some(q => q.outcome) ? ['no_relevant_content'] : [],
  };
  // Avoid serializing a large document just to discover that it cannot fit.
  const sourceBytes = effectiveLimits().sourceTokens * 4;
  const small = payload.queries.every(
    q => q.results.length <= 40 && q.results.every(c => Buffer.byteLength(c.text) <= sourceBytes)
  );
  if (small) {
    const full = tryPublish(plan);
    if (full) return full;
  }
  plan.truncated = true;
  if (flows().retain) plan.cursor = 'x'.repeat(43);
  const groups = payload.queries.map(q => {
    const chunks = q.results;
    q.results = [];
    return chunks.map(
      (c, index): Offer => ({
        sourceId: c.sourceId,
        text: c.text,
        score: c.score ?? 0,
        set(value) {
          if (!value) q.results.splice(index, 1);
          else {
            const { sectionPath: _path, ...fields } = c;
            q.results[index] = { ...fields, text: value };
          }
        },
      })
    );
  });
  // Optional title and headings cannot prevent forward progress.
  payload.title = null;
  const lengths = allocate(plan, groups);
  let more = false;
  for (const [i, group] of groups.entries()) {
    const pos = positions[i];
    for (const offer of group) {
      const n = lengths.get(offer) ?? 0;
      if (n < offer.text.length) {
        pos.offset += n;
        more = true;
        break;
      }
      pos.index++;
      pos.offset = 0;
    }
  }
  // Positions are string indices for replay, never byte budgets. Only
  // advertise a cursor if actual returned text advanced a query.
  const progress = positions.some(({ index, offset }, i) => {
    const start = position?.[i] ?? { index: 0, offset: 0 };
    return (
      payload.queries[i].results.some(c => c.text) &&
      (index > start.index || (index === start.index && offset > start.offset))
    );
  });
  if (more && progress && plan.cursor) {
    // Probe the next page's smallest complete code point before advertising
    // continuation. A very large mandatory query can exhaust all capacity.
    const next: ReadPayload = {
      ...payload,
      queries: payload.queries.map(q => ({ ...q, results: [] })),
    };
    const usable = positions.some(({ index, offset }, i) => {
      const chunk = original.queries[i].results[index];
      const cp = chunk?.text.codePointAt(offset);
      if (cp === undefined) return false;
      const { sectionPath: _path, ...fields } = chunk;
      next.queries[i].results = [{ ...fields, text: String.fromCodePoint(cp) }];
      const ok = fits({ ...plan, payload: next });
      next.queries[i].results = [];
      return ok;
    });
    plan.cursor = usable ? issue(state, positions, session, previous) : undefined;
  } else delete plan.cursor;
  return publish(plan);
}
