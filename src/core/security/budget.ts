import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { configurationGeneration, getEnvironment } from '../../config/environment';
import { TimeoutError } from '../../mcp/errors';
import { ControlError } from '../errors';
import { ceilings, operatorLimits, reduceLimits, type Limits } from './limits';

type Unit = 'queries' | 'pages' | 'chunks' | 'embeddingInputs' | 'textBytes' | 'images';
export interface QueryRate {
  readonly points: number;
  readonly intervalMs: number;
  current(): Promise<{ remainingPoints: number; msBeforeNext: number } | null>;
  reserve(child?: Budget): Promise<void>;
}
interface QueryAllowance extends Readonly<Record<Unit, number>> {
  readonly lexicalTimeReserved: boolean;
  readonly rank: number;
  readonly count: number;
}
export function requireLimit(ok: boolean): asserts ok {
  if (!ok) throw new ControlError('limit_exceeded');
}
const settings = new WeakMap<ReturnType<typeof getEnvironment>, Limits>();
function configuredLimits() {
  const env = getEnvironment();
  let base = settings.get(env);
  if (!base) {
    base = operatorLimits(env);
    settings.set(env, base);
  }
  return base;
}
export function effectiveLimits() {
  return scopes.getStore()?.budget.limits ?? configuredLimits();
}
export class Budget {
  readonly generation = configurationGeneration();
  readonly limits: Limits;
  readonly used = {
    queries: 0,
    pages: 0,
    chunks: 0,
    embeddingInputs: 0,
    textBytes: 0,
    images: 0,
    wireBytes: 0,
    decodedBytes: 0,
    browserRequests: 0,
    imageBytes: 0,
    resultBytes: 0,
    resultTextBytes: 0,
    resultTokens: 0,
    evidenceTokens: 0,
    envelopeBytes: 0,
  };
  private reservedText = 0;
  reserveOutput(bytes: number) {
    // A long lexical match can still supply an affordable prefix.
    this.reservedText = Math.min(bytes, this.remaining('textBytes') + this.reservedText);
  }
  private active = 0;
  private activePages = 0;
  constructor(
    reductions?: Partial<Limits>,
    private parent?: Budget,
    readonly allowance?: QueryAllowance
  ) {
    if (parent) {
      this.limits = reduceLimits(parent.limits, reductions ?? {});
      return;
    }
    const base = configuredLimits();
    this.limits = reductions ? reduceLimits(base, reductions) : base;
  }
  remaining(unit: Unit): number {
    // A partition may be empty even though configured limits are positive.
    const reserved = unit === 'textBytes' ? this.reservedText : 0;
    if (this.allowance) return this.allowance[unit] - this.used[unit] - reserved;
    const capacity = this.limits[unit] - reserved;
    return Math.min(capacity - this.used[unit], this.parent?.remaining(unit) ?? Infinity);
  }
  charge(unit: Unit, count = 1) {
    checkDeadline();
    requireLimit(Number.isSafeInteger(count) && count >= 0 && count <= this.remaining(unit));
    this.parent?.charge(unit, count);
    this.used[unit] += count;
  }
  queries(input?: string | string[]) {
    const count = this.validateQueries(input);
    this.charge('queries', count);
  }
  submitEmbedding(inputs: number, prefix: string[]) {
    checkDeadline();
    requireLimit(inputs <= this.remaining('embeddingInputs'));
    const queries = this.validateQueries(prefix);
    this.parent?.submitEmbedding(inputs, prefix);
    this.used.queries += queries;
    this.used.embeddingInputs += inputs;
  }
  validateQueries(input?: string | string[]) {
    const count = this.validateQueryShape(input);
    requireLimit(count <= this.remaining('queries'));
    return count;
  }
  validateQueryShape(input?: string | string[]) {
    const list = Array.isArray(input) ? input : input === undefined ? [] : [input];
    requireLimit(
      list.length <= ceilings.queries &&
        list.every(q => Buffer.byteLength(q) <= this.limits.queryBytes)
    );
    return list.length;
  }
  // These limits are per response, page or image. Keep the aggregate counters
  // visible in enclosing calls without turning them into per-call caps.
  meter(
    unit:
      | 'resultBytes'
      | 'resultTextBytes'
      | 'resultTokens'
      | 'evidenceTokens'
      | 'envelopeBytes'
      | 'wireBytes'
      | 'decodedBytes'
      | 'browserRequests'
      | 'imageBytes',
    count: number
  ) {
    this.parent?.meter(unit, count);
    this.used[unit] += count;
  }
  image(pixels: number, bytes: number) {
    requireLimit(pixels <= this.limits.pixels && bytes <= this.limits.imageBytes);
    this.charge('images');
    this.meter('imageBytes', bytes);
  }
  async slot<T>(work: () => Promise<T>, pages = false, fromAllowance = false): Promise<T> {
    const key = pages ? 'activePages' : 'active';
    checkDeadline();
    requireLimit(this[key] < this.limits.concurrency);
    this[key]++;
    // Cancellation ends active transport. Its asynchronous release is tracked
    // separately and must not occupy the next scheduled wave's slot.
    const signal = !pages ? currentSignal() : undefined;
    let active = true;
    const release = () => {
      if (active) this[key]--;
      active = false;
    };
    signal?.addEventListener('abort', release, { once: true });
    // A page can lend its occupied slot to one child at a time. Independent
    // allowances and additional children must acquire a slot up the chain.
    // Walk through reductions, enforcing each cap. Only the budget that
    // opened the page has an occupied slot to lend.
    const eligible = fromAllowance || !!this.allowance;
    const page = pages && eligible ? scopes.getStore()?.page : undefined;
    const borrow = page && page.owner === this.parent && !page.lent;
    try {
      if (borrow) page.lent = true;
      return await (this.parent && !borrow ? this.parent.slot(work, pages, eligible) : work());
    } finally {
      if (borrow) page.lent = false;
      signal?.removeEventListener('abort', release);
      release();
    }
  }
}
interface Scope {
  budget: Budget;
  signal: AbortSignal;
  end: number;
  parent?: Scope;
  startup?: Set<Promise<unknown>>;
  pending?: Set<Promise<unknown>>;
  cleanupFailed?: boolean;
  documentEmbedding?: boolean;
  releases?: Set<Promise<void>>;
  page?: { requests: number; owner: Budget; lent: boolean };
}
const scopes = new AsyncLocalStorage<Scope>();
export function scope(): Scope {
  const current = scopes.getStore();
  if (!current) throw new Error('missing_budget');
  return current;
}
export function currentSignal() {
  return scopes.getStore()?.signal;
}

export class CleanupError extends Error {
  constructor() {
    super('cleanup_failed');
  }
}

// One grace period for the entire drain, including nested cancellation.
export async function boundedCleanup(release: () => Promise<unknown>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CleanupError()), 700);
      }),
      release(),
    ]);
  } catch {
    throw new CleanupError();
  } finally {
    clearTimeout(timer);
  }
}

// Register transport callbacks that outlive the operation that scheduled them.
export function track<T>(operation: Promise<T>) {
  const current = scope();
  const pending = (current.pending ??= new Set());
  pending.add(operation);
  const remove = () => pending.delete(operation);
  operation.then(remove, error => {
    if (error instanceof CleanupError) current.cleanupFailed = true;
    remove();
  });
  return operation;
}
// A native open cannot be revoked. A timeout is a failure, but cannot
// release the caller until the handle has actually been closed. Propagate
// ownership through nested scopes whose cleanup timers can expire together.
export function trackStartup<T>(operation: Promise<T>) {
  for (let owner = scopes.getStore(); owner; owner = owner.parent) {
    const startup = (owner.startup ??= new Set());
    startup.add(operation);
    const remove = () => startup.delete(operation);
    operation.then(remove, remove);
  }
  return operation;
}
// Register the actual release operation in its owning scope, even when
// cancellation is delivered from another async context.
export function onCancel(release: () => Promise<unknown>) {
  const signal = currentSignal();
  if (!signal) return () => {};
  const cancel = AsyncLocalStorage.bind(() => {
    track(
      (async () => {
        try {
          await release();
        } catch {
          throw new CleanupError();
        }
      })()
    );
  });
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  return () => signal.removeEventListener('abort', cancel);
}
export function checkGeneration(generation: number) {
  if (generation !== configurationGeneration()) throw new ControlError('disclosure_denied');
}
export function checkDeadline() {
  const current = scopes.getStore();
  if (!current) return;
  current.signal.throwIfAborted();
  checkGeneration(current.budget.generation);
  if (performance.now() >= current.end) throw new TimeoutError('timeout', 0);
}
export function delay(ms: number) {
  checkDeadline();
  return sleep(ms, undefined, { signal: scopes.getStore()?.signal });
}
const completed = new TimeoutError('timeout', 0);
function timed<T>(
  budget: Budget,
  ms: number,
  work: () => Promise<T>,
  parent?: AbortSignal,
  page?: Scope['page'],
  extra?: AbortSignal
): Promise<T> {
  const task = runTimed(budget, ms, work, parent, page, extra);
  return scopes.getStore() ? track(task) : task;
}

async function runTimed<T>(
  budget: Budget,
  ms: number,
  work: () => Promise<T>,
  parent?: AbortSignal,
  page?: Scope['page'],
  extra?: AbortSignal
) {
  const controller = new AbortController();
  const end = Math.min(performance.now() + ms, scopes.getStore()?.end ?? Infinity);
  let expire!: (reason: TimeoutError) => void;
  const expired = new Promise<never>((_, reject) => {
    expire = reject;
  });
  const cancel = () => {
    const timeout = new TimeoutError('timeout', ms);
    expire(timeout);
    controller.abort(timeout);
  };
  const timer = setTimeout(cancel, ms);
  parent?.addEventListener('abort', cancel, { once: true });
  extra?.addEventListener('abort', cancel, { once: true });
  if (parent?.aborted || extra?.aborted) controller.abort(new TimeoutError('timeout', ms));
  const { signal } = controller;
  const current: Scope = { budget, end, signal, page, parent: scopes.getStore() };
  try {
    return await scopes.run(current, async () => {
      checkDeadline();
      const operation = work();
      const result = await Promise.race([operation, expired]);
      checkDeadline();
      return result;
    });
  } finally {
    clearTimeout(timer);
    extra?.removeEventListener('abort', cancel);
    parent?.removeEventListener('abort', cancel);
    controller.abort(completed);
    if ((budget.allowance || current.documentEmbedding) && current.parent) {
      // Query clocks only cover work. Collect outstanding releases at the
      // outermost call, outside page slots, ranking and result publication.
      if (current.pending?.size || current.cleanupFailed) {
        let root = current.parent;
        while (root.parent) root = root.parent;
        const releases = (root.releases ??= new Set());
        const release = drain(current).catch(() => {});
        releases.add(release);
        void release.then(() => releases.delete(release));
      }
    } else {
      try {
        if (current.pending?.size || current.cleanupFailed) await drain(current);
        if (current.releases?.size) await waitForReleases(current.releases, end);
      } finally {
        if (current.startup?.size) await Promise.allSettled(current.startup);
      }
    }
  }
}

async function waitForReleases(releases: Set<Promise<void>>, end: number) {
  const ms = Math.min(700, Math.floor(end - performance.now()));
  if (ms <= 0) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.all(releases),
      new Promise(resolve => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function drain(current: Scope) {
  // Detached application callbacks may never settle. Wait for their resources
  // and nested scopes, including releases registered during cancellation.
  if (current.pending?.size) {
    await boundedCleanup(async () => {
      while (current.pending?.size) await Promise.allSettled([...current.pending]);
    });
  }
  if (current.cleanupFailed) throw new CleanupError();
}

export async function withCall<T>(
  work: () => Promise<T>,
  signal?: AbortSignal,
  reductions?: Partial<Limits>
) {
  const current = scopes.getStore();
  if (current) {
    checkDeadline();
    if (!reductions && !signal) return work();
    const budget = reductions ? new Budget(reductions, current.budget) : current.budget;

    return timed(
      budget,
      current.page ? budget.limits.pageMs : budget.limits.callMs,
      work,
      current.signal,
      current.page,
      signal
    );
  }
  const budget = new Budget(reductions);
  return timed(budget, budget.limits.callMs, work, signal);
}
export type PageToken = symbol;
const units = new WeakMap<
  NonNullable<Scope['page']>,
  {
    token: PageToken;
    url?: string;
    http?: boolean;
    render?: boolean;
    navigated?: boolean;
  }
>();

function startPage<T>(
  budget: Budget,
  work: (token: PageToken) => Promise<T>,
  signal?: AbortSignal,
  ms = budget.limits.pageMs
) {
  const page = { requests: 0, owner: budget, lent: false };
  const token = Symbol();
  units.set(page, { token });
  return timed(budget, ms, () => work(token), signal, page);
}

// A literal snapshot lookup is entirely synchronous. No resource or callback
// escapes this scope. Check the same signal and absolute deadlines inline,
// then arm the remaining time on a miss before yielding to asynchronous work.
const idleSignal = new AbortController().signal;
export async function withPage<T>(
  work: (token: PageToken) => Promise<T>,
  options?: { cached?: () => T | undefined; signal?: AbortSignal; started: number }
) {
  const parent = scopes.getStore();
  const cached = options?.cached;
  if (cached && !(parent && options.signal)) {
    const budget = parent?.budget ?? new Budget();
    const signal = parent?.signal ?? options.signal ?? idleSignal;
    const end = Math.min(
      parent?.end ?? options.started + budget.limits.callMs,
      performance.now() + budget.limits.pageMs
    );
    const current: Scope = { budget, signal, end };
    if (signal.aborted) throw new TimeoutError('timeout', 0);
    budget.charge('pages');
    const result = await budget.slot(async () => {
      const hit = scopes.run(current, () => {
        checkDeadline();
        const response = cached();
        checkDeadline();
        return response;
      });
      return hit ?? startPage(budget, work, signal, end - performance.now());
    }, true);
    if (signal.aborted || performance.now() >= end) throw new TimeoutError('timeout', 0);
    checkGeneration(budget.generation);
    return result;
  }
  return withCall(async () => {
    const { budget, signal } = scope();
    budget.charge('pages');
    return budget.slot(() => startPage(budget, work, signal), true);
  }, options?.signal);
}
// A page permits one acquisition and one browser fallback at the same URL.
// Consume the stage synchronously so concurrent attempts cannot replay it.
export function withAcquisition<T>(
  stage: 'http' | 'render',
  url: string,
  token: PageToken | undefined,
  work: () => Promise<T>
): Promise<T> {
  if (token === undefined) return withPage(issued => withAcquisition(stage, url, issued, work));
  const { page } = scope();
  const unit = page && units.get(page);
  requireLimit(!!unit && unit.token === token && !unit[stage] && (!unit.url || unit.url === url));
  unit.url = url;
  unit[stage] = true;
  return work();
}
// SPA rendering may already own the render stage for setContent. Allow
// exactly one navigation within it, shared across every context on the page.
export function claimNavigation(url: string) {
  checkDeadline();
  const { page } = scope();
  const unit = page && units.get(page);
  requireLimit(!!unit && !unit.navigated && (!unit.url || unit.url === url));
  unit.url = url;
  unit.render = true;
  unit.navigated = true;
}
export function lexicalReserveMs() {
  const { page, budget } = scope();
  if (!page || scope().documentEmbedding || budget.allowance?.lexicalTimeReserved) return 0;
  return Math.min(500, Math.ceil(budget.limits.pageMs / 4));
}

// Funding and scheduling are separate. A later rate window can add time,
// but the set of owners and their shares are independent of the clock.
interface Slot {
  readonly index: number;
  readonly rank: number;
  readonly child: Budget;
}

export class Settlement {
  private readonly parent = scope();
  readonly requested: { query: string; index: number }[];
  readonly queries: string[] = [];
  private readonly ranks: number[] = [];
  private issued?: Slot[];
  private output: number[] = [];
  private documentTimedOut = false;

  reserveLexical(bytes: number[]) {
    this.output = bytes;
  }

  static forPage(input?: string | string[]) {
    const list = Array.isArray(input) ? input : input === undefined ? [] : [input];
    requireLimit(list.length <= ceilings.queries);
    return new Settlement(list.filter(q => q.trim()));
  }

  // Common document work belongs to the page. Keep its actual POST debits
  // there, but expire it before the time reserved for lexical publication.
  async embedDocuments(
    work: (onBatch: (batch: number[][]) => void) => Promise<number[][]>,
    store?: (vectors: number[][]) => Promise<void>
  ) {
    const { end, budget, signal, page } = this.parent;
    const ms = Math.floor(end - performance.now()) - lexicalReserveMs();
    if (ms <= 0) throw new TimeoutError('timeout', 0);
    // The remaining pool will be divided by rank. To keep byte n for rank r,
    // preserve n - 1 complete rounds and the first r + 1 bytes of the next.
    // Summing demands would underfund a match when its sibling needs less.
    const required = this.output.reduce(
      (pool, bytes, i) => Math.max(pool, (bytes - 1) * this.queries.length + this.ranks[i] + 1),
      0
    );
    budget.reserveOutput(required);
    // The timer can reject before the pending POST unwinds. Keep references
    // to paid vectors here so storage can still use their original debits.
    const completed: number[][] = [];
    let storing = false;
    try {
      return await timed(
        budget,
        ms,
        async () => {
          scope().documentEmbedding = true;
          const vectors = await work(batch => completed.push(...batch));
          checkDeadline();
          storing = true;
          await store?.(vectors);
          return vectors;
        },
        signal,
        page
      );
    } catch (error) {
      // Never replay a write that started before the document clock expired.
      const expired = error instanceof TimeoutError;
      if (
        storing ||
        !completed.length ||
        (!expired && !(error instanceof ControlError && error.reason === 'limit_exceeded'))
      )
        throw error;
      checkDeadline();
      this.documentTimedOut = expired;
      await store?.(completed);
      return completed;
    } finally {
      budget.reserveOutput(0);
    }
  }

  chargeLexical() {
    for (const { index, child } of this.slots) {
      child.reserveOutput(0);
      // A web provider has already submitted this occurrence. Only a
      // further POST can debit it again during enrichment.
      if (this.parent.budget.allowance && this.parent.budget.used.queries) continue;
      // A mixed POST already debited its query, even if validation failed.
      if (!child.used.queries) child.queries(this.queries[index]);
    }
  }

  constructor(
    input: string[],
    private readonly rate?: QueryRate
  ) {
    const { budget } = this.parent;
    requireLimit(input.length <= ceilings.queries);
    const order = input
      .map((query, index) => ({ query, index }))
      .filter(({ query }) => Buffer.byteLength(query) <= budget.limits.queryBytes)
      .sort((a, b) => (a.query < b.query ? -1 : a.query > b.query ? 1 : a.index - b.index))
      .slice(0, budget.remaining('queries'));
    this.requested = input.map((query, position) => {
      const rank = order.findIndex(row => row.index === position);
      if (rank < 0)
        return {
          query: Buffer.byteLength(query) <= budget.limits.queryBytes ? query : '',
          index: -1,
        };
      this.ranks.push(rank);
      return { query, index: this.queries.push(query) - 1 };
    });
  }

  // Page extraction and shared document embedding precede query work.
  // Snapshot once at this boundary, including for lexical-only reads.
  get slots(): readonly Slot[] {
    if (this.issued) return this.issued;
    const { budget, page } = this.parent;
    const count = this.queries.length;
    if (!count) return [];
    const split = (unit: Unit) => {
      const total = budget.remaining(unit);
      const base = Math.floor(total / count);
      const remainder = total % count;
      return (rank: number) => {
        // For small provider budgets prefer a 100-token response in rank
        // order. The last partial share is still usable by a short result.
        if (this.rate && unit === 'textBytes' && base < 400)
          return Math.max(0, Math.min(400, total - rank * 400));
        return base + Number(rank < remainder);
      };
    };
    const queries = split('queries'),
      embeddingInputs = split('embeddingInputs'),
      pages = split('pages'),
      chunks = split('chunks'),
      textBytes = split('textBytes'),
      images = split('images');
    this.issued = this.ranks.map((rank, index) => {
      const allowance = Object.freeze({
        rank,
        count,
        queries: queries(rank),
        embeddingInputs: embeddingInputs(rank),
        pages: pages(rank),
        chunks: chunks(rank),
        textBytes: textBytes(rank),
        images: images(rank),
        lexicalTimeReserved: !!page,
      });
      const child = new Budget({ concurrency: 1 }, budget, allowance);
      child.reserveOutput(this.output[index] ?? 0);
      return { index, rank, child };
    });
    return this.issued;
  }

  get owners() {
    // Unfunded positions have no owner. Keep them empty so traversal visits
    // only issued budgets and indexing stays aligned with attempts.
    const owners = new Array<Budget>(this.requested.length);
    this.requested.forEach(({ index }, position) => {
      if (index >= 0) owners[position] = this.slots[index].child;
    });
    return owners;
  }

  private async schedule(concurrency: number) {
    const slots = [...this.slots];
    const { page, end } = this.parent;
    const rate = this.rate;
    const current = rate && (await rate.current());
    const remaining = Math.floor(end - performance.now());
    // Concurrent batches can all expire together. Leave room for their
    // releases without taking time away from short rate windows.
    const publish = Math.min(500, Math.ceil(remaining / 10));
    // After document expiry the original reserve is all that remains.
    // Apply the same lexical fraction to the time left for this page.
    const reserve = page
      ? this.documentTimedOut
        ? Math.min(lexicalReserveMs(), Math.ceil(remaining / 4))
        : lexicalReserveMs()
      : concurrency === 1
        ? publish
        : Math.max(publish, Math.min(700, remaining - 2000));
    const available = Math.max(0, remaining - reserve);
    const residual =
      current && current.msBeforeNext > 0 && current.remainingPoints < slots.length
        ? current
        : null;
    const points = rate?.points ?? slots.length;
    const initial = residual?.remainingPoints ?? points;
    const delayMs = initial ? 0 : residual!.msBeforeNext;
    const waves: { slots: Slot[]; ms: number }[] = [];
    // Each wave starts after its predecessors and the rate gate. Below
    // saturation, fill the earlier windows first. Above it, equal slices
    // already cover every wait. Both functions agree at the crossover.
    const windows: Slot[][] = [];
    if (initial) windows.push(slots.splice(0, initial));
    while (slots.length) windows.push(slots.splice(0, points));
    const batches = windows.map(window => Math.ceil(window.length / concurrency));
    const total = batches.reduce((a, b) => a + b, 0);
    const fair = Math.floor((available - delayMs) / total);
    let offset = delayMs;
    windows.forEach((window, i) => {
      const width = i === 0 && residual && initial ? residual.msBeforeNext : rate?.intervalMs ?? 0;
      const duration =
        windows.length === 1 || fair >= (rate?.intervalMs ?? 0)
          ? fair
          : Math.floor(Math.min(width, available - offset) / batches[i]);
      while (window.length) waves.push({ slots: window.splice(0, concurrency), ms: duration });
      offset += width;
    });
    // Equal slices are interchangeable. Keep the provider's submission
    // order in that case, including the relative order of duplicate inputs.
    if (waves.some(wave => wave.ms !== waves[0].ms)) {
      const ranked = [...this.slots].sort((a, b) => a.rank - b.rank);
      for (const wave of waves) wave.slots = ranked.splice(0, wave.slots.length);
    }
    return waves;
  }

  async run<T>(
    work: (query: string, index: number) => Promise<T>,
    concurrency = this.parent.budget.limits.concurrency
  ) {
    const { signal, budget, page } = this.parent;
    requireLimit(
      Number.isSafeInteger(concurrency) &&
        concurrency > 0 &&
        concurrency <= budget.limits.concurrency
    );
    const settled: PromiseSettledResult<T>[] = [];
    if (!this.queries.length) return settled;
    for (const wave of await this.schedule(concurrency)) {
      const results = await Promise.allSettled(
        wave.slots.map(async ({ index, child }) => {
          if (wave.ms <= 0) throw new TimeoutError('timeout', 0);
          checkDeadline();
          if (this.rate) await this.rate.reserve(child);
          return timed(child, wave.ms, () => work(this.queries[index], index), signal, page);
        })
      );
      results.forEach((result, i) => {
        settled[wave.slots[i].index] = result;
      });
    }
    return settled;
  }
}

export async function settleQueryBatch<T>(
  queries: string[],
  work: (query: string, index: number) => Promise<T>,
  concurrency?: number,
  rate?: QueryRate
) {
  const settlement = new Settlement(queries, rate);
  const positions = settlement.requested.flatMap(({ index }, position) =>
    index < 0 ? [] : [position]
  );
  const attempts = await settlement.run((query, i) => work(query, positions[i]), concurrency);
  const settled = settlement.requested.map(
    ({ index }): PromiseSettledResult<T> =>
      attempts[index] ?? {
        status: 'rejected',
        reason: new ControlError('limit_exceeded'),
      }
  );
  return { settled, slots: settlement.slots, budgets: settlement.owners };
}

export function withRequest<T>(work: () => Promise<T>, timeoutMs?: number) {
  const { budget, signal, page } = scope();
  return timed(
    budget,
    reduceLimits(budget.limits, { pageMs: timeoutMs }).pageMs,
    work,
    signal,
    page
  );
}
export function browserRequest() {
  const { budget, page } = scope();
  checkDeadline();
  requireLimit(!!page && page.requests < budget.limits.browserRequests);
  page.requests++;
  budget.meter('browserRequests', 1);
}
