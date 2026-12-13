import { checkDeadline, effectiveLimits } from '../../core/security/budget';
import { eligible, type Plan } from './envelope';
import { fits } from './publish';

// Each offer owns one field or chunk in a typed payload. A zero-length trial
// must remove any container introduced solely for that offer.
export interface Offer {
  sourceId: string;
  score: number;
  searchField?: 'provider' | 'chunk';
  text: string;
  set: (prefix: string) => void;
}
function prefix(text: string, n: number) {
  if (n < text.length && /[\uD800-\uDBFF]/.test(text.charAt(n - 1))) n--;
  return text.slice(0, n);
}
function maximum(low: number, high: number, accepts: (n: number) => boolean) {
  if (accepts(high)) return high;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (accepts(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

// Measure all queries together, including links, reference containers, JSON
// escaping and per-source rounding. Short queries leave their unused space free.
function reserve(groups: Offer[][], allowed: Set<string>, fitsPreference: () => boolean) {
  const lengths = new Map<Offer, number>();
  const candidates = groups.slice();
  const preference = 100 * 4;
  const caps = groups.map(() => preference);
  const trial = (bytes: number) => {
    checkDeadline();
    for (const offer of [...lengths.keys()].reverse()) offer.set('');
    lengths.clear();
    for (const [i, group] of candidates.entries()) {
      const target = Math.min(bytes, caps[i]);
      let left = target;
      for (const offer of group) {
        if (left <= 0 || !allowed.has(offer.sourceId)) break;
        const text = offer.text;
        const end = maximum(
          0,
          Math.min(left, text.length),
          n => Buffer.byteLength(prefix(text, n)) <= left
        );
        let value = prefix(text, end);
        // Price opening a reference at its first complete code point. Waiting
        // for a multibyte character would let a lower score open first.
        if (!value && text && offer.searchField === 'chunk') {
          const first = String.fromCodePoint(text.codePointAt(0)!);
          if (target - left + Buffer.byteLength(first) <= preference) value = first;
        }
        if (value) {
          offer.set(value);
          lengths.set(offer, value.length);
          left -= Buffer.byteLength(value);
        }
        if (value.length < text.length) break;
      }
    }
    return fitsPreference();
  };
  let shared = maximum(0, preference, trial);
  while (shared < preference) {
    trial(shared);
    const active = candidates.flatMap((group, i) => {
      if (caps[i] !== preference) return [];
      caps[i] = shared;
      const next = group.find(o => (lengths.get(o) ?? 0) < o.text.length);
      if (!next) return [];
      const opening = !!next.searchField && !lengths.has(next);
      return [{ i, next, opening }];
    });
    // Rank by score, then original query position, independent of ID length.
    // Leave successful caps open so each trial pays for all earlier winners.
    active.sort((a, b) => b.next.score - a.next.score || a.i - b.i);
    let deferred = false;
    for (const entry of active) {
      caps[entry.i] = preference;
      if (trial(shared + 1)) continue;
      caps[entry.i] = shared;
      if (entry.opening && lengths.has(entry.next)) {
        // A fallback can outrank a later winner and change what still fits.
        // Reprice it before rejecting another opening. Keep the original
        // offers for score growth and truncation reporting.
        candidates[entry.i] = candidates[entry.i].filter(o => o !== entry.next);
        deferred = true;
        break;
      }
    }
    if (deferred) {
      for (const { i } of active) caps[i] = preference;
      shared = maximum(0, preference, trial);
      continue;
    }
    if (!caps.includes(preference)) break;
    shared = maximum(shared + 1, preference, trial);
  }
  trial(shared);
  return lengths;
}

export function allocate(plan: Plan, groups: Offer[][]) {
  return allocateOffers(groups, plan.sources, () => fits(plan)).lengths;
}

export function allocateOffers(
  groups: Offer[][],
  sources: Plan['sources'],
  accepts: (preference: boolean) => boolean
) {
  const allowed = new Set(sources.filter(eligible).map(s => s.sourceId));
  // A single search query has no competing floor. Grow in rank order directly.
  const reserved =
    groups.length === 1 && groups[0][0]?.searchField
      ? new Map<Offer, number>()
      : reserve(groups, allowed, () => accepts(true));
  // Search tie trials need to distinguish protected text from score growth.
  const lengths = new Map(reserved);
  const allowance = effectiveLimits().sourceTokens * 4;
  const grow = (offer: Offer) => {
    checkDeadline();
    if (!allowed.has(offer.sourceId)) return;
    const { text, set } = offer;
    const start = lengths.get(offer) ?? 0;
    // Bound even the first trial on a multi-megabyte single section.
    const end = maximum(start, Math.min(text.length, start + allowance), n => {
      const value = prefix(text, n);
      if (Buffer.byteLength(value.slice(start)) > allowance) return false;
      set(value);
      return accepts(false);
    });
    const value = prefix(text, end);
    set(value);
    lengths.set(offer, value.length);
  };

  // Only paged reads must stop at a partial chunk to preserve cursor order.
  const queues = groups.map(group =>
    group.filter(offer => (lengths.get(offer) ?? 0) < offer.text.length)
  );
  while (queues.some(q => q.length)) {
    const queue = queues.filter(q => q.length).sort((a, b) => b[0].score - a[0].score)[0];
    const offer = queue.shift()!;
    grow(offer);
    if (!offer.searchField && lengths.get(offer) !== offer.text.length) queue.length = 0;
  }
  return { lengths, reserved };
}
