import { checkDeadline } from '../../core/security/budget';
import { eligible, type Plan } from './envelope';
import { bothCopies, capacity } from './publish';

export interface Field {
  sourceId: string;
  text: string;
}
export interface Offer extends Field {
  score: number;
  framing?: number;
  set: (value: string) => void;
}

const preference = 100 * 4;

function price(text: string) {
  return {
    bytes: Buffer.byteLength(text),
    wire: bothCopies(JSON.stringify(text).slice(1, -1)),
  };
}

// Partition the preference in UTF-8 bytes before materializing any field.
// Each query can spend only its next scalar. Above the preference, price
// the rest in rank order. Offsets are UTF-16 indices for slicing and replay.
export function partition<T extends Field>(
  groups: T[][],
  priority: ReadonlyMap<T, number>,
  charge: (field: T, bytes: number, wire: number, options: { first: boolean }) => boolean,
  commit: (field: T, value: string) => void,
  { paged = false }: { paged?: boolean } = {}
) {
  const lengths = new Map<T, number>();
  const queries = groups.map(group => ({
    group,
    index: 0,
    bytes: 0,
    costs: group.map(o => price(o.text)),
  }));
  while (true) {
    checkDeadline();
    let next;
    let active = 0;
    for (const query of queries) {
      const field = query.group[query.index];
      if (!field) continue;
      active++;
      const start = lengths.get(field) ?? 0;
      const scalar = String.fromCodePoint(field.text.codePointAt(start)!);
      const bytes = Buffer.byteLength(scalar);
      const level = query.bytes + bytes <= preference ? query.bytes : preference;
      if (
        !next ||
        level < next.level ||
        (level === next.level && priority.get(field)! < priority.get(next.field)!)
      )
        next = { query, field, start, scalar, bytes, level };
    }
    if (!next) return lengths;
    const { query, field, start, scalar, bytes } = next;
    // Outside competition for the preference a whole field can be
    // debited in one operation. An unsuccessful debit changes nothing.
    if (!start && (active === 1 || next.level === preference)) {
      const cost = query.costs[query.index];
      if (charge(field, cost.bytes, cost.wire, { first: true })) {
        query.bytes += cost.bytes;
        lengths.set(field, field.text.length);
        commit(field, field.text);
        query.index++;
        continue;
      }
    }
    const wire = price(scalar).wire;
    if (!charge(field, bytes, wire, { first: !start })) {
      if (start) commit(field, field.text.slice(0, start));
      query.index = paged ? query.group.length : query.index + 1;
      continue;
    }
    query.bytes += bytes;
    const end = start + scalar.length;
    lengths.set(field, end);
    if (end === field.text.length) {
      commit(field, field.text);
      query.index++;
    }
  }
}

export function allocate(plan: Plan, groups: Offer[][]) {
  const allowed = new Set(plan.sources.filter(eligible).map(s => s.sourceId));
  const take = capacity(plan);
  const queries = plan.payload && 'queries' in plan.payload ? plan.payload.queries : [];
  const eligibleGroups = groups.map(group => group.filter(o => o.text && allowed.has(o.sourceId)));
  const ranked = eligibleGroups
    .flatMap((group, i) => group.map(offer => ({ offer, query: queries[i]?.query ?? '' })))
    .sort(
      (a, b) =>
        b.offer.score - a.offer.score || (a.query < b.query ? -1 : a.query > b.query ? 1 : 0)
    );
  return partition(
    eligibleGroups,
    new Map(ranked.map(({ offer }, i) => [offer, i])),
    (offer, bytes, wire, { first }) =>
      take(offer.sourceId, bytes, wire + (first ? offer.framing ?? 0 : 0)),
    (offer, value) => offer.set(value),
    { paged: true }
  );
}
