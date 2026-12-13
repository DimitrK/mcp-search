import { checkDeadline, effectiveLimits } from '../../core/security/budget';
import { eligible, type Plan } from './envelope';
import { fits } from './publish';

// Each offer owns one field or chunk in a typed payload. A zero-length trial
// must remove any container introduced solely for that offer.
export interface Offer {
  sourceId: string;
  score: number;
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

const preference = 100 * 4;

function nextScalar(text: string, start: number) {
  return start + (text.codePointAt(start)! > 0xffff ? 2 : 1);
}

// Each queue is already in canonical order. Advance its cursor exactly once
// per field. A query earns its next byte of preference from the bytes actually
// returned, including all of a multibyte opening. After 400 bytes only rank
// matters. A failed search opening consumes neither bytes nor a source.
export function allocateFields(groups: Offer[][], accepts: () => boolean, paged = false) {
  const lengths = new Map<Offer, number>();
  const limit = effectiveLimits().sourceTokens * 4;
  const queries = groups.map(group => ({ group, index: 0, bytes: 0 }));
  const head = (q: (typeof queries)[number]) => q.group[q.index];
  const level = (q: (typeof queries)[number]) => Math.min(preference, q.bytes);
  const advance = (q: (typeof queries)[number], value: string) => {
    const offer = head(q);
    const start = lengths.get(offer) ?? 0;
    offer.set(value);
    q.bytes += Buffer.byteLength(value.slice(start));
    lengths.set(offer, value.length);
    if (value.length === offer.text.length) q.index++;
    else if (value.length === start) q.index = paged ? q.group.length : q.index + 1;
  };

  while (true) {
    checkDeadline();
    const active = queries.filter(head);
    if (!active.length) return lengths;
    // Query order breaks equal scores. Within a query the next field cannot
    // overtake a partial prefix of a higher ranked field.
    const first = active.reduce((a, b) =>
      level(a) === level(b) ? (head(a).score >= head(b).score ? a : b) : level(a) < level(b) ? a : b
    );
    const offer = head(first);
    const start = lengths.get(offer) ?? 0;
    const competing = active.length > 1 && level(first) < preference;
    if (competing && start) {
      // Batch equal increments on already admitted fields up to the next
      // field boundary. No new candidate is considered by these size probes.
      const peers = active.filter(q => q.bytes === first.bytes);
      if (peers.every(q => lengths.has(head(q)))) {
        const ceiling = Math.min(
          preference,
          ...active.filter(q => q.bytes > first.bytes).map(level)
        );
        const values = peers.map(q => {
          const { text } = head(q);
          const from = lengths.get(head(q))!;
          return { text, from, bytes: Buffer.byteLength(text.slice(from, from + preference)) };
        });
        const max = Math.min(ceiling - first.bytes, ...values.map(v => v.bytes));
        const grow = (bytes: number) =>
          values.map(({ text, from }) =>
            prefix(
              text,
              maximum(
                from,
                Math.min(text.length, from + bytes),
                n => Buffer.byteLength(prefix(text, n).slice(from)) <= bytes
              )
            )
          );
        const amount = maximum(0, max, n => {
          const trial = grow(n);
          peers.forEach((q, i) => head(q).set(trial[i]));
          return accepts();
        });
        const fields = grow(amount);
        peers.forEach((q, i) => head(q).set(fields[i]));
        if (fields.every((v, i) => v.length > values[i].from)) {
          peers.forEach((q, i) => advance(q, fields[i]));
          continue;
        }
        peers.forEach((q, i) => head(q).set(values[i].text.slice(0, values[i].from)));
      }
    }
    const { text } = offer;
    const end = competing ? nextScalar(text, start) : Math.min(text.length, start + limit);
    const n = maximum(start, end, n => {
      const value = prefix(text, n);
      if (value.length === start || Buffer.byteLength(value.slice(start)) > limit) return false;
      offer.set(value);
      return accepts();
    });
    advance(first, prefix(text, n));
  }
}

// Paged reads preserve document order and stop at the first missing prefix.
export function allocate(plan: Plan, groups: Offer[][]) {
  const allowed = new Set(plan.sources.filter(eligible).map(s => s.sourceId));
  return allocateFields(
    groups.map(group => group.filter(o => allowed.has(o.sourceId))),
    () => fits(plan),
    true
  );
}
