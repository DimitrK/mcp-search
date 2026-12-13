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
export function reserve(plan: Plan, groups: Offer[][]) {
  const allowed = new Set(plan.sources.filter(eligible).map(s => s.sourceId));
  const lengths = new Map<Offer, number>();
  let candidates = groups;
  const preference = 100 * 4;
  const caps = groups.map(() => preference);
  const trial = (bytes: number) => {
    checkDeadline();
    for (const offer of [...lengths.keys()].reverse()) offer.set('');
    lengths.clear();
    for (const [i, group] of candidates.entries()) {
      let left = Math.min(bytes, caps[i]);
      for (const offer of group) {
        if (!left || !allowed.has(offer.sourceId)) break;
        const text = offer.text;
        const end = maximum(
          0,
          Math.min(left, text.length),
          n => Buffer.byteLength(prefix(text, n)) <= left
        );
        const value = prefix(text, end);
        if (value) {
          offer.set(value);
          lengths.set(offer, value.length);
          left -= Buffer.byteLength(value);
        }
        if (value.length < text.length) break;
      }
    }
    return fits(plan);
  };
  if (trial(preference)) return lengths;
  // If reference containers alone crowd out a query, reserve provider text
  // instead. All matches still compete by score for the remaining space.
  if (!trial(4) && groups.some(group => group.some(o => o.searchField === 'chunk'))) {
    candidates = groups.map(group => {
      const provider = group.filter(o => o.searchField === 'provider' && o.text);
      return provider.length ? provider : group;
    });
  }
  let shared = maximum(0, preference, trial);
  while (shared < preference) {
    trial(shared);
    // At least one query cannot take the next byte. Freeze only those
    // queries and repeat the joint search for the rest. A partial UTF-8
    // character costs nothing until the whole code point fits.
    const active = candidates.flatMap((group, i) => {
      if (caps[i] !== preference) return [];
      caps[i] = shared;
      const next = group.find(o => (lengths.get(o) ?? 0) < o.text.length);
      return next ? [{ i, score: next.score }] : [];
    });
    for (const { i } of active.sort((a, b) => b.score - a.score)) {
      caps[i] = preference;
      if (!trial(shared + 1)) caps[i] = shared;
    }
    if (!caps.includes(preference)) break;
    shared = maximum(shared + 1, preference, trial);
  }
  trial(shared);
  return lengths;
}

export function allocate(plan: Plan, groups: Offer[][], lengths = reserve(plan, groups)) {
  const allowed = new Set(plan.sources.filter(eligible).map(s => s.sourceId));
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
      return fits(plan);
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
  return lengths;
}
