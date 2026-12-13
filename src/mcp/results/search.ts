import { allocateFields, type Offer } from './allocation';
import type { Item, SearchPayload, Source } from './contract';
import { eligible, type Plan } from './envelope';
import { fits } from './publish';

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
type Candidate = Offer & Ranked & { link: SearchLink; field: Field };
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

// Render each trial from the selected prefixes alone. Aliases pay for every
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
        const chunk = { ...rest, text };
        relevantChunks.push(chunk);
        if (sectionPath) headings?.push({ chunk, original: reference, link });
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
    refs?.relevantChunks.map(c => JSON.stringify([c.id, c.text, c.score])).sort(),
  ]);
}

function byLink(a: SearchLink, b: SearchLink) {
  return (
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

// A provider tie has no distinct text to rank until a reference opens.
// Keep the title and snippet on that reference's own URL. If none opens,
// the standalone fields follow the last reference in the tie.
function tiedProviders(links: SearchLink[]) {
  const ties = new Map<string, SearchLink[]>();
  for (const link of links) {
    const { item, group } = link;
    const top = item.inPageMatchingReferences?.relevantChunks[0];
    if (!top || (item.score ?? 0.5) <= (top.score ?? 0.5)) continue;
    const key = JSON.stringify([group, item.score, item.title, item.snippet]);
    const copies = ties.get(key) ?? [];
    copies.push(link);
    ties.set(key, copies);
  }
  const fallback = new Map<SearchLink, number>();
  for (const copies of ties.values()) {
    if (copies.length < 2) continue;
    const last = Math.min(
      ...copies.map(l => l.item.inPageMatchingReferences!.relevantChunks.at(-1)!.score ?? 0.5)
    );
    for (const link of copies) fallback.set(link, last);
  }
  return fallback;
}

function offersFor(links: SearchLink[], selected: Selection): Candidate[] {
  const fallback = tiedProviders(links);
  return links.flatMap(link => {
    const { item } = link;
    const fields: Field[] = [
      ...(item.inPageMatchingReferences?.relevantChunks ?? []),
      'title',
      'snippet',
    ];
    return fields.map((field): Candidate => {
      const provider = typeof field === 'string';
      const leading = !provider && fallback.has(link);
      let openedLink = false;
      return {
        link,
        field,
        sourceId: item.sourceId,
        text: provider ? item[field] : field.text,
        score: (provider ? fallback.get(link) ?? item.score : field.score) ?? 0.5,
        id: provider ? undefined : field.id,
        get precedingBytes() {
          return leading && !selected.has(link)
            ? Buffer.byteLength(item.title) + Buffer.byteLength(item.snippet)
            : 0;
        },
        get skip() {
          const fields = selected.get(link);
          return (
            !!fields?.has(field) ||
            (field === 'snippet' && !!item.title && fields?.get('title') !== item.title)
          );
        },
        set(value: string) {
          if (value) {
            if (!selected.has(link)) {
              const fields = new Map<Field, string>();
              openedLink = true;
              if (leading) {
                fields.set('title', item.title);
                fields.set('snippet', item.snippet);
              }
              selected.set(link, fields);
            }
            selected.get(link)!.set(field, value);
          } else {
            if (openedLink) selected.delete(link);
            else selected.get(link)?.delete(field);
          }
        },
      };
    });
  });
}

export function selectSearch(
  base: SearchPlan,
  candidates: SearchLink[],
  { omitted, minimal }: { omitted: boolean; minimal?: boolean }
) {
  const links = candidates.filter(l => eligible(l.source));
  const selected: Selection = new Map();
  for (const { item } of links) item.inPageMatchingReferences?.relevantChunks.sort(rank);
  // Stable sorting keeps each provider’s title before its snippet.
  const ranked = offersFor(links, selected).sort(canonicalOrder);
  const groups = base.payload.queries.map(() => [] as Candidate[]);
  for (const candidate of ranked) {
    if (candidate.text) groups[candidate.link.group].push(candidate);
  }
  allocateFields(groups, () => project(base, selected).plan);
  // Only after filling evidence may an empty item report a URL, miss or error.
  for (const { link, field } of ranked) {
    if (field !== 'title' || selected.has(link)) continue;
    selected.set(link, new Map());
    if (!fits(project(base, selected).plan)) {
      selected.delete(link);
      omitted = true;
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
      omitted = true;
    }
  }
  const withheld = ranked.some(o => o.text && selected.get(o.link)?.get(o.field) !== o.text);
  plan.truncated = omitted || withheld;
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
      Object.assign(item, labels.get(key(link))!.shift());
      if (!fits(plan)) {
        delete item.displayLink;
        delete item.formattedUrl;
      }
    }
  }
  return plan;
}
