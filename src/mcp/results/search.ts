import { rankSearch, compare, type SearchKey } from './searchOrder';
import { effectiveLimits } from '../../core/security/budget';
import { boundedText, boundedPath } from './fields';
import { partition, type Field as Evidence } from './allocation';
import type { Item, SearchPayload, Source } from './contract';
import { eligible, envelope, type Plan } from './envelope';
import { bothCopies, capacity, fits } from './publish';

export interface SearchLink {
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

function rank(a: Ranked, b: Ranked, queryOrder = 0) {
  const order = (b.score ?? 0.5) - (a.score ?? 0.5) || queryOrder;
  if (order) return order;
  if (a.id === undefined || b.id === undefined)
    return Number(a.id === undefined) - Number(b.id === undefined);
  return (
    Buffer.byteLength(a.id) - Buffer.byteLength(b.id) ||
    compare(a.id, b.id) ||
    compare(a.text ?? '', b.text ?? '') ||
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
    if (item.outcome) conditions.push(item.outcome);
    if (item.retrieval?.semanticCoverage === 'partial')
      conditions.push('semantic_coverage_partial');
  }
  const plan = { ...base, payload: { queries }, sources: [...sources], conditions, partial };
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
    compare(linkContent(a), linkContent(b))
  );
}

function orderedFields(links: SearchLink[], queries: string[]): Candidate[] {
  const candidates = new Map<SearchKey, Candidate>();
  const occurrences = new Map<string, number>();
  for (const link of links) {
    const { item } = link;
    const { inPageMatchingReferences: refs, link: url, title, snippet, score } = item;
    const metadata = [item.sourceId, item.error, item.outcome, item.retrieval];
    const providerScore = score ?? 0.5;
    const fields: Field[] = [...(refs?.relevantChunks ?? []), 'title', 'snippet'];
    for (const field of fields) {
      const provider = typeof field === 'string';
      const text = provider ? item[field] : field.text;
      const key = {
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
      // Number interchangeable copies locally, so the first copy's
      // title and snippet stay together even on a duplicate URL.
      const identity = JSON.stringify(key);
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      candidates.set({ ...key, occurrence }, { link, field, text, sourceId: item.sourceId });
    }
  }
  return rankSearch([...candidates.keys()]).map(key => candidates.get(key)!);
}

function referenceCost(link: SearchLink, field: Reference, additional: boolean) {
  const { sectionPath: _path, ...rest } = field;
  const chunk = { ...rest, text: '' };
  return bothCopies(
    additional
      ? ',' + JSON.stringify(chunk)
      : ',"inPageMatchingReferences":' +
          JSON.stringify({ ...link.item.inPageMatchingReferences, relevantChunks: [chunk] })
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

function frame(plan: Plan) {
  const { result, bytes } = envelope(plan);
  return { bytes, wire: bothCopies(JSON.stringify(result)) };
}

function itemCost({ item }: SearchLink) {
  const { inPageMatchingReferences: _refs, ...rest } = item;
  const wire = bothCopies(JSON.stringify({ ...rest, title: '', snippet: '' }));
  const bytes = Buffer.byteLength(item.link);
  // Only fully paid, identical provider fields with the same item cost,
  // metadata and source ID width can share a place in the ranking.
  const key = JSON.stringify({ ...rest, link: bytes, sourceId: item.sourceId.length, wire });
  return { wire, bytes, key };
}

function admit(base: SearchPlan, ranked: Candidate[]) {
  const groups = base.payload.queries.map(() => [] as Candidate[]);
  for (const candidate of ranked) if (candidate.text) groups[candidate.link.group].push(candidate);
  const selected: Selection = new Map();
  const limits = effectiveLimits();
  let current = frame(base);
  const counts = groups.map(() => 0);
  const opened = new Set<SearchLink>();
  const costs = new Map<SearchLink, ReturnType<typeof itemCost>>();
  for (const group of groups)
    for (const { link } of group) {
      if (!costs.has(link)) costs.set(link, itemCost(link));
    }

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
  const take = capacity(base, reservedWire);

  function open(link: SearchLink, bytes: number, wire: number) {
    const { item, group } = link;
    if (selected.has(link)) return take(item.sourceId, bytes, wire);
    const conditions = [...(base.conditions ?? [])];
    if (item.outcome) conditions.push(item.outcome);
    if (item.retrieval?.semanticCoverage === 'partial')
      conditions.push('semantic_coverage_partial');
    const sources = [...new Set([...base.sources, link.source])];
    const partial = base.partial || !!item.error;
    const next = frame({ ...base, sources, conditions, partial });
    const cost = costs.get(link)!;
    const price = reserve.has(link)
      ? cost.wire - reserve.get(link)!
      : cost.wire + (counts[group] ? 2 : 0) + next.wire - current.wire;
    if (next.bytes > limits.envelopeBytes || !take(item.sourceId, bytes + cost.bytes, wire + price))
      return false;
    current = next;
    counts[group]++;
    Object.assign(base, { sources, conditions, partial });
    selected.set(link, new Map());
    return true;
  }

  // An admitted provider copy with no reference can represent either
  // of two indistinguishable, equally priced occurrences. Resolve that
  // choice only on successful reference admission. Never reprice a URL,
  // move a shared source, or transfer an incomplete provider field.
  function useCopy(link: SearchLink, bytes: number, wire: number) {
    const { item, group } = link;
    if (selected.has(link)) return false;
    for (const [copy, fields] of selected) {
      if (copy.group !== group || opened.has(copy) || costs.get(copy)!.key !== costs.get(link)!.key)
        continue;
      if (
        !fields.size ||
        (fields.get('title') ?? '') !== item.title ||
        (fields.get('snippet') ?? '') !== item.snippet ||
        (copy.source !== link.source &&
          [...selected.keys()].some(l => l !== copy && l.source === copy.source))
      )
        continue;
      if (!take(item.sourceId, bytes, wire, copy.item.sourceId)) return false;
      base.sources = base.sources.map(s => (s === copy.source ? link.source : s));
      selected.delete(copy);
      selected.set(link, fields);
      return true;
    }
    return false;
  }

  partition(
    groups,
    new Map(ranked.map((candidate, i) => [candidate, i])),
    (candidate, bytes, wire, first) => {
      const { link, field, sourceId } = candidate;
      if (!first) return take(sourceId, bytes, wire);
      if (
        field === 'snippet' &&
        link.item.title &&
        selected.get(link)?.get('title') !== link.item.title
      )
        return false;
      if (typeof field !== 'string') {
        wire += referenceCost(link, field, opened.has(link));
      }
      if (!open(link, bytes, wire) && (typeof field === 'string' || !useCopy(link, bytes, wire)))
        return false;
      if (typeof field !== 'string') opened.add(link);
      return true;
    },
    ({ link, field }, value) => selected.get(link)!.set(field, value)
  );
  return selected;
}

export function selectSearch(
  base: SearchPlan,
  candidates: SearchLink[],
  { omitted, minimal, withheld = [] }: { omitted: boolean; minimal?: boolean; withheld?: Source[] }
) {
  const links = candidates.filter(l => {
    if (!eligible(l.source)) return false;
    if (bound(l)) omitted = true;
    return URL.canParse(l.item.link);
  });
  const queries = base.payload.queries.map(q => q.query);
  const ranked = orderedFields(links, queries);
  // Output order for equal duplicate references is purely presentational.
  for (const link of links) link.item.inPageMatchingReferences?.relevantChunks.sort(rank);
  const full: Selection = new Map();
  for (const { link, field, text } of ranked) {
    if (!full.has(link)) full.set(link, new Map());
    if (text) full.get(link)!.set(field, text);
  }
  if (!omitted) {
    const result = project({ ...base, sources: [...base.sources, ...withheld] }, full);
    if (fits(result.plan)) return display(result, full, links, minimal);
  }

  // With truncation now mandatory, pay for every successful source before
  // adding any denied records. The withheld condition survives omissions.
  const truncated = { ...base, truncated: true, withheldSources: withheld.length };
  const selected = admit({ ...truncated }, ranked);
  for (const { link, field } of ranked) {
    if (field !== 'title' || selected.has(link)) continue;
    selected.set(link, new Map());
    if (!fits(project(truncated, selected).plan)) selected.delete(link);
  }
  const result = project(truncated, selected);
  for (const source of withheld) {
    result.plan.sources.push(source);
    if (!fits(result.plan)) result.plan.sources.pop();
  }
  return display(result, selected, links, minimal);
}

function display(
  { plan, items, headings }: ReturnType<typeof project>,
  selected: Selection,
  links: SearchLink[],
  minimal?: boolean
) {
  const query = (link: SearchLink) => plan.payload.queries[link.group].query;
  // Resolve paths only for already delivered reference identities. Duplicate
  // copies may have crossed titles, so choose the path before the label.
  const identity = (link: SearchLink, c: Reference) =>
    JSON.stringify([query(link), link.item.link, c.id, c.text, c.score]);
  const paths = new Map<string, Reference[]>();
  for (const link of links)
    for (const c of link.item.inPageMatchingReferences?.relevantChunks ?? []) {
      const id = identity(link, c);
      const copies = paths.get(id) ?? [];
      copies.push(c);
      paths.set(id, copies);
    }
  for (const copies of paths.values()) copies.sort((a, b) => rank(a, b));
  headings.sort(
    (a, b) =>
      rank(a.original, b.original, compare(query(a.link), query(b.link))) || byLink(a.link, b.link)
  );
  for (const { chunk, original, link } of headings) {
    const path = paths.get(identity(link, original))!.shift()!.sectionPath;
    if (!path) continue;
    chunk.sectionPath = boundedPath(path);
    if (!fits(plan)) {
      delete chunk.sectionPath;
      if (fits({ ...plan, truncated: true })) plan.truncated = true;
    } else if (chunk.sectionPath !== path && fits({ ...plan, truncated: true }))
      plan.truncated = true;
  }
  if (!minimal) {
    const best = (link: SearchLink) =>
      link.item.inPageMatchingReferences?.relevantChunks.find(c => selected.get(link)?.has(c)) ??
      link.item;
    const optional = [...items.keys()].sort(
      (a, b) => rank(best(a), best(b), compare(query(a), query(b))) || byLink(a, b)
    );
    // Only now are labels observable. Identical evidence copies have a
    // canonical display order, even if only one copy made it onto the wire.
    const labels = new Map<string, SearchLink['display'][]>();
    const key = (l: SearchLink) => JSON.stringify([l.group, linkContent(l)]);
    for (const l of links) {
      const id = key(l);
      const copies = labels.get(id) ?? [];
      copies.push(l.display);
      labels.set(id, copies);
    }
    for (const copies of labels.values())
      copies.sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
    for (const link of optional) {
      const item = items.get(link)!;
      const label = labels.get(key(link))!.shift()!;
      let clipped = false;
      for (const k of ['displayLink', 'formattedUrl'] as const) {
        const value = label[k];
        if (value === undefined) continue;
        item[k] = boundedText(value, k);
        if (item[k] !== value) clipped = true;
      }
      if (!fits(plan) || (clipped && !fits({ ...plan, truncated: true }))) {
        delete item.displayLink;
        delete item.formattedUrl;
      } else if (clipped) plan.truncated = true;
    }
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
        .sort(
          (a, b) =>
            rank(
              a.inPageMatchingReferences?.relevantChunks[0] ?? a,
              b.inPageMatchingReferences?.relevantChunks[0] ?? b
            ) || compare(JSON.stringify(a), JSON.stringify(b))
        );
      indices.forEach((index, i) => {
        result.items[index] = copies[i];
      });
    }
  }
  return plan;
}
