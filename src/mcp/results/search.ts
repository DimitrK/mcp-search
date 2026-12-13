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
type Candidate = Evidence &
  Ranked & { link: SearchLink; field: Field; opening: number; additional: number };
type Heading = { chunk: Reference; original: Reference; link: SearchLink };

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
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
function project(base: SearchPlan, selection: Selection, headings?: Heading[]) {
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
        const { sectionPath, ...rest } = reference;
        const chunk: Reference = { ...rest, text };
        relevantChunks.push(chunk);
        if (sectionPath) {
          if (headings) headings.push({ chunk, original: reference, link });
          else chunk.sectionPath = sectionPath;
        }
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
  return { plan, items };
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

function canonicalOrder(a: Candidate, b: Candidate) {
  return rank(a, b, a.link.group - b.link.group) || byLink(a.link, b.link);
}

function offersFor(links: SearchLink[]): Candidate[] {
  return links.flatMap(link => {
    const { item } = link;
    const refs = item.inPageMatchingReferences;
    const fields: Field[] = [...(refs?.relevantChunks ?? []), 'title', 'snippet'];
    return fields.map((field): Candidate => {
      const provider = typeof field === 'string';
      let opening = 0,
        additional = 0;
      if (!provider) {
        const { sectionPath: _path, ...rest } = field;
        const chunk = { ...rest, text: '' };
        opening = bothCopies(
          ',"inPageMatchingReferences":' + JSON.stringify({ ...refs, relevantChunks: [chunk] })
        );
        additional = bothCopies(',' + JSON.stringify(chunk));
      }
      return {
        link,
        field,
        opening,
        additional,
        sourceId: item.sourceId,
        text: provider ? item[field] : field.text,
        score: (provider ? item.score : field.score) ?? 0.5,
        id: provider ? undefined : field.id,
        sectionPath: provider ? undefined : field.sectionPath,
      };
    });
  });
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
    if (chunk.sectionPath) {
      const path = boundedPath(chunk.sectionPath);
      if (path !== chunk.sectionPath) clipped = true;
      chunk.sectionPath = path;
    }
  }
  chunks.sort(rank);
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

function admit(base: SearchPlan, groups: Candidate[][]) {
  const selected: Selection = new Map();
  const take = capacity(base);
  const limits = effectiveLimits();
  let current = frame(base);
  const counts = groups.map(() => 0);
  const opened = new Set<SearchLink>();
  const costs = new Map<SearchLink, ReturnType<typeof itemCost>>();
  for (const group of groups)
    for (const { link } of group) {
      if (!costs.has(link)) costs.set(link, itemCost(link));
    }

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
    const price = cost.wire + (counts[group] ? 2 : 0) + next.wire - current.wire;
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
        [...selected.keys()].some(l => l !== copy && l.source === copy.source)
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

  // When each query has a single destination, its URL is common to
  // every choice. Admit those actual items together if they all fit.
  const active = groups.filter(group => group.length);
  if (active.length > 1 && active.every(group => group.every(o => o.link === group[0].link))) {
    const urls: Selection = new Map();
    for (const [first] of active) {
      const { link } = first;
      if (Buffer.byteLength(link.item.link) >= limits.sourceTokens * 4) continue;
      urls.set(link, new Map());
    }
    if (fits(project(base, urls).plan)) for (const link of urls.keys()) open(link, 0, 0);
  }
  partition(
    groups,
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
        wire += opened.has(link) ? candidate.additional : candidate.opening;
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
  { omitted, minimal }: { omitted: boolean; minimal?: boolean }
) {
  const links = candidates.filter(l => {
    if (!eligible(l.source)) return false;
    if (bound(l)) omitted = true;
    return URL.canParse(l.item.link);
  });
  const ranked = offersFor(links).sort(canonicalOrder);
  const groups = base.payload.queries.map(() => [] as Candidate[]);
  let selected: Selection = new Map();
  for (const { link, field, text } of ranked) {
    if (!selected.has(link)) selected.set(link, new Map());
    if (text) selected.get(link)!.set(field, text);
  }
  // Measure the exact complete result before charging a truncation notice.
  if (!omitted) {
    const result = project(base, selected);
    if (fits(result.plan)) return display(result, selected, links, minimal);
  }
  base.truncated = true;
  for (const candidate of ranked) if (candidate.text) groups[candidate.link.group].push(candidate);
  selected = admit({ ...base }, groups);
  // Only after filling evidence may an empty item report a URL, miss or error.
  for (const { link, field } of ranked) {
    if (field !== 'title' || selected.has(link)) continue;
    selected.set(link, new Map());
    if (!fits(project(base, selected, []).plan)) {
      selected.delete(link);
    }
  }
  const headings: Heading[] = [];
  const { plan, items } = project(base, selected, headings);
  headings.sort(
    (a, b) => rank(a.original, b.original, a.link.group - b.link.group) || byLink(a.link, b.link)
  );
  for (const { chunk, original } of headings) {
    chunk.sectionPath = original.sectionPath;
    if (!fits(plan)) {
      delete chunk.sectionPath;
    }
  }
  return display({ plan, items }, selected, links, minimal);
}

function display(
  { plan, items }: ReturnType<typeof project>,
  selected: Selection,
  links: SearchLink[],
  minimal?: boolean
) {
  if (!minimal) {
    const best = (link: SearchLink) =>
      link.item.inPageMatchingReferences?.relevantChunks.find(c => selected.get(link)?.has(c)) ??
      link.item;
    const optional = [...items.keys()].sort(
      (a, b) => rank(best(a), best(b), a.group - b.group) || byLink(a, b)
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
  return plan;
}
