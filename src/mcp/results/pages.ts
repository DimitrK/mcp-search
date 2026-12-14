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
  capacity,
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
  for (const q of payload.queries) {
    for (const c of q.results) {
      bytes += Buffer.byteLength(c.text);
      if (bytes > limit) return;
    }
  }
  if (ranks) {
    // Every settled row pays for its evidence, headings and outcome before
    // we choose a representation. Optional scores never decide eligibility.
    const queries = payload.queries.map(q => ({
      ...q,
      results: q.results.map(({ score: _score, sourceScores: _scores, ...chunk }) => chunk),
    }));
    const owners = readCapacities({ ...plan, payload: { ...payload, queries } }, ranks);
    for (const [i, q] of queries.entries()) {
      if (ranks[i] === undefined) continue;
      const raw = q.results.reduce(
        (sum, c) => sum + Buffer.byteLength(c.text) + textBytes(c.sectionPath),
        0
      );
      if (!owners[i](payload.sourceId, raw, 0)) return;
    }
    if (fits(plan)) return plan;
    plan = {
      ...plan,
      payload: { ...payload, note: undefined },
      retrieval: { ...plan.retrieval, error: undefined },
    };
    if (fits(plan)) return plan;
    const compact = { ...plan, payload: { ...plan.payload, queries } };
    if (fits(compact))
      return restoreScores(
        compact,
        ranks,
        payload.queries.map(q => q.results)
      );
  } else if (fits(plan)) return plan;
  // Probe copies so a failed terminal check cannot erase a paid heading.
  const bare = { ...plan, payload: { ...plan.payload, title: null }, truncated: true };
  if (payload.title !== null && fits(bare)) return bare;
  bare.payload.queries = payload.queries.map(q => ({
    ...q,
    results: q.results.map(({ sectionPath: _path, ...chunk }) => chunk),
  }));
  if (fits(bare)) return bare;
}

// Opening prices are provisional. Once text, headings and the delivery
// frame are fixed, give each omitted score another chance in rank order.
// Each successful restoration debits both copies before the next attempt.
function restoreScores(
  plan: ReadPlan,
  ranks: (number | undefined)[],
  original: ReadPlan['payload']['queries'][number]['results'][]
): ReadPlan {
  const ordered = ranks
    .flatMap((rank, i) => (rank === undefined ? [] : [{ rank, i }]))
    .sort((a, b) => a.rank - b.rank);
  let take: Take | undefined;
  for (const key of ['score', 'sourceScores'] as const) {
    for (const { i } of ordered) {
      for (const [j, chunk] of plan.payload.queries[i].results.entries()) {
        const value = original[i][j][key];
        if (value === undefined || chunk[key] !== undefined) continue;
        take ??= capacity(plan);
        const wire = bothCopies(`,"${key}":` + JSON.stringify(value));
        if (take(chunk.sourceId, 0, wire)) Object.assign(chunk, { [key]: value });
      }
    }
  }
  return plan;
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

interface RankedPage {
  owners: Take[];
  retain: boolean;
  count: number;
}

// Use the same first chunk and UTF-8 scalar for admission and cursor replay.
// Never scan past an unaffordable priority hit to find a cheaper later one.
function rankedPage(
  plan: ReadPlan,
  ranks: (number | undefined)[],
  { retain }: { retain: boolean }
): RankedPage {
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
  frame.payload.note = undefined;
  frame.retrieval = { ...frame.retrieval, error: undefined };
  const ordered = ranks
    .flatMap((rank, i) => (rank === undefined || !first[i] ? [] : [{ rank, i }]))
    .sort((a, b) => a.rank - b.rank);
  const compact = first.map((c, i) =>
    c?.sourceScores ? price({ ...c, sourceScores: undefined }) : prices[i]
  );
  const bare = first.map((c, i) =>
    c?.score !== undefined ? price({ ...c, sourceScores: undefined, score: undefined }) : compact[i]
  );

  // Keep the original shares whenever they can fund the mandatory first
  // hits. A compact full hit takes precedence over a scored prefix. If
  // even a scored opening is too wide, protect its first scalar.
  const fixed = { ...frame, cursor: undefined };
  const scored = readCapacities(fixed, ranks);
  const paid = first.map(
    (c, i) => c && scored[i](c.sourceId, Buffer.byteLength(c.text), prices[i])
  );
  const independent = first.every((c, i) => {
    if (!c || paid[i]) return true;
    // A scalar can straddle fixed shares even with its score reserved.
    // Price those indivisible openings together in canonical order.
    return (
      !scored[i](c.sourceId, 0, price({ ...c, text: '' })) &&
      scored[i](c.sourceId, Buffer.byteLength(c.text), bare[i])
    );
  });
  if (independent) {
    const whole = readCapacities(fixed, ranks);
    for (const { i } of ordered) {
      const { results } = plan.payload.queries[i];
      const { score: _score, sourceScores: _scores, ...chunk } = results[0];
      const cost = bothCopies(JSON.stringify({ ...chunk, sectionPath: undefined }));
      if (!whole[i](chunk.sourceId, Buffer.byteLength(chunk.text), cost)) {
        if (paid[i]) continue;
        chunk.text = first[i]!.text;
        results.length = 1;
      }
      results[0] = chunk;
    }
    return { owners: readCapacities(fixed, ranks), count: active, retain: false };
  }

  // Try dropping component detail first, then ordinary scores from the
  // lowest rank up. Keep the richest representation for the same openings.
  function reserve({ retain }: { retain: boolean }) {
    const base = { ...frame, cursor: retain ? cursorReserve : undefined };
    function candidate(costs: number[]) {
      const { owners, count } = openingCapacities(base, ranks, costs);
      const priority = ordered
        .map(({ i }) => Number(owners[i](first[i]!.sourceId, 1, costs[i])))
        .join('');
      return { base, costs, count, priority, retain };
    }
    let best = candidate(prices);
    function consider(costs: number[]) {
      const next = candidate(costs);
      if (next.count > best.count || (next.count === best.count && next.priority > best.priority))
        best = next;
    }
    if (best.count < active && compact.some((n, i) => n !== prices[i])) consider(compact);
    const costs = [...compact];
    for (let j = ordered.length - 1; j >= 0 && best.count < active; j--) {
      const { i } = ordered[j];
      if (costs[i] === bare[i]) continue;
      costs[i] = bare[i];
      consider([...costs]);
    }
    return best;
  }
  let best = reserve({ retain });
  if (retain && best.count < active) {
    const without = reserve({ retain: false });
    if (
      !best.count ||
      without.count === active ||
      (without.count === best.count && without.priority > best.priority)
    )
      best = without;
  }
  if (best.count < opened) return { owners: readCapacities(frame, ranks), retain, count: opened };
  // Keep the original scores for repricing against the actual delivery.
  for (const { i } of ordered) {
    if (best.costs[i] === prices[i]) continue;
    const { results } = plan.payload.queries[i];
    const chunk = { ...results[0] };
    results[0] = chunk;
    delete chunk.sourceScores;
    if (best.costs[i] !== compact[i]) delete chunk.score;
    plan.truncated = true;
  }
  return { ...openingCapacities(best.base, ranks, best.costs), retain: best.retain };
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
  const original = ranks && plan.payload.queries.map(q => q.results.slice());
  const deliver = (page: ReadPlan) =>
    publish(ranks && original ? restoreScores(page, ranks, original) : page);
  const ranked = ranks && rankedPage(plan, ranks, { retain: canRetain });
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
    if (fits(full)) return deliver(full);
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
    if (fits(marked)) return deliver(marked);
    marked.payload.note = undefined;
    if (fits(marked)) return deliver(marked);
  }
  // Keep the per-query warnings and aggregate coverage. Explanatory
  // text and the repeated error are optional when the envelope is tight.
  if (ranks && !fits(plan)) {
    plan.payload.note = undefined;
    if (!fits(plan)) plan.retrieval = { ...plan.retrieval, error: undefined };
    // A mandatory warning can outgrow an idle row's share. Reprice the
    // scores against that exact frame without shortening any paid prefix.
    if (!fits(plan)) {
      for (const q of plan.payload.queries) {
        for (const chunk of q.results) {
          delete chunk.score;
          delete chunk.sourceScores;
        }
      }
    }
  }
  return deliver(plan);
}

function canContinue(plan: ReadPlan, ranks?: (number | undefined)[]) {
  if (ranks) return rankedPage(plan, ranks, { retain: true }).count > 0;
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
