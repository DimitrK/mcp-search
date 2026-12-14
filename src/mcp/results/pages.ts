import { textBytes } from '../../core/content/textBytes';
import { allPathsMissed } from '../../core/similarity/retrieval';
import { effectiveLimits } from '../../core/security/budget';
import { issue, type PageState, type Position } from '../../core/security/continuations';
import { flows } from '../../core/security/policy';
import { allocate, partition, type Offer } from './allocation';
import { boundedPath, boundedText } from './fields';
import { cursorBytes, literalRetrieval, type FindPayload } from './contract';
import { pageRecord, type Plan } from './envelope';
import {
  bothCopies,
  failure,
  fits,
  openingCapacities,
  ownerCapacities,
  publish,
  tryPublish,
  type Take,
} from './publish';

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
type ReadPlan = Omit<Plan, 'payload' | 'retrieval'> & Pick<PageState, 'payload' | 'retrieval'>;

function remaining(state: PageState, positions?: Position[]): ReadPlan {
  const { payload, retrieval } = state;
  const title = payload.title && boundedText(payload.title, 'title');
  let truncated = title !== payload.title || payload.queries.some(q => q.note === 'truncated');
  const queries = payload.queries.map((q, i) => {
    const { index, offset } = positions?.[i] ?? { index: 0, offset: 0 };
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
function terminal(plan: ReadPlan, ranks?: PageState['ownerRanks']): ReadPlan | undefined {
  const { payload } = plan;
  const limit = 4 * Math.min(effectiveLimits().sourceTokens, effectiveLimits().evidenceTokens);
  let bytes = 0;
  for (const [i, q] of payload.queries.entries()) {
    // An idle owner must not enlarge its sibling's portion on a sparse page.
    if (ranks?.[i] !== undefined && !q.results.length) return;
    for (const c of q.results) {
      bytes += Buffer.byteLength(c.text);
      if (bytes > limit) return;
    }
  }
  if (fits(plan)) return plan;
  // Probe copies so a failed terminal check cannot erase a paid heading.
  const bare = { ...plan, payload: { ...payload, title: null }, truncated: true };
  if (payload.title !== null && fits(bare)) return bare;
  bare.payload.queries = payload.queries.map(q => ({
    ...q,
    results: q.results.map(({ sectionPath: _path, ...chunk }) => chunk),
  }));
  if (fits(bare)) return bare;
}

// Keep the query strings and cursor in the common frame. Each owner pays
// for its own outcome, chunk framing and any degradation notices it needs.
function readCapacities(plan: ReadPlan, ranks: (number | undefined)[]): Take[] {
  const { payload, retrieval } = plan;
  const queries = payload.queries.map((q, i) =>
    ranks[i] === undefined ? q : { query: q.query, results: [] }
  );
  const raw = payload.warnings?.filter(w => w !== 'embedding_unavailable');
  const warnings = raw?.length ? raw : undefined;
  const cost = (value: unknown) => bothCopies(JSON.stringify(value));
  const warningCost = cost({ warnings: payload.warnings }) - cost({ warnings });
  const frame: ReadPlan = {
    ...plan,
    retrieval: {
      ...retrieval,
      method: 'hybrid',
      semanticCoverage: retrieval.semanticCoverage === 'partial' ? 'partial' : 'complete',
      error: undefined,
    },
    payload: { ...payload, queries, warnings, note: undefined },
  };
  const charges = payload.queries.map(
    (q, i) =>
      cost(q) - cost(queries[i]) + (q.warnings?.includes('embedding_unavailable') ? warningCost : 0)
  );
  return ownerCapacities(frame, ranks, charges);
}

// Use the same first chunk and UTF-8 scalar for admission and cursor replay.
// Never scan past an unaffordable priority hit to find a cheaper later one.
function rankedPage(plan: ReadPlan, ranks: (number | undefined)[], retain: boolean) {
  const queries = plan.payload.queries.map(q => ({ ...q, results: [] }));
  const frame = {
    ...plan,
    truncated: true,
    payload: { ...plan.payload, title: null, queries },
    cursor: retain ? cursorReserve : undefined,
  };
  const first = plan.payload.queries.map(q => {
    if (!q.results.length) return;
    const { sectionPath: _path, ...chunk } = q.results[0];
    return { ...chunk, text: String.fromCodePoint(chunk.text.codePointAt(0)!) };
  });
  const price = (chunk: (typeof first)[number]) => (chunk ? bothCopies(JSON.stringify(chunk)) : 0);
  const prices = first.map(price);
  const probe = readCapacities(frame, ranks);
  const active = first.filter(Boolean).length;
  const opened = first.filter(
    (c, i) => c && probe[i](c.sourceId, Buffer.byteLength(c.text), prices[i])
  ).length;
  if (opened === active) return { owners: readCapacities(frame, ranks), retain, count: opened };

  // Price the real outcomes together only if fixed shares strand evidence.
  // Optional repeated notices and per-component scores yield to opening a
  // chunk. Keep its stable ID, merged score and score kind.
  frame.payload.note = undefined;
  frame.retrieval = { ...frame.retrieval, error: undefined };
  const compact = first.map((c, i) =>
    c?.sourceScores ? price({ ...c, sourceScores: undefined }) : prices[i]
  );
  function reserve(cursor: boolean) {
    const base = { ...frame, cursor: cursor ? cursorReserve : undefined };
    const full = openingCapacities(base, ranks, prices);
    if (full.count < active && compact.some((n, i) => n !== prices[i])) {
      const smaller = openingCapacities(base, ranks, compact);
      if (smaller.count > full.count) return { ...smaller, retain: cursor, compact: true };
    }
    return { ...full, retain: cursor, compact: false };
  }
  let best = reserve(retain);
  if (retain && best.count < active) {
    const without = reserve(false);
    if (!best.count || without.count === active) best = without;
  }
  if (best.count <= opened) return { owners: readCapacities(frame, ranks), retain, count: opened };
  if (best.compact) {
    for (const q of plan.payload.queries) if (q.results.length) delete q.results[0].sourceScores;
    plan.truncated = true;
  }
  return best;
}

interface ReadOffer extends Offer {
  sectionPath?: string[];
}

function priceRead(plan: ReadPlan, owners: Take[], groups: ReadOffer[][]) {
  const lengths = new Map<Offer, number>();
  let omittedPath = false;
  for (const [i, group] of groups.entries()) {
    const take = owners[i];
    const delivered = partition(
      [group],
      new Map(group.map((offer, j) => [offer, j])),
      (offer, bytes, wire, { first }) =>
        take(offer.sourceId, bytes, wire + (first ? offer.framing ?? 0 : 0)),
      (offer, value) => offer.set(value),
      { paged: true }
    );
    for (const [offer, length] of delivered) lengths.set(offer, length);
    // Paging commits a prefix in cursor order. Spend only this owner's
    // remaining grant on headings, after all of its text has been priced.
    for (const [j, chunk] of plan.payload.queries[i].results.entries()) {
      const path = group[j].sectionPath;
      if (!path) continue;
      const wire = bothCopies(',"sectionPath":' + JSON.stringify(path));
      if (take(chunk.sourceId, textBytes(path), wire)) chunk.sectionPath = path;
      else omittedPath = true;
    }
  }
  return { lengths, omittedPath };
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
  const plan = remaining(state, position);
  const ranks = state.ownerRanks;
  const complete = !state.continuation && terminal(plan, ranks);
  if (complete) return publish(complete);
  if (state.continuation) {
    const { continuation, ...snapshot } = state;
    state = { ...snapshot, payload: { ...snapshot.payload, queries: continuation } };
  }
  // A replay must be able to admit the original query list again.
  const canRetain = flows().retain && plan.payload.queries.length <= effectiveLimits().queries;
  const ranked = ranks && rankedPage(plan, ranks, canRetain);
  const { title } = plan.payload;
  const wasTruncated = plan.truncated;
  plan.truncated = true;
  plan.payload.title = null;
  const retain = ranked?.retain ?? canRetain;
  const groups = plan.payload.queries.map(q => {
    const chunks = q.results;
    q.results = [];
    return chunks.map(
      ({ sectionPath, ...c }, index): ReadOffer => ({
        sectionPath,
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
  const priced = retain ? { ...plan, cursor: cursorReserve } : plan;
  const { lengths, omittedPath } = ranked
    ? priceRead(priced, ranked.owners, groups)
    : { lengths: allocate(priced, groups), omittedPath: false };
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
  // Only restore page metadata. Rebuilding from the snapshot would also
  // restore headings that did not fit their owner's grant.
  if (ranks && !more) {
    const full = {
      ...plan,
      payload: { ...plan.payload, title },
      truncated: wasTruncated || omittedPath,
    };
    if (fits(full)) return publish(full);
  }
  if (ranks && more && !lengths.size) return failure(null, { code: 'limit_exceeded' });
  if (retain && more && lengths.size) {
    const next = remaining(state, positions);
    if (terminal(next, ranks) || canContinue(next, ranks))
      plan.cursor = issue(state, positions, session, previous);
  }
  // Mark undelivered hits together. Prefer these per-query explanations
  // over the optional page note, without displacing any delivered text.
  if (ranks && more && !plan.cursor) {
    const queries = plan.payload.queries.map((q, i) =>
      groups[i].length && !q.results.length && !q.note ? { ...q, note: 'truncated' as const } : q
    );
    const marked = { ...plan, payload: { ...plan.payload, queries } };
    if (fits(marked)) return publish(marked);
    marked.payload.note = undefined;
    if (fits(marked)) return publish(marked);
  }
  // Keep the per-query warnings and aggregate coverage. Explanatory
  // text and the repeated error are optional when the envelope is tight.
  if (ranks && !fits(plan)) {
    plan.payload.note = undefined;
    if (!fits(plan)) plan.retrieval = { ...plan.retrieval, error: undefined };
  }
  return publish(plan);
}

function canContinue(plan: ReadPlan, ranks?: (number | undefined)[]) {
  if (ranks) return rankedPage(plan, ranks, true).count > 0;
  const queries = plan.payload.queries.map(q => ({ ...q, results: [] as typeof q.results }));
  const payload = { ...plan.payload, title: null, queries };
  const frame = { ...plan, payload, truncated: true, cursor: cursorReserve };
  return plan.payload.queries.some((q, i) => {
    if (!q.results.length) return false;
    const { sectionPath: _path, ...chunk } = q.results[0];
    const text = String.fromCodePoint(chunk.text.codePointAt(0)!);
    queries[i].results.push({ ...chunk, text });
    const ok = fits(frame);
    queries[i].results.pop();
    return ok;
  });
}
