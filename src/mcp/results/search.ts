import { bindProjection, inspectSearch, type Fields } from '../../core/security/inbound/coverage';
import { rankSearch, compare, type SearchKey } from './searchOrder';
import { effectiveLimits } from '../../core/security/budget';
import { boundedText, boundedPath } from './fields';
import { partition, type Field as Evidence } from './allocation';
import type { WarningCode } from '../../core/errors';
import type { SearchProviderName } from '../../core/search/searchProvider';
import type { Condition, Item, SearchPayload, Source } from './contract';
import { eligible, envelope, mandatory, record, security, type Plan } from './envelope';
import { bothCopies, capacity, fits, ownerCapacities, type Take } from './publish';

export interface SearchLink {
  extraction?: Fields;
  source: Source;
  group: number;
  item: Item;
  display: Pick<Item, 'displayLink' | 'formattedUrl'>;
}
type SearchPlan = Plan & { payload: SearchPayload };
type Reference = NonNullable<Item['inPageMatchingReferences']>['relevantChunks'][number];
type Field = 'title' | 'snippet' | Reference;
type Selection = Map<SearchLink, Map<Field, string>>;
type Ranked = { score?: number; id?: string; text?: string; sectionPath?: string[] };
type Candidate = Evidence & { link: SearchLink; field: Field };
type Heading = { chunk: Reference; original: Reference; link: SearchLink };

function rankEvidence(a: Ranked, b: Ranked, queryOrder = 0) {
  const order = (b.score ?? 0.5) - (a.score ?? 0.5) || queryOrder;
  if (order) return order;
  if (a.id === undefined || b.id === undefined)
    return Number(a.id === undefined) - Number(b.id === undefined);
  return (
    Buffer.byteLength(a.id) - Buffer.byteLength(b.id) ||
    compare(a.id, b.id) ||
    compare(a.text ?? '', b.text ?? '')
  );
}

function rank(a: Ranked, b: Ranked, queryOrder = 0) {
  return (
    rankEvidence(a, b, queryOrder) ||
    compare(JSON.stringify(a.sectionPath ?? []), JSON.stringify(b.sectionPath ?? []))
  );
}

// Render only the selected evidence. Aliases pay for every
// returned URL and share a single source record and per-source allowance.
function project(base: SearchPlan, selection: Selection) {
  const headings: Heading[] = [];
  const queries = base.payload.queries.map(q =>
    q.result ? { ...q, result: { ...q.result, items: [] as Item[] } } : q
  );
  const conditions = [...(base.conditions ?? [])];
  const sources = new Set(base.sources);
  const items = new Map<SearchLink, Item>();
  let partial = base.partial;
  for (const [link, fields] of selection) {
    const { inPageMatchingReferences: refs, ...original } = link.item;
    const item: Item = {
      ...original,
      title: fields.get('title') ?? '',
      snippet: fields.get('snippet') ?? '',
    };
    if (refs) {
      const relevantChunks: Reference[] = [];
      for (const reference of refs.relevantChunks) {
        const text = fields.get(reference);
        if (!text) continue;
        const { sectionPath: _path, ...rest } = reference;
        const chunk: Reference = { ...rest, text };
        relevantChunks.push(chunk);
        headings.push({ chunk, original: reference, link });
      }
      if (relevantChunks.length) item.inPageMatchingReferences = { ...refs, relevantChunks };
    }
    sources.add(link.source);
    queries[link.group].result!.items.push(item);
    items.set(link, item);
    if (item.error) partial = true;
    if (item.retrieval?.semanticCoverage === 'partial')
      conditions.push('semantic_coverage_partial');
  }
  const plan = {
    ...base,
    payload: { ...base.payload, queries },
    sources: [...sources],
    conditions,
    partial,
  };
  return { plan, items, headings };
}

function linkContent({ item }: SearchLink) {
  const { inPageMatchingReferences: refs, ...fields } = item;
  // Duplicate URLs can carry different retrieval metadata or chunks. The
  // content of the multiset distinguishes them even under chunk reversal.
  return JSON.stringify([
    fields,
    refs?.lastCrawled,
    refs?.relevantChunks.map(c => JSON.stringify([c.id, c.text, c.score, c.sectionPath])).sort(),
  ]);
}

function byLink(a: SearchLink, b: SearchLink) {
  return (
    Buffer.byteLength(a.item.link) - Buffer.byteLength(b.item.link) ||
    compare(a.item.link, b.item.link) ||
    compare(a.item.title, b.item.title) ||
    compare(a.item.snippet, b.item.snippet) ||
    rank(a.item, b.item) ||
    compare(linkContent(a), linkContent(b)) ||
    compare(JSON.stringify(a.display), JSON.stringify(b.display))
  );
}

// Compare all mandatory hits before any optional path or label.
function byMandatoryHits(left: Reference[], right: Reference[]) {
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const order = rankEvidence(left[i], right[i]);
    if (order) return order;
  }
  return right.length - left.length;
}

// Only copies of the same field key compete for an occurrence.
function byCopy(a: SearchLink, b: SearchLink) {
  const left = a.item.inPageMatchingReferences?.relevantChunks ?? [];
  const right = b.item.inPageMatchingReferences?.relevantChunks ?? [];
  return byMandatoryHits(left, right) || byLink(a, b);
}

function orderedFields(links: SearchLink[], queries: string[]): Candidate[] {
  const candidates = new Map<SearchKey, Candidate>();
  const copies = new Map<string, { key: Omit<SearchKey, 'occurrence'>; offers: Candidate[] }>();
  for (const link of links) {
    const { item } = link;
    const { inPageMatchingReferences: refs, link: url, title, snippet, score } = item;
    const metadata = [item.sourceId, item.error, item.warnings, item.retrieval];
    const providerScore = score ?? 0.5;
    refs?.relevantChunks.sort(rank);
    const fields: Field[] = [...(refs?.relevantChunks ?? []), 'title', 'snippet'];
    for (const field of fields) {
      const provider = typeof field === 'string';
      const text = provider ? item[field] : field.text;
      const key: Omit<SearchKey, 'occurrence'> = {
        query: queries[link.group],
        url,
        title,
        snippet,
        providerScore,
        metadata: JSON.stringify(provider ? metadata : [...metadata, refs?.lastCrawled]),
        kind: provider ? field : ('reference' as const),
        id: provider ? undefined : field.id,
        score: provider ? providerScore : field.score ?? 0.5,
        text,
      };
      const identity = JSON.stringify(key);
      const bucket = copies.get(identity) ?? { key, offers: [] };
      bucket.offers.push({ link, field, text, sourceId: item.sourceId });
      copies.set(identity, bucket);
    }
  }
  for (const { key, offers } of copies.values()) {
    offers.sort((a, b) => byCopy(a.link, b.link));
    for (const [occurrence, offer] of offers.entries())
      candidates.set({ ...key, occurrence }, offer);
  }
  return rankSearch([...candidates.keys()]).map(key => candidates.get(key)!);
}

interface SourcePricing {
  expanded?: boolean;
  width: number;
}

// Use a fixed-width stand-in only when measuring JSON. The published ID
// and the source ledger always use the canonical ID from the sorted URLs.
export function pricedSourceId(sourceId: string, pricing?: SourcePricing): string {
  return sourceId.padStart(pricing?.width ?? 0, '0');
}

function referenceCost(
  link: SearchLink,
  field: Reference,
  { additional, owner }: { additional: boolean; owner?: OwnerBudget }
): number {
  const { sectionPath: _path, ...rest } = field;
  const sourceId = pricedSourceId(field.sourceId, owner);
  const chunk = { ...rest, sourceId, text: '' };
  return bothCopies(
    additional
      ? ',' + JSON.stringify(chunk)
      : ',"inPageMatchingReferences":' +
          JSON.stringify({
            ...link.item.inPageMatchingReferences,
            sourceId,
            relevantChunks: [chunk],
          })
  );
}

function bound(link: SearchLink) {
  const { item } = link;
  let clipped = false;
  for (const key of ['title', 'snippet', 'link'] as const) {
    const value = boundedText(item[key], key);
    if (value !== item[key]) clipped = true;
    item[key] = value;
  }
  const chunks = item.inPageMatchingReferences?.relevantChunks ?? [];
  for (const chunk of chunks) {
    const text = boundedText(chunk.text, 'reference');
    if (text !== chunk.text) clipped = true;
    chunk.text = text;
    if (!chunk.sectionPath?.length) delete chunk.sectionPath;
  }
  return clipped;
}

interface Frame {
  bytes: number;
  wire: number;
}

function frame(plan: Plan, owner?: SourcePricing): Frame {
  const reports = mandatory(plan);
  const sources = owner
    ? reports.map(source => ({ ...source, sourceId: pricedSourceId(source.sourceId, owner) }))
    : reports;
  const { result, bytes } = envelope(plan, !owner?.expanded, sources);
  return { bytes, wire: bothCopies(JSON.stringify(result)) };
}

function itemCost({ item }: SearchLink, owner?: SourcePricing) {
  const { inPageMatchingReferences: _refs, ...rest } = item;
  const sourceId = pricedSourceId(item.sourceId, owner);
  const wire = bothCopies(JSON.stringify({ ...rest, sourceId, title: '', snippet: '' }));
  const bytes = Buffer.byteLength(item.link);
  // Only fully paid, identical provider fields with the same item cost,
  // metadata and source ID width can share a place in the ranking.
  const key = JSON.stringify({ ...rest, link: bytes, sourceId: sourceId.length, wire });
  return { wire, bytes, key };
}

interface OwnerBudget extends SourcePricing {
  take: Take;
  current: Frame;
  envelopeBytes: number;
}

function admit(base: SearchPlan, ranked: Candidate[], owner?: OwnerBudget) {
  const groups = base.payload.queries.map(() => [] as Candidate[]);
  for (const candidate of ranked) if (candidate.text) groups[candidate.link.group].push(candidate);
  const slots: { link: SearchLink; fields: Map<Field, string> }[] = [];
  const selected = (link: SearchLink) => slots.find(slot => slot.link === link)?.fields;
  const limits = effectiveLimits();
  let current = owner?.current ?? frame(base);
  const counts = groups.map(() => 0);
  const opened = new Set<SearchLink>();
  const costs = new Map<SearchLink, ReturnType<typeof itemCost>>();
  for (const { link } of ranked) if (!costs.has(link)) costs.set(link, itemCost(link, owner));

  // Protect the minimum wire frame of each successful query when its
  // destination is fixed. Each must be able to open real provider text,
  // even if every preceding query takes a four-byte scalar. This holds
  // wire only. URLs and source tokens are paid on the first successful
  // debit, never on a failed opening.
  const active = groups.filter(group => group.length);
  const minimum: Selection = new Map();
  for (const group of active) {
    const { link } = group[0];
    if (group.some(c => c.link !== link)) break;
    const field = link.item.title ? 'title' : 'snippet';
    const text = link.item[field];
    if (!text) break;
    minimum.set(link, new Map([[field, String.fromCodePoint(text.codePointAt(0)!)]]));
  }
  const reserve = new Map<SearchLink, number>();
  let reservedWire = 0;
  if (active.length > 1 && minimum.size === active.length) {
    const plan = project(base, minimum).plan;
    const canOpen = capacity(base);
    if (
      fits(plan) &&
      [...minimum.keys()].every(link => canOpen(link.item.sourceId, costs.get(link)!.bytes + 4, 0))
    ) {
      reservedWire = frame(plan).wire - current.wire;
      for (const [link, fields] of minimum) {
        const scalar = fields.get('title') ?? fields.get('snippet')!;
        const wire = costs.get(link)!.wire + bothCopies(JSON.stringify(scalar).slice(1, -1));
        reserve.set(link, wire);
        reservedWire += wire;
      }
    }
  }
  const take = owner?.take ?? capacity(base, reservedWire);

  function open(link: SearchLink, bytes: number, wire: number) {
    const { item, group } = link;
    if (selected(link)) return take(item.sourceId, bytes, wire);
    const conditions = [...(base.conditions ?? [])];
    if (item.retrieval?.semanticCoverage === 'partial')
      conditions.push('semantic_coverage_partial');
    const sources = [...new Set([...base.sources, link.source])];
    const partial = base.partial || !!item.error;
    const next = frame({ ...base, sources, conditions, partial }, owner);
    const cost = costs.get(link)!;
    const price = reserve.has(link)
      ? cost.wire - reserve.get(link)!
      : cost.wire + (counts[group] ? 2 : 0) + next.wire - current.wire;
    if (
      next.bytes > (owner?.envelopeBytes ?? limits.envelopeBytes) ||
      !take(item.sourceId, bytes + cost.bytes, wire + price)
    )
      return false;
    current = next;
    counts[group]++;
    Object.assign(base, { sources, conditions, partial });
    slots.push({ link, fields: new Map() });
    return true;
  }

  // An admitted provider copy with no reference can represent either
  // of two indistinguishable, equally priced occurrences. Resolve that
  // choice only on successful reference admission. Never reprice a URL,
  // move a shared source, or transfer an incomplete provider field.
  function useCopy(link: SearchLink, bytes: number, wire: number) {
    const { item, group } = link;
    if (selected(link)) return false;
    for (const slot of slots) {
      const { link: copy, fields } = slot;
      if (copy.group !== group || opened.has(copy) || costs.get(copy)!.key !== costs.get(link)!.key)
        continue;
      if (
        !fields.size ||
        (fields.get('title') ?? '') !== item.title ||
        (fields.get('snippet') ?? '') !== item.snippet ||
        (copy.source !== link.source &&
          slots.some(other => other !== slot && other.link.source === copy.source))
      )
        continue;
      const sources = base.sources.map(s => (s === copy.source ? link.source : s));
      const next = frame({ ...base, sources }, owner);
      if (next.bytes > (owner?.envelopeBytes ?? limits.envelopeBytes)) continue;
      if (!take(item.sourceId, bytes, wire + next.wire - current.wire, copy.item.sourceId))
        return false;
      current = next;
      base.sources = sources;
      slot.link = link;
      return true;
    }
    return false;
  }

  // When settlement has already divided one query across multiple shortened
  // sources, protect each source's prefix from the second copy's wire cost.
  const offers = groups.flatMap(group => {
    if (!group.some(c => c.link.item.truncated)) return [group];
    const bySource = new Map<string, Candidate[]>();
    for (const c of group) {
      const list = bySource.get(c.sourceId) ?? [];
      list.push(c);
      bySource.set(c.sourceId, list);
    }
    return [...bySource.values()];
  });
  partition(
    offers,
    new Map(ranked.map((candidate, i) => [candidate, i])),
    (candidate, bytes, wire, { first }) => {
      const { link, field, sourceId } = candidate;
      if (!first) return take(sourceId, bytes, wire);
      if (
        field === 'snippet' &&
        link.item.title &&
        selected(link)?.get('title') !== link.item.title
      )
        return false;
      if (typeof field !== 'string')
        wire += referenceCost(link, field, { additional: opened.has(link), owner });
      if (!open(link, bytes, wire) && (typeof field === 'string' || !useCopy(link, bytes, wire)))
        return false;
      if (typeof field !== 'string') opened.add(link);
      return true;
    },
    ({ link, field }, value) => selected(link)!.set(field, value)
  );
  // Even an empty provider fallback must pay its URL and source locally.
  if (owner)
    for (const { link, field } of ranked)
      if (field === 'title' && !selected(link)) open(link, 0, 0);
  return new Map(slots.map(({ link, fields }) => [link, fields]));
}

interface SearchReservation {
  take: Take;
  rank: number;
  common: SearchPlan;
  initial: Frame;
  otherDestinations: number;
  maxSources: number;
  envelopeBytes: number;
}

export interface SearchOwner extends SearchReservation, SourcePricing {
  conditions: Condition[];
  warnings: WarningCode[];
}

// The first compact source and the truncation notice are common to any
// constrained delivery of evidence. Fund the remaining source records locally.
// Unfunded positions always carry the same limit error, independent of order.
export function reserveSearch({
  queries,
  provider,
  count,
  resultsPerQuery,
  unfunded,
}: {
  queries: string[];
  provider: SearchProviderName;
  count: number;
  resultsPerQuery: number;
  unfunded: SearchPayload['queries'][number]['error'];
}): SearchReservation[] {
  const result = { provider, items: [] };
  const common: SearchPlan = {
    sources: [record('s1')],
    truncated: true,
    partial: count < queries.length,
    payload: {
      queries: queries.map((query, i) =>
        i < count ? { query, result } : { query, error: unfunded }
      ),
    },
  };
  const initial = frame(common);
  const ranks = Array.from({ length: count }, (_, rank) => rank);
  const grants = ownerCapacities(common, ranks);
  return grants.map((take, rank) => ({
    take,
    rank,
    common,
    initial,
    otherDestinations: (count - 1) * resultsPerQuery,
    maxSources: count * resultsPerQuery,
    envelopeBytes:
      initial.bytes + Math.floor((effectiveLimits().envelopeBytes - initial.bytes) / count),
  }));
}

function admitSettled(
  base: SearchPlan,
  ranked: Candidate[],
  owners: (SearchOwner | undefined)[]
): Selection {
  const groups = base.payload.queries.map(() => [] as Candidate[]);
  for (const candidate of ranked) groups[candidate.link.group].push(candidate);
  const selected: Selection = new Map();
  // A single flagged or differently scanned source expands every owner's
  // record. Charge those records at admission, even for a clean group.
  const sources = [...new Set(ranked.map(c => c.link.source))];
  const reports = mandatory({ ...base, sources });
  const expanded = !('coverage' in security(reports));
  for (const [i, group] of groups.entries()) {
    const owner = owners[i];
    if (!owner) continue;
    const { take, common, initial, warnings, conditions, maxSources } = owner;
    // Charge each occurrence as though it alone introduced its notices.
    // The aggregate may deduplicate them, but that saving is never reissued.
    const entry = base.payload.queries[i];
    const withheld = conditions.includes('withheld');
    const local = {
      ...common,
      partial: common.partial || !!entry.error,
      conditions,
      withheldSources: withheld ? maxSources : 0,
    };
    const baseline = { query: entry.query, result: common.payload.queries[0].result };
    const entryCost = bothCopies(JSON.stringify(entry)) - bothCopies(JSON.stringify(baseline));
    const warning = warnings.length ? bothCopies(',"warnings":' + JSON.stringify(warnings)) : 0;
    const digits = withheld ? String(maxSources).length - 1 : 0;
    const current = frame(local);
    const overhead = current.wire - initial.wire + entryCost + warning + 2 * digits;
    if (!take('', 0, overhead) || !group.length) continue;

    // Rank zero owns the source slot in the common frame. Price every ID
    // at its possible width even if another provider returned fewer URLs.
    // Give the pricing placeholder a non-canonical ID so it cannot pick
    // up the findings of whichever URL was assigned s1.
    local.sources = owner.rank
      ? [{ ...common.sources[0], sourceId: 's0', coverage: reports[0].coverage }]
      : [];
    const priced = { ...local, inspection: base.inspection };
    const budget: OwnerBudget = {
      take,
      expanded,
      current,
      width: owner.width,
      envelopeBytes: owner.envelopeBytes - digits,
    };
    for (const [link, fields] of admit(priced, group, budget)) selected.set(link, fields);
  }
  return selected;
}

export function selectSearch(
  base: SearchPlan,
  candidates: SearchLink[],
  {
    omitted,
    minimal,
    withheld = [],
    owners,
  }: {
    omitted: boolean;
    minimal?: boolean;
    withheld?: Source[];
    owners?: (SearchOwner | undefined)[];
  }
): SearchPlan {
  const supplied = base.inspection;
  const finish = (plan: SearchPlan): SearchPlan => (supplied ? plan : bindProjection(plan));
  if (!base.inspection)
    base = { ...base, inspection: inspectSearch(candidates.filter(l => eligible(l.source))) };
  const links = candidates.filter(l => {
    if (!eligible(l.source)) return false;
    if (bound(l)) omitted = true;
    return URL.canParse(l.item.link);
  });
  const queries = base.payload.queries.map(q => q.query);
  const ranked = orderedFields(links, queries);
  const full: Selection = new Map();
  for (const { link, field, text } of ranked) {
    if (!full.has(link)) full.set(link, new Map());
    if (text) full.get(link)!.set(field, text);
  }
  const truncated = { ...base, truncated: true, withheldSources: withheld.length };
  // Provider fallbacks keep their grants even if every crawl failed.
  if (owners) {
    const selected = admitSettled(truncated, ranked, owners);
    const complete =
      !omitted &&
      selected.size === full.size &&
      ranked.every(({ link, field, text }) => !text || selected.get(link)?.get(field) === text);
    const result = project(complete ? base : truncated, selected);
    const plan = display(result, selected, links, { minimal, pricing: owners });
    // Expanding compact source records to report a denial is optional. It
    // must not compete with any owner's evidence or display allowance.
    if (withheld.length) {
      const all = { ...plan, sources: [...withheld, ...plan.sources] };
      if (fits(all)) return finish(all);
      plan.truncated = true;
      plan.withheldSources = withheld.length;
      appendWithheld(plan, withheld);
    }
    return finish(plan);
  }
  if (!omitted) {
    const result = project({ ...base, sources: [...base.sources, ...withheld] }, full);
    if (fits(result.plan)) return finish(display(result, full, links, { minimal }));
  }

  // With truncation now mandatory, pay for every successful source before
  // adding any denied records. The withheld condition survives omissions.
  const selected = admit({ ...truncated }, ranked);
  for (const { link, field } of ranked) {
    if (field !== 'title' || selected.has(link)) continue;
    selected.set(link, new Map());
    if (!fits(project(truncated, selected).plan)) selected.delete(link);
  }
  const result = project(truncated, selected);
  appendWithheld(result.plan, withheld);
  return finish(display(result, selected, links, { minimal }));
}

function appendWithheld(plan: Plan, withheld: Source[]) {
  for (const source of withheld) {
    plan.sources.push(source);
    if (!fits(plan)) plan.sources.pop();
  }
}

function display(
  { plan, items, headings }: ReturnType<typeof project>,
  selected: Selection,
  links: SearchLink[],
  { minimal, pricing }: { minimal?: boolean; pricing?: (SearchOwner | undefined)[] }
) {
  const query = (link: SearchLink) => plan.payload.queries[link.group].query;
  // Match offers to delivered references, including equal hits on copies
  // with crossed titles. An offer alone owns neither a path nor a label.
  const identity = (link: SearchLink, c: Reference) =>
    JSON.stringify([pricing ? link.group : query(link), link.item.link, c.id, c.text, c.score]);
  const paths = new Map<string, Omit<Heading, 'chunk'>[]>();
  for (const link of links)
    for (const c of link.item.inPageMatchingReferences?.relevantChunks ?? []) {
      if (!c.sectionPath) continue;
      const id = identity(link, c);
      const copies = paths.get(id) ?? [];
      copies.push({ original: c, link });
      paths.set(id, copies);
    }
  for (const copies of paths.values())
    copies.sort((a, b) => rank(a.original, b.original) || byCopy(a.link, b.link));

  const paid = new Set<SearchLink>();
  const used = new Set<Reference>();
  const headed = new Set<SearchLink>();
  // Price the entire display unit in both representations before committing
  // its owner. Further headings of the same copy share the paid label.
  function attach(item: Item, owner: SearchLink, chunk?: Reference, path?: string[]) {
    const grant = pricing?.[owner.group];
    const before = grant ? bothCopies(JSON.stringify(item)) : 0;
    let clipped = false;
    if (chunk && path) {
      chunk.sectionPath = boundedPath(path);
      clipped = chunk.sectionPath !== path;
    }
    const label = !minimal && !paid.has(owner);
    if (label) {
      for (const k of ['displayLink', 'formattedUrl'] as const) {
        const value = owner.display[k];
        if (value === undefined) continue;
        item[k] = boundedText(value, k);
        if (item[k] !== value) clipped = true;
      }
    }
    const fitsDisplay = () => {
      if (!grant) return fits(clipped ? { ...plan, truncated: true } : plan);
      const fields = [...(chunk?.sectionPath ?? [])];
      if (label) fields.push(item.displayLink ?? '', item.formattedUrl ?? '');
      const bytes = fields.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
      return grant.take(item.sourceId, bytes, bothCopies(JSON.stringify(item)) - before);
    };
    if (fitsDisplay()) {
      if (clipped) plan.truncated = true;
      return true;
    }
    if (chunk) delete chunk.sectionPath;
    if (label) {
      delete item.displayLink;
      delete item.formattedUrl;
    }
    return false;
  }

  // Each paid provider starts with its own fallback. When a matching hit
  // takes another provider's display, exchange the two destinations.
  const owners = new Map([...items.keys()].map(link => [link, link]));
  headings.sort(
    (a, b) =>
      rank(a.original, b.original, compare(query(a.link), query(b.link))) || byCopy(a.link, b.link)
  );
  for (const { chunk, original, link } of headings) {
    if (!original.sectionPath) continue;
    headed.add(link);
    const item = items.get(link)!;
    for (const candidate of paths.get(identity(link, original))!) {
      const owner = candidate.link;
      if (used.has(candidate.original)) continue;
      const current = owners.get(link)!;
      if (owner !== current && (paid.has(current) || paid.has(owner))) continue;
      if (!attach(item, owner, chunk, candidate.original.sectionPath)) continue;
      if (current !== owner) {
        for (const [other, fallback] of owners) if (fallback === owner) owners.set(other, current);
        owners.set(link, owner);
      }
      paid.add(owner);
      used.add(candidate.original);
      break;
    }
    if (!chunk.sectionPath && fits({ ...plan, truncated: true })) plan.truncated = true;
  }
  if (!minimal) {
    const best = (link: SearchLink) =>
      link.item.inPageMatchingReferences?.relevantChunks.find(c => selected.get(link)?.has(c)) ??
      link.item;
    const optional = [...items.keys()]
      .filter(link => !headed.has(link))
      .sort((a, b) => rank(best(a), best(b), compare(query(a), query(b))) || byLink(a, b));
    for (const link of optional) attach(items.get(link)!, owners.get(link)!);
  }
  // Identical paid providers occupy interchangeable slots. Canonicalize
  // those slots using only the references that actually made the wire.
  for (const { result } of plan.payload.queries) {
    if (!result || result.items.length < 2) continue;
    const slots = new Map<string, number[]>();
    result.items.forEach(
      (
        { inPageMatchingReferences: _refs, displayLink: _label, formattedUrl: _url, ...item },
        i
      ) => {
        const key = JSON.stringify(item);
        const indices = slots.get(key) ?? [];
        indices.push(i);
        slots.set(key, indices);
      }
    );
    for (const indices of slots.values()) {
      if (indices.length === 1) continue;
      const copies = indices
        .map(i => result.items[i])
        .sort((a, b) => {
          const left = a.inPageMatchingReferences?.relevantChunks;
          const right = b.inPageMatchingReferences?.relevantChunks;
          return (
            (left && right && byMandatoryHits(left, right)) ||
            rank(left?.[0] ?? a, right?.[0] ?? b) ||
            compare(JSON.stringify(a), JSON.stringify(b))
          );
        });
      indices.forEach((index, i) => {
        result.items[index] = copies[i];
      });
    }
  }
  return plan;
}
