import {
  bindProjection,
  extractions,
  inspect,
  matchesInspection,
  type Inspection,
} from '../../core/security/inbound/coverage';
import { ControlError } from '../../core/errors';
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
  share,
  tryPublish,
  type Published,
  type Take,
} from './publish';

// Every terminal or paginated view must carry the original page inspection.
function pagePublisher(inspection: Inspection): (page: Plan) => Published {
  return page => publish(bindProjection({ ...page, inspection }));
}

export function findPage(payload: FindPayload): Published {
  const inspection = inspect({ sources: [pageRecord()], payload });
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
    inspection,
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
    const full = tryPublish(bindProjection(plan));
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
  return publish(bindProjection(plan));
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
    inspection: state.inspection,
    payload: { ...payload, title, queries },
    retrieval,
    truncated,
    conditions:
      retrieval.semanticCoverage === 'complete' && allPathsMissed(queries)
        ? ['no_relevant_content']
        : [],
  };
}

type Rows = ReadPlan['payload']['queries'];
type Ranks = (number | undefined)[];

function unscored({
  score: _score,
  sourceScores: _scores,
  ...chunk
}: Rows[number]['results'][number]): Rows[number]['results'][number] {
  return chunk;
}

// Price complete rows even if the whole page is too large, or a previous
// settlement already truncated it. Scores are optional at publication.
function reserveRows(plan: ReadPlan, ranks: Ranks): Rows {
  const { payload } = plan;
  const limit = 4 * Math.min(effectiveLimits().sourceTokens, effectiveLimits().evidenceTokens);
  const bytes = payload.queries.map(q =>
    q.results.reduce((sum, c) => sum + Buffer.byteLength(c.text) + textBytes(c.sectionPath), 0)
  );
  const queries = payload.queries.map((q, i) => ({
    ...q,
    results: bytes[i] > limit ? [] : q.results.map(unscored),
  }));
  const owners = readCapacities({ ...plan, payload: { ...payload, queries } }, ranks);
  for (const [i, q] of queries.entries()) {
    if (ranks[i] !== undefined && !owners[i](payload.sourceId, bytes[i], 0)) q.results = [];
  }
  return queries;
}

// A credential denial has no duplicate in the row warnings. Reserve it in every frame.
function requiredError({ error }: ReadPlan['retrieval']) {
  return error?.code === 'credential_detected' ? error : undefined;
}

// Both terminal and paged reads keep row outcomes and omission notes.
// Drop repeated explanations in order before reconsidering row detail.
function trimExplanations(plan: ReadPlan): boolean {
  if (fits(plan)) return true;
  if (plan.retrieval.error && !requiredError(plan.retrieval)) {
    plan.retrieval = { ...plan.retrieval, error: undefined };
    if (fits(plan)) return true;
  }
  if (plan.payload.note !== undefined) {
    plan.payload = { ...plan.payload, note: undefined };
    if (fits(plan)) return true;
  }
  return false;
}

function fitComplete(plan: ReadPlan, funded?: Rows): ReadPlan | undefined {
  if (trimExplanations(plan)) return plan;
  const queries =
    funded ?? plan.payload.queries.map(q => ({ ...q, results: q.results.map(unscored) }));
  const compact = { ...plan, payload: { ...plan.payload, queries } };
  if (fits(compact)) return compact;
}

function terminal(plan: ReadPlan, ranks?: Ranks, funded?: Rows): ReadPlan | undefined {
  const { payload } = plan;
  if (ranks && funded) {
    if (payload.queries.some((q, i) => q.results.length !== funded[i].results.length)) return;
    plan = { ...plan };
    const complete = fitComplete(plan, funded);
    if (complete)
      return restoreScores(
        complete,
        ranks,
        payload.queries.map(q => q.results)
      );
  } else {
    const limit = 4 * Math.min(effectiveLimits().sourceTokens, effectiveLimits().evidenceTokens);
    let bytes = 0;
    for (const q of payload.queries) {
      for (const c of q.results) {
        bytes += Buffer.byteLength(c.text);
        if (bytes > limit) return;
      }
    }
    if (fits(plan)) return plan;
  }
  // Probe copies so a failed terminal check cannot erase a paid heading.
  const bare = { ...plan, payload: { ...plan.payload, title: null }, truncated: true };
  if (payload.title !== null && fits(bare)) return bare;
  bare.payload.queries = payload.queries.map(q => ({
    ...q,
    results: q.results.map(({ sectionPath: _path, ...chunk }) => chunk),
  }));
  if (fits(bare)) return bare;
}

function rankOrder(ranks: Ranks): { rank: number; i: number }[] {
  return ranks
    .flatMap((rank, i) => (rank === undefined ? [] : [{ rank, i }]))
    .sort((a, b) => a.rank - b.rank);
}

function omitScores(plan: ReadPlan): void {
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
function readFrame(plan: ReadPlan, ranks: Ranks): { frame: ReadPlan; charges: number[] } {
  const { payload, retrieval } = plan;
  const queries = payload.queries.map((q, i) =>
    ranks[i] === undefined ? q : { query: q.query, results: [] }
  );
  const raw = payload.warnings?.filter(w => w !== 'embedding_unavailable');
  const warnings = raw?.length ? raw : undefined;
  const warningCost = cost({ warnings: payload.warnings }) - cost({ warnings });
  const frame: ReadPlan = {
    ...plan,
    retrieval: {
      ...retrieval,
      method: 'hybrid',
      semanticCoverage: retrieval.semanticCoverage === 'partial' ? 'partial' : 'complete',
      error: requiredError(retrieval),
    },
    payload: { ...payload, queries, warnings, note: undefined },
  };
  const charges = payload.queries.map(
    (q, i) =>
      cost(q) - cost(queries[i]) + (q.warnings?.includes('embedding_unavailable') ? warningCost : 0)
  );
  return { frame, charges };
}

function readCapacities(plan: ReadPlan, ranks: Ranks): Take[] {
  const { frame, charges } = readFrame(plan, ranks);
  return ownerCapacities(frame, ranks, charges);
}

interface RankedPage {
  owners: Take[];
  canRetain: boolean;
  count: number;
}

// A pending owner must still be able to pay for a failed lexical miss.
// Count the warning on the row and on the page, and the change in coverage.
const cost = (value: unknown): number => bothCopies(JSON.stringify(value));
const warnings = ['embedding_unavailable'];
const missReserve =
  cost({
    query: '',
    results: [],
    method: 'lexical',
    outcome: 'no_match',
    note: 'no_match',
    warnings,
  }) -
  cost({ query: '', results: [] }) +
  cost({ semanticCoverage: 'failed', warnings }) -
  cost({ semanticCoverage: 'complete' });
const hybridCharge =
  cost({ method: 'hybrid', outcome: 'hybrid_match', results: [] }) - cost({ results: [] });
const semanticCharge =
  cost({ method: 'semantic', outcome: 'semantic_match', results: [] }) - cost({ results: [] });
const minimumScore = bothCopies(',"score":1');
const omissionCost = bothCopies(',"note":"truncated"');

function rankedPage(
  plan: ReadPlan,
  ranks: Ranks,
  { canRetain }: { canRetain: boolean },
  funded: Rows
): RankedPage {
  const { payload } = plan;
  const queries = payload.queries.map(q => ({ ...q, results: [] }));
  const fixed: ReadPlan = {
    ...plan,
    truncated: true,
    payload: { ...payload, title: null, queries, note: undefined },
    retrieval: { ...plan.retrieval, error: requiredError(plan.retrieval) },
  };
  const ordered = rankOrder(ranks);
  const first = payload.queries.map(q => {
    if (!q.results.length) return;
    const { sectionPath: _path, ...chunk } = q.results[0];
    return { ...chunk, text: String.fromCodePoint(chunk.text.codePointAt(0)!) };
  });
  const price = (chunk: (typeof first)[number]) => (chunk ? cost(chunk) : 0);
  const prices = first.map(price);
  const compact = first.map((c, i) =>
    c?.sourceScores ? price({ ...c, sourceScores: undefined }) : prices[i]
  );
  const bare = first.map(c => (c ? cost(unscored(c)) : 0));
  const active = first.filter(Boolean).length;
  const omissions = queries.map((q, i) => (first[i] && !q.note ? omissionCost : 0));
  const frame = { ...fixed, cursor: canRetain ? cursorReserve : undefined };
  const probe = readCapacities(frame, ranks);
  // A cursor can never shorten a complete row. Test the complete debit
  // as well as each scored opening before selecting the continuation frame.
  const payments = readCapacities(
    { ...frame, payload: { ...frame.payload, queries: funded } },
    ranks
  );
  const canPage =
    canRetain &&
    ordered.every(({ i }) => {
      const c = first[i];
      if (funded[i].results.length && !payments[i](payload.sourceId, 0, 0)) return false;
      return !c || probe[i](c.sourceId, Buffer.byteLength(c.text), prices[i]);
    });
  const base = canPage ? frame : fixed;
  const reserved = { ...base, payload: { ...base.payload, queries: funded } };
  const { frame: common, charges } = readFrame(base, ranks);
  const pool = remainingWire(common);
  const whole = ownerCapacities(common, ranks, charges);
  const pending = ordered.filter(({ i }) => !funded[i].results.length);
  const hasFunded = pending.length < ordered.length;
  const openings = pending.filter(({ i }) => first[i]);
  // The unspent terminal balances do not enlarge another owner's grant.
  // Leave room for a failed miss even when the pending row is idle.
  const paidWire = ordered.reduce(
    (sum, { i }) =>
      sum + (funded[i].results.length ? charges[i] + cost(funded[i]) - cost(queries[i]) : 0),
    0
  );
  const choices = openings.map(({ i, rank }) => {
    const c = first[i]!;
    const chunk = unscored(payload.queries[i].results[0]);
    const grant = share(pool, ordered.length, rank) - charges[i];
    const canOpen = grant >= bare[i];
    const canFinish =
      canOpen &&
      whole[i](
        c.sourceId,
        Buffer.byteLength(chunk.text),
        cost({ ...chunk, sectionPath: undefined })
      );
    // Reserve a score only if it leaves space for text. An escaped or
    // multibyte opening may use part of that provisional score budget.
    const minScored = cost({ ...c, text: 'x' });
    const scoreWire =
      !canPage && (canFinish || grant < minScored) ? 0 : Math.min(prices[i], grant) - bare[i];
    return { i, canOpen, canFinish, chunk, scoreWire: Math.max(0, scoreWire) };
  });
  const independent = choices.filter(c => c.canOpen).length;
  const hasPrefix = choices.some(c => c.canOpen && !c.canFinish);
  if (
    canPage ||
    hasFunded ||
    ((independent === active || hasPrefix) &&
      bare.reduce((sum, n) => sum + n, 0) <= remainingWire(fixed))
  ) {
    const owners = readCapacities({ ...plan, payload: { ...payload, queries } }, ranks);
    const overhead = [...charges];
    for (const { i } of ordered) {
      if (funded[i].results.length) payload.queries[i].results = funded[i].results;
    }
    // Terminal payments and mandatory outcomes define the frame. A
    // pending semantic lookup can still fail alongside an idle owner.
    // No score, including one we may restore later, enters this balance.
    const balance = pool - paidWire;
    const idle = pending.length - choices.length;
    const hasSemantic = choices.some(({ i }) => queries[i].method === 'semantic');
    const slots = hasFunded && hasSemantic && choices.length > 1 ? idle + 1 : 1;
    const ceiling =
      pending.length > slots
        ? Math.floor((balance - slots * missReserve) / (pending.length - slots))
        : Infinity;
    for (const choice of choices) {
      const { i, scoreWire, chunk } = choice;
      payload.queries[i].results[0] = chunk;
      const grant = share(pool, ordered.length, ranks[i]!);
      const opening = charges[i] + bare[i];
      // Compare the same opening across frames, independent of the
      // actual score widths. Without terminal payments, leave room for
      // the smallest scored match if this grant supports one.
      const semanticOpening = bare[i] + semanticCharge;
      const canScore = !hasFunded && grant >= bare[i] + hybridCharge + minimumScore;
      const minimum = canScore ? semanticOpening + minimumScore : opening;
      // If the hypothetical miss would eliminate a funded opening,
      // price it in the current frame. The actual wire check below
      // still protects every other opening and required omission note.
      const cap =
        ceiling < minimum && balance >= pending.length * semanticOpening ? grant : ceiling;
      const mandatory = Math.min(grant - scoreWire, cap);
      choice.canOpen = mandatory >= opening;
      overhead[i] = grant - mandatory + charges[i];
    }
    const prefix = ownerCapacities(common, ranks, overhead);
    let left =
      remainingWire(reserved) -
      (canPage ? 0 : choices.reduce((sum, { i }) => sum + omissions[i], 0));
    let count = ordered.length - pending.length;
    for (const { i, canOpen } of choices) {
      const extra = bare[i] - (canPage ? 0 : omissions[i]);
      if (!canOpen || extra > left) {
        owners[i] = () => false;
        continue;
      }
      count++;
      left -= extra;
      let held = bare[i];
      owners[i] = (id, bytes, wire) => {
        if (wire > left + held || !prefix[i](id, bytes, wire)) return false;
        left += held - wire;
        held = 0;
        return true;
      };
    }
    return { owners, canRetain: canPage, count };
  }

  // Try dropping component detail first, then ordinary scores from the
  // lowest rank up. Keep the richest representation for the same openings.
  function reserve({ shouldRetain }: { shouldRetain: boolean }) {
    const base = { ...fixed, cursor: shouldRetain ? cursorReserve : undefined };
    const notes = shouldRetain ? omissions.map(() => 0) : omissions;
    function candidate(costs: number[]) {
      const { owners, count } = openingCapacities(base, ranks, costs, notes);
      const priority = openings
        .map(({ i }) => Number(owners[i](first[i]!.sourceId, 1, costs[i])))
        .join('');
      return { base, costs, count, priority, shouldRetain, notes };
    }
    let best = candidate(prices);
    function consider(costs: number[]) {
      const next = candidate(costs);
      if (next.count > best.count || (next.count === best.count && next.priority > best.priority))
        best = next;
    }
    if (best.count < active && compact.some((n, i) => n !== prices[i])) consider(compact);
    const costs = [...compact];
    for (let j = openings.length - 1; j >= 0 && best.count < active; j--) {
      const { i } = openings[j];
      if (costs[i] === bare[i]) continue;
      costs[i] = bare[i];
      consider([...costs]);
    }
    return best;
  }
  let best = reserve({ shouldRetain: canRetain });
  if (canRetain && best.count < active) {
    const without = reserve({ shouldRetain: false });
    if (
      !best.count ||
      without.count === active ||
      (without.count === best.count && without.priority > best.priority)
    )
      best = without;
  }

  // Keep the original scores for repricing against the actual delivery.
  for (const { i } of openings) {
    if (best.costs[i] === prices[i]) continue;
    const { results } = plan.payload.queries[i];
    const chunk = { ...results[0] };
    results[0] = chunk;
    delete chunk.sourceScores;
    if (best.costs[i] !== compact[i]) delete chunk.score;
    plan.truncated = true;
  }
  return {
    ...openingCapacities(best.base, ranks, best.costs, best.notes),
    canRetain: best.shouldRetain,
  };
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
  let hasOmittedPath = false;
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
      else hasOmittedPath = true;
    }
  }
  return { lengths, hasOmittedPath };
}

export function readPage(
  state: PageState,
  session: string,
  position?: Position[],
  previous?: string
): Published {
  // Resumed state already includes the inspection from the authenticated snapshot.
  let { inspection } = state;
  if (!previous || !inspection) {
    const payload =
      state.continuation && !extractions.has(state.payload)
        ? { ...state.payload, queries: state.continuation }
        : state.payload;
    const input = { sources: [pageRecord()], payload, inspection };
    if (inspection && !matchesInspection(input)) throw new ControlError('inspection_failed');
    inspection ??= inspect(input);
    state = { ...state, inspection };
  }
  const publish = pagePublisher(inspection);
  const positions = state.payload.queries.map((_, i) => ({
    index: 0,
    offset: 0,
    ...position?.[i],
  }));
  const plan = remaining(state, position);
  const ranks = state.ownerRanks;
  const funded = ranks && reserveRows(plan, ranks);
  const candidate = state.continuation ? undefined : terminal(plan, ranks, funded);
  if (candidate) return publish(candidate);
  if (state.continuation) {
    const { continuation, ...snapshot } = state;
    state = { ...snapshot, payload: { ...snapshot.payload, queries: continuation } };
  }
  // A replay must be able to admit the original query list again.
  const canRetain = flows().retain && plan.payload.queries.length <= effectiveLimits().queries;
  const original = ranks && plan.payload.queries.map(q => q.results.slice());
  const deliver = (page: ReadPlan) =>
    publish(ranks && original ? restoreScores(page, ranks, original) : page);
  const ranked = ranks && funded && rankedPage(plan, ranks, { canRetain }, funded);
  const { title } = plan.payload;
  const wasTruncated = plan.truncated;
  plan.truncated = true;
  plan.payload.title = null;
  const shouldRetain = ranked?.canRetain ?? canRetain;
  const groups = plan.payload.queries.map((q, i) => {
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
          // Pricing may have removed scores provisionally. Try the full
          // row detail before trimming the final delivery frame.
          const { sectionPath: _path, ...detail } = original?.[i][index] ?? chunks[index];
          q.results.push({ ...detail, text });
        },
      })
    );
  });
  const priced = shouldRetain ? { ...plan, cursor: cursorReserve } : plan;
  const { lengths, hasOmittedPath } =
    ranked && ranks
      ? priceRead(priced, ranked.owners, groups, ranks)
      : { lengths: allocate(priced, groups), hasOmittedPath: false };
  let hasMore = false;
  for (const [i, group] of groups.entries()) {
    const pos = positions[i];
    const chunks = state.payload.queries[i].results;
    let j = 0;
    while (pos.index < chunks.length) {
      const text = chunks[pos.index]?.text;
      if (text && pos.offset < text.length) {
        pos.offset += lengths.get(group[j++]) ?? 0;
        if (pos.offset < text.length) {
          hasMore = true;
          break;
        }
      }
      pos.index++;
      pos.offset = 0;
    }
  }
  // Only restore page metadata. Rebuilding from the snapshot would also
  // restore headings that did not fit their owner's grant.
  if (ranks && !hasMore) {
    const full = {
      ...plan,
      payload: { ...plan.payload, title },
      truncated: wasTruncated || hasOmittedPath,
    };
    // A replay can finish without the truncation frame even when its
    // scores and page-level explanations do not all fit.
    const complete = fitComplete(full);
    if (complete) return deliver(complete);
  }
  if (ranks && hasMore && !lengths.size) return failure(null, { code: 'limit_exceeded' });
  if (shouldRetain && hasMore && lengths.size) {
    const next = remaining(state, positions);
    if (canContinue(next, ranks)) plan.cursor = issue(state, positions, session, previous);
  }
  // The omission belongs to the row. Keep it through every fallback,
  // including repricing scores against the final cursorless frame.
  if (ranks && hasMore && !plan.cursor) {
    for (const [i, q] of plan.payload.queries.entries()) {
      if (groups[i].length && !q.results.length && !q.note) q.note = 'truncated';
    }
  }
  if (ranks && !trimExplanations(plan)) omitScores(plan);
  return deliver(plan);
}

function canContinue(plan: ReadPlan, ranks?: Ranks): boolean {
  const funded = ranks && reserveRows(plan, ranks);
  if (terminal(plan, ranks, funded)) return true;
  if (ranks && funded) return rankedPage(plan, ranks, { canRetain: true }, funded).count > 0;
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
