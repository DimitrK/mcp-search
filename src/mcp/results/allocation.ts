import { checkDeadline } from '../../core/security/budget';
import { eligible, type Plan } from './envelope';
import { textCapacity } from './publish';

export interface Offer {
  sourceId: string;
  score: number;
  text: string;
  set: (prefix: string) => void;
  readonly precedingBytes?: number;
  readonly skip?: boolean;
}

const preference = 100 * 4;

// Each query walks its canonical list once. Competing queries take one scalar
// at a time until 100 tokens. A scalar crossing that line competes by rank.
export function allocateFields(groups: Offer[][], project: () => Plan, paged = false) {
  const lengths = new Map<Offer, number>();
  const queries = groups.map(group => ({ group, index: 0, bytes: 0 }));
  let capacity: ReturnType<typeof textCapacity>;
  while (true) {
    checkDeadline();
    let next;
    for (const query of queries) {
      while (query.group[query.index]?.skip && !lengths.has(query.group[query.index]))
        query.index++;
      const offer = query.group[query.index];
      if (!offer) continue;
      const start = lengths.get(offer) ?? 0;
      const scalar = String.fromCodePoint(offer.text.codePointAt(start)!);
      const bytes = Buffer.byteLength(scalar);
      const preceding = start ? 0 : offer.precedingBytes ?? 0;
      const before = query.bytes + preceding;
      const level = before + bytes <= preference ? before : preference;
      if (!next || level < next.level || (level === next.level && offer.score > next.offer.score))
        next = { query, offer, start, scalar, bytes, preceding, level };
    }
    if (!next) return lengths;
    const { query, offer, start, scalar, bytes, preceding } = next;
    const end = start + scalar.length;
    if (!start) {
      // Only a new field can change the framing, sources or conditions.
      offer.set(scalar);
      const opened = textCapacity(project());
      if (!opened) {
        offer.set('');
        query.index = paged ? query.group.length : query.index + 1;
        continue;
      }
      capacity = opened;
    } else {
      if (!capacity!.take(offer.sourceId, scalar, bytes)) {
        query.index = paged ? query.group.length : query.index + 1;
        continue;
      }
      offer.set(offer.text.slice(0, end));
    }
    query.bytes += preceding + bytes;
    lengths.set(offer, end);
    if (end === offer.text.length) query.index++;
  }
}

// Paged reads preserve document order and stop at the first missing prefix.
export function allocate(plan: Plan, groups: Offer[][]) {
  const allowed = new Set(plan.sources.filter(eligible).map(s => s.sourceId));
  return allocateFields(
    groups.map(group => group.filter(o => o.text && allowed.has(o.sourceId))),
    () => plan,
    true
  );
}
