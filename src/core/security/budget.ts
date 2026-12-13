import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { configurationGeneration, getEnvironment } from '../../config/environment';
import { TimeoutError } from '../../mcp/errors';
import { ControlError } from '../errors';
import { operatorLimits, reduceLimits, type Limits } from './limits';

type Unit = 'queries' | 'pages' | 'chunks' | 'embeddingInputs' | 'textBytes' | 'images';
export interface QueryRate {
  readonly points: number;
  readonly intervalMs: number;
  current(): Promise<{ remainingPoints: number; msBeforeNext: number } | null>;
  reserve(child?: Budget): Promise<void>;
}
interface QueryAllowance extends Readonly<Record<Unit, number>> {
  readonly lexicalTimeReserved: boolean;
}
export function requireLimit(ok: boolean): asserts ok {
  if (!ok) throw new ControlError('limit_exceeded');
}
const settings = new WeakMap<ReturnType<typeof getEnvironment>, Limits>();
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
  };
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
    const env = getEnvironment();
    let base = settings.get(env);
    if (!base) {
      base = operatorLimits(env);
      settings.set(env, base);
    }
    this.limits = reductions ? reduceLimits(base, reductions) : base;
  }
  remaining(unit: Unit): number {
    // A partition may be empty even though configured limits are positive.
    const capacity = this.allowance?.[unit] ?? this.limits[unit];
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
      list.length <= this.limits.queries &&
        list.every(q => Buffer.byteLength(q) <= this.limits.queryBytes)
    );
    return list.length;
  }
  // These limits are per response, page or image. Keep the aggregate counters
  // visible in enclosing calls without turning them into per-call caps.
  meter(unit: 'wireBytes' | 'decodedBytes' | 'browserRequests' | 'imageBytes', count: number) {
    this.parent?.meter(unit, count);
    this.used[unit] += count;
  }
  image(pixels: number, bytes: number) {
    requireLimit(pixels <= this.limits.pixels && bytes <= this.limits.imageBytes);
    this.charge('images');
    this.meter('imageBytes', bytes);
  }
  async slot<T>(work: () => Promise<T>, pages = false): Promise<T> {
    const key = pages ? 'activePages' : 'active';
    checkDeadline();
    requireLimit(this[key] < this.limits.concurrency);
    this[key]++;
    try {
      return await (this.parent ? this.parent.slot(work, pages) : work());
    } finally {
      this[key]--;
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
  page?: { requests: number };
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
  extra?: AbortSignal,
  drainInParent = false
): Promise<T> {
  const task = runTimed(budget, ms, work, parent, page, extra, drainInParent);
  return scopes.getStore() ? track(task) : task;
}

async function runTimed<T>(
  budget: Budget,
  ms: number,
  work: () => Promise<T>,
  parent?: AbortSignal,
  page?: Scope['page'],
  extra?: AbortSignal,
  drainInParent = false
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
    try {
      if (current.pending?.size || current.cleanupFailed) {
        // Settle search results on expiry. The enclosing call still owns
        // the bounded release barrier and propagates cleanup failures.
        if (drainInParent) track(drain(current));
        else await drain(current);
      }
    } finally {
      // trackStartup already registers each native open with every ancestor.
      if (!drainInParent && current.startup?.size) await Promise.allSettled(current.startup);
    }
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
  const page = { requests: 0 };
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
  if (!page || budget.allowance?.lexicalTimeReserved) return 0;
  return Math.min(500, Math.ceil(budget.limits.pageMs / 4));
}

async function settlementTime(size: number, concurrency: number, rate?: QueryRate) {
  // Leave the enclosing scope time to publish successful work, including
  // when the final batch runs to expiry. Page ranking already reserves this.
  const remaining = scope().end - performance.now();
  const reserve = scope().page ? lexicalReserveMs() : Math.min(500, Math.ceil(remaining / 10));
  let available = Math.floor(remaining - reserve);
  const batches = (n: number) => Math.ceil(n / concurrency);
  const durations: number[] = [];
  let initialPoints = 0;
  let maxSlice = Infinity;
  const allocate = (n: number, ms: number) => {
    const slice = Math.min(maxSlice, Math.floor(ms / batches(n)));
    for (let i = 0; i < n; i++) durations.push(slice);
    size -= n;
    available -= ms;
  };
  if (rate && size) {
    const current = await rate.current();
    if (current && current.remainingPoints < size && current.msBeforeNext > 0) {
      const wait = current.msBeforeNext;
      // Keep the residual window separate until every synchronized
      // batch could have a full interval. Cap earlier allocations at
      // that same interval so synchronization cannot shrink a slice.
      if (current.remainingPoints && available - wait < rate.intervalMs * batches(size)) {
        initialPoints = current.remainingPoints;
        maxSlice = rate.intervalMs;
        allocate(initialPoints, Math.min(available, wait));
      } else {
        if (wait >= available) return { durations, initialPoints };
        await delay(wait);
        available -= wait;
      }
    }
    // A partial last window can only shorten its own slots. Once equal
    // slices span a full rate interval, normal batching needs no rate wait.
    while (
      size > rate.points &&
      available * batches(rate.points) < rate.intervalMs * batches(size)
    ) {
      if (available <= 0) return { durations, initialPoints };
      allocate(rate.points, Math.min(available, rate.intervalMs));
    }
  }
  // Even a zero-length semantic slice owns its lexical output allowance.
  if (size && (available > 0 || !rate)) allocate(size, Math.max(0, available));
  return { durations, initialPoints };
}

// Allocate indivisible remainders by query text, with stable occurrence order
// for duplicates. Dispatch and return in caller order. Only usage debits ancestors.
export function partitionQueries(queries: string[], count = queries.length) {
  const { budget, page } = scope();
  const order = queries
    .map((_, i) => i)
    .sort((a, b) => (queries[a] < queries[b] ? -1 : queries[a] > queries[b] ? 1 : 0));
  const slots = order.slice(0, count).sort((a, b) => a - b);
  return slots.map(index => {
    const rank = order.indexOf(index);
    const share = (unit: Unit) => {
      const total = budget.remaining(unit);
      return Math.floor(total / count) + Number(rank < total % count);
    };
    const allowance: QueryAllowance = {
      queries: share('queries'),
      embeddingInputs: share('embeddingInputs'),
      pages: share('pages'),
      chunks: share('chunks'),
      textBytes: share('textBytes'),
      images: share('images'),
      lexicalTimeReserved: !!page,
    };
    return { index, rank, child: new Budget({ concurrency: 1 }, budget, allowance) };
  });
}

export async function settleQueryBatch<T>(
  queries: string[],
  work: (query: string, index: number) => Promise<T>,
  concurrency = scope().budget.limits.concurrency,
  rate?: QueryRate
) {
  const { budget, page, signal } = scope();
  requireLimit(
    Number.isSafeInteger(concurrency) && concurrency > 0 && concurrency <= budget.limits.concurrency
  );
  const { durations, initialPoints } = await settlementTime(queries.length, concurrency, rate);
  const slots = partitionQueries(queries, durations.length);
  // Dispatch unequal windows by stable rank so the full window never
  // waits behind the partial one. Results always retain input order.
  if (durations.some(ms => ms !== durations[0])) slots.sort((a, b) => a.rank - b.rank);
  const plans = slots.map(({ index, rank, child }) => {
    const durationMs = durations[rank];
    const query = queries[index];
    return async () => {
      checkDeadline();
      if (rate) requireLimit(child.remaining('queries') > 0);
      if (durationMs <= 0) throw new TimeoutError('timeout', 0);
      if (rate) await rate.reserve(child);
      return timed(child, durationMs, () => work(query, index), signal, page, undefined, !page);
    };
  });
  const settled: PromiseSettledResult<T>[] = queries.map(() => ({
    status: 'rejected',
    reason: new TimeoutError('timeout', 0),
  }));
  for (let i = 0; i < plans.length; ) {
    const batch = plans.slice(
      i,
      i < initialPoints ? Math.min(i + concurrency, initialPoints) : i + concurrency
    );
    const results = await Promise.allSettled(batch.map(start => start()));
    results.forEach((result, j) => {
      settled[slots[i + j].index] = result;
    });
    i += batch.length;
  }
  return { settled, slots };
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
