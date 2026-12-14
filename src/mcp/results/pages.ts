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
  remainingWire,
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

type Reservation = { funded: ReadPlan['payload']['queries'] };

// A terminal response never pays for a continuation, including when its
// metadata must be omitted. Keep this same decision for the replay check.
function terminal(
  plan: ReadPlan,
  ranks?: PageState['ownerRanks']
): ReadPlan | Reservation | undefined {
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
    let short = false;
    for (const [i, q] of queries.entries()) {
      if (ranks[i] === undefined) continue;
      const raw = q.results.reduce(
        (sum, c) => sum + Buffer.byteLength(c.text) + textBytes(c.sectionPath),
        0
      );
      // An idle row has no evidence to shorten. Its mandatory warning
      // still has to fit the actual reply, without the repeated error.
      if (!owners[i](payload.sourceId, raw, 0) && q.results.length) {
        q.results = [];
        short = true;
      }
    }
    if (short) {
      if (!queries.some(q => q.results.length)) return;
      // Only carry a reservation forward when the cost of truncation
      // itself would push a paid row over its grant.
      const fixed = readCapacities(
        { ...plan, truncated: true, payload: { ...payload, title: null, queries } },
        ranks
      );
      if (queries.some((q, i) => q.results.length && !fixed[i](payload.sourceId, 0, 0)))
        return { funded: queries };
      return;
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

function rankOrder(ranks: (number | undefined)[]) {
  return ranks
    .flatMap((rank, i) => (rank === undefined ? [] : [{ rank, i }]))
    .sort((a, b) => a.rank - b.rank);
}

function omitScores(plan: ReadPlan) {
  for (const q of plan.payload.queries) {
    for (const chunk of q.results) {
      delete chunk.score;
      delete chunk.sourceScores;
    }
  }
}

// Opening prices are provisional. Once text, headings and the delivery
// frame are fixed, give each omitted score another chance in rank order.
// Each successful restoration debits both copies before the next attempt.
function restoreScores(
  plan: ReadPlan,
  ranks: (number | undefined)[],
  original: ReadPlan['payload']['queries'][number]['results'][]
): ReadPlan {
  const ordered = rankOrder(ranks);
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
  provisionalScores?: boolean;
}

// Use the same first chunk and UTF-8 scalar for admission and cursor replay.
// Never scan past an unaffordable priority hit to find a cheaper later one.
function rankedPage(
  plan: ReadPlan,
  ranks: (number | undefined)[],
  { retain }: { retain: boolean },
  funded?: Reservation['funded']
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
  // Reserve whole rows at their terminal prices. Only the remaining
  // owners need an opening and have to pay for truncation or a cursor.
  if (funded) {
    const reserved = {
      ...frame,
      payload: { ...frame.payload, note: undefined, queries: funded },
      retrieval: { ...frame.retrieval, error: undefined },
    };
    if (retain && !fits(reserved)) reserved.cursor = undefined;
    if (fits(reserved)) {
      let left = remainingWire(reserved);
      const full = readCapacities({ ...plan, payload: { ...plan.payload, queries } }, ranks);
      const owners = readCapacities({ ...frame, cursor: reserved.cursor }, ranks);
      for (const [i, q] of funded.entries()) {
        if (q.results.length) {
          plan.payload.queries[i].results = q.results;
          owners[i] = full[i];
        } else if (first[i]) {
          const { results } = plan.payload.queries[i];
          const { score: _score, sourceScores: _scores, ...chunk } = results[0];
          results[0] = chunk;
          const take = owners[i];
          // A failed whole-chunk debit must leave the entire grant
          // intact for the scalar-by-scalar prefix attempt.
          owners[i] = (id, bytes, wire) => {
            if (wire > left || !take(id, bytes, wire)) return false;
            left -= wire;
            return true;
          };
        }
      }
      return {
        owners,
        retain: !!reserved.cursor,
        count: funded.filter(q => q.results.length).length,
      };
    }
  }
  const probe = readCapacities(frame, ranks);
  const active = first.filter(Boolean).length;
  const opened = first.filter(
    (c, i) => c && probe[i](c.sourceId, Buffer.byteLength(c.text), prices[i])
  ).length;
  if (opened === active) return { owners: readCapacities(frame, ranks), retain, count: opened };

  // Price the real outcomes together only if fixed shares strand evidence.
  frame.payload.note = undefined;
  frame.retrieval = { ...frame.retrieval, error: undefined };
  const ordered = rankOrder(ranks).filter(({ i }) => first[i]);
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
  const whole = readCapacities(fixed, ranks);
  const choices = ordered.map(({ i }) => {
    const c = first[i]!;
    const bytes = Buffer.byteLength(c.text);
    const paid = scored[i](c.sourceId, bytes, prices[i]);
    const opens = paid || scored[i](c.sourceId, bytes, bare[i]);
    const { score: _score, sourceScores: _scores, ...chunk } = plan.payload.queries[i].results[0];
    const cost = bothCopies(JSON.stringify({ ...chunk, sectionPath: undefined }));
    const full = opens && whole[i](chunk.sourceId, Buffer.byteLength(chunk.text), cost);
    return { i, paid, opens, full, chunk };
  });
  const independent = choices.filter(choice => choice.opens).length;
  // Do not redistribute a paid prefix when another row cannot open.
  // Canonical arbitration remains necessary if even the bare openings
  // exceed the actual frame, or only whole priority hits are available
  // and a shared reservation can open additional owners.
  const hasPrefix = choices.some(choice => choice.opens && !choice.full);
  if (
    (independent === active || hasPrefix) &&
    bare.reduce((sum, n) => sum + n, 0) <= remainingWire(fixed)
  ) {
    for (const { i, paid, full, chunk } of choices) {
      const { results } = plan.payload.queries[i];
      if (!full) {
        if (paid) continue;
        chunk.text = first[i]!.text;
        results.length = 1;
      }
      results[0] = chunk;
    }
    return {
      owners: readCapacities(fixed, ranks),
      count: independent,
      retain: false,
      provisionalScores: true,
    };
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

function priceRead(
  plan: ReadPlan,
  owners: Take[],
  groups: ReadOffer[][],
  ranks: (number | undefined)[]
) {
  const lengths = new Map<Offer, number>();
  let omittedPath = false;
  for (const { i } of rankOrder(ranks)) {
    const group = groups[i];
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
  const candidate = state.continuation ? undefined : terminal(plan, ranks);
  if (candidate && 'payload' in candidate) return publish(candidate);
  if (state.continuation) {
    const { continuation, ...snapshot } = state;
    state = { ...snapshot, payload: { ...snapshot.payload, queries: continuation } };
  }
  // A replay must be able to admit the original query list again.
  const canRetain = flows().retain && plan.payload.queries.length <= effectiveLimits().queries;
  const original = ranks && plan.payload.queries.map(q => q.results.slice());
  const deliver = (page: ReadPlan) =>
    publish(ranks && original ? restoreScores(page, ranks, original) : page);
  const ranked = ranks && rankedPage(plan, ranks, { retain: canRetain }, candidate?.funded);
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
  const { lengths, omittedPath } =
    ranked && ranks
      ? priceRead(priced, ranked.owners, groups, ranks)
      : { lengths: allocate(priced, groups), omittedPath: false };
  // Reconsider provisional scores together in rank order once the
  // text lengths have been fixed.
  if (ranked?.provisionalScores) omitScores(plan);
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
    if (!fits(plan)) omitScores(plan);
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
