import { checkDeadline, effectiveLimits } from '../../core/security/budget';
import { eligible, type Plan } from './envelope';
import { fits } from './publish';

// Each offer owns one field or chunk in a typed payload. A zero-length trial
// must remove any container introduced solely for that offer.
export interface Offer {
  sourceId: string;
  score: number;
  stream?: object;
  text: string;
  set: (prefix: string) => void;
}
function prefix(text: string, n: number) {
  if (n < text.length && /[\uD800-\uDBFF]/.test(text.charAt(n - 1))) n--;
  return text.slice(0, n);
}
export function allocate(plan: Plan, groups: Offer[][], reserveOnly = false) {
  const allowed = new Set(plan.sources.filter(eligible).map(s => s.sourceId));
  const lengths = new Map<Offer, number>();

  const grow = (offer: Offer, allowance: number) => {
    checkDeadline();
    if (!allowed.has(offer.sourceId)) return 0;
    const { text, set } = offer;
    const start = lengths.get(offer) ?? 0;
    if (start === text.length) return 0;
    // Test the actual escaped JSON, not the unescaped string length. Bound
    // even the first trial on a multi-megabyte single section.
    let low = start,
      high = Math.min(text.length, start + allowance);
    const tryEnd = (end: number) => {
      const value = prefix(text, end);
      if (Buffer.byteLength(value.slice(start)) > allowance) return false;
      set(value);
      return fits(plan);
    };
    if (tryEnd(high)) low = high;
    else
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (tryEnd(mid)) low = mid;
        else high = mid - 1;
      }
    const value = prefix(text, low);
    set(value);
    lengths.set(offer, value.length);
    return Buffer.byteLength(value.slice(start));
  };
  // Reserve a preference per query before competitive allocation. A short
  // offer yields the rest of its preference to the next offer of that query.
  for (const group of groups) {
    let left = 100 * 4;
    for (const offer of group) {
      left -= grow(offer, left);
      if (!left || (lengths.get(offer) ?? 0) < offer.text.length) break;
    }
  }
  if (reserveOnly) return lengths;
  // Preserve each ranked stream's order across continuations.
  const streams = new Map<object, Offer[]>();
  for (const group of groups)
    for (const offer of group) {
      if ((lengths.get(offer) ?? 0) === offer.text.length) continue;
      const key = offer.stream ?? group;
      const stream = streams.get(key) ?? [];
      stream.push(offer);
      streams.set(key, stream);
    }
  const queues = [...streams.values()];
  while (queues.some(q => q.length)) {
    const queue = queues.filter(q => q.length).sort((a, b) => b[0].score - a[0].score)[0];
    const offer = queue.shift()!;
    grow(offer, effectiveLimits().sourceTokens * 4);
    if (lengths.get(offer) !== offer.text.length) queue.length = 0;
  }
  return lengths;
}
