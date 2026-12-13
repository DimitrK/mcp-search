import { checkDeadline, effectiveLimits } from '../../core/security/budget';
import { allocateOffers, type Offer } from './allocation';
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
type Ranked = { score?: number; id?: string };
type Candidate = Offer & { link: SearchLink; field: Field; id?: string };
type Heading = { chunk: Reference; path: string[]; link: SearchLink };

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function rank(a: Ranked, b: Ranked, queryOrder = 0) {
  const order = (b.score ?? 0.5) - (a.score ?? 0.5) || queryOrder;
  if (order) return order;
  if (a.id === undefined || b.id === undefined)
    return Number(a.id === undefined) - Number(b.id === undefined);
  return a.id.length - b.id.length || compare(a.id, b.id);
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
        if (sectionPath) headings?.push({ chunk, path: sectionPath, link });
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

function first(text: string) {
  return String.fromCodePoint(text.codePointAt(0)!);
}

// Higher-scoring provider fields are paid before the first reference can
// distinguish tied providers. Include the real framing and first code point.
function tieReference(base: SearchPlan, link: SearchLink) {
  const { item } = link;
  const refs = item.inPageMatchingReferences?.relevantChunks ?? [];
  const fields = new Map<Field, string>();
  for (const ref of [...refs].sort(rank)) {
    if (!ref.text) continue;
    if (rank(item, ref) < 0) {
      if (item.title.length + item.snippet.length > 4 * effectiveLimits().sourceTokens) break;
      fields.set('title', item.title);
      fields.set('snippet', item.snippet);
    }
    fields.set(ref, first(ref.text));
    if (fits(project(base, new Map([[link, fields]])).plan)) return ref;
    fields.delete(ref);
  }
  return undefined;
}

function byLink(a: SearchLink, b: SearchLink) {
  return (
    compare(a.item.link, b.item.link) ||
    compare(a.item.title, b.item.title) ||
    compare(a.item.snippet, b.item.snippet) ||
    rank(a.item, b.item) ||
    compare(JSON.stringify(a.display), JSON.stringify(b.display))
  );
}

function offersFor(links: SearchLink[], selected: Selection): Candidate[] {
  return links.flatMap(link => {
    const { item } = link;
    const fields: Field[] = [
      ...(item.inPageMatchingReferences?.relevantChunks ?? []),
      'title',
      'snippet',
    ];
    return fields.map((field): Candidate => {
      const provider = typeof field === 'string';
      return {
        link,
        field,
        sourceId: item.sourceId,
        text: provider ? item[field] : field.text,
        score: (provider ? item.score : field.score) ?? 0.5,
        id: provider ? undefined : field.id,
        searchField: provider ? 'provider' : 'chunk',
        set(value: string) {
          if (value) {
            if (!selected.has(link)) selected.set(link, new Map());
            selected.get(link)!.set(field, value);
          } else {
            const fields = selected.get(link);
            fields?.delete(field);
            if (!fields?.size) selected.delete(link);
          }
        },
      };
    });
  });
}
function opening(o: Candidate) {
  return new Map([[o.field, first(o.text)]]);
}

function affordableOffers(base: SearchPlan, offers: Candidate[]) {
  const ranked = offers.filter(o => {
    checkDeadline();
    return o.text && fits(project(base, new Map([[o.link, opening(o)]])).plan);
  });
  const links = new Set(ranked.map(o => o.link));
  const tie = new Map([...links].map(link => [link, tieReference(base, link)]));
  return ranked.sort((a, b) => {
    const order = rank(a, b, a.link.group - b.link.group);
    if (order) return order;
    if (a.id === undefined) {
      const left = tie.get(a.link),
        right = tie.get(b.link);
      const refOrder = left && right ? rank(left, right) : Number(!!right) - Number(!!left);
      if (refOrder) return refOrder;
    }
    return byLink(a.link, b.link);
  });
}

// At the first shared byte protect only a real, affordable fallback.
// Never preassign a contested source to one of its possible queries.
function preferenceOpenings(groups: Candidate[][]) {
  if (groups.length < 2) return [];
  const shared = new Set<string>();
  const owners = new Map<string, number>();
  for (const {
    link: { group },
    sourceId,
  } of groups.flat()) {
    if (owners.has(sourceId) && owners.get(sourceId) !== group) shared.add(sourceId);
    owners.set(sourceId, group);
  }
  const minima: Candidate[] = [];
  for (const group of groups) {
    const choices = group
      .filter(o => !shared.has(o.sourceId))
      .sort(
        (a, b) =>
          Buffer.byteLength(a.link.item.link) - Buffer.byteLength(b.link.item.link) ||
          Number(a.id !== undefined) - Number(b.id !== undefined)
      );
    if (choices.length) minima.push(choices[0]);
  }
  return minima;
}

export function selectSearch(
  base: SearchPlan,
  candidates: SearchLink[],
  { omitted, minimal }: { omitted: boolean; minimal?: boolean }
) {
  const links = candidates.filter(l => eligible(l.source));
  const selected: Selection = new Map();
  const offers = offersFor(links, selected);
  const ranked = affordableOffers(base, offers);
  const groups = base.payload.queries.map((_, i) => ranked.filter(o => o.link.group === i));
  const minima = preferenceOpenings(groups);
  const accepts = (preference: boolean) => {
    const trial = new Map(selected);
    if (preference) {
      const represented = new Set([...selected.keys()].map(link => link.group));
      for (const o of minima) {
        if (!represented.has(o.link.group)) trial.set(o.link, opening(o));
      }
    }
    return fits(project(base, trial).plan);
  };
  if (minima.length < 2 || !accepts(true)) minima.length = 0;
  const lengths = allocateOffers(
    groups,
    links.map(l => l.source),
    accepts
  );
  // Only after filling evidence may an empty item report a URL, miss or error.
  const remaining = links
    .filter(link => !selected.has(link))
    .sort((a, b) => rank(a.item, b.item, a.group - b.group) || byLink(a, b));
  for (const link of remaining) {
    selected.set(link, new Map());
    if (!accepts(false)) {
      selected.delete(link);
      omitted = true;
    }
  }
  const headings: Heading[] = [];
  const { plan, items } = project(base, selected, headings);
  const best = new Map<SearchLink, Ranked>();
  for (const [link, item] of items) {
    const chunks = item.inPageMatchingReferences?.relevantChunks ?? [];
    const winner = chunks.reduce<Reference | undefined>(
      (top, c) => (!top || rank(c, top) < 0 ? c : top),
      undefined
    );
    best.set(link, winner ?? item);
    chunks.sort(rank);
  }
  headings.sort(
    (a, b) => rank(a.chunk, b.chunk, a.link.group - b.link.group) || byLink(a.link, b.link)
  );
  for (const { chunk, path } of headings) {
    chunk.sectionPath = path;
    if (!fits(plan)) {
      delete chunk.sectionPath;
      omitted = true;
    }
  }
  plan.truncated = omitted || offers.some(o => (lengths.get(o) ?? 0) < o.text.length);
  if (!minimal) {
    const optional = [...items.keys()].sort(
      (a, b) => rank(best.get(a)!, best.get(b)!, a.group - b.group) || byLink(a, b)
    );
    for (const link of optional) {
      const item = items.get(link)!;
      Object.assign(item, link.display);
      if (!fits(plan)) {
        delete item.displayLink;
        delete item.formattedUrl;
      }
    }
  }
  return plan;
}
