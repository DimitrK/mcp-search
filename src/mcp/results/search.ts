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

// A reservation is possible if one real opening for each missing query
// fits alongside the actual winners. Try cheap openings first, backtracking
// when a shared source, framing or rounding makes a combination impossible.
function canComplete(base: SearchPlan, selected: Selection, groups: Candidate[][]) {
  const represented = new Set([...selected.keys()].map(link => link.group));
  const missing = groups.filter(group => !represented.has(group[0].link.group));
  const trial = new Map(selected);
  function visit(index: number): boolean {
    checkDeadline();
    if (!fits(project(base, trial).plan)) return false;
    if (index === missing.length) return true;
    for (const o of missing[index]) {
      trial.set(o.link, opening(o));
      if (visit(index + 1)) return true;
      trial.delete(o.link);
    }
    return false;
  }
  return visit(0);
}

// A plain one-byte provider field is already the smallest possible
// opening on that link in both evidence and serialized bytes. This only
// reduces equivalent feasibility probes, never the ranked offer list.
function openings(group: Candidate[]) {
  const cheapest = new Map<SearchLink, Candidate>();
  for (const o of group) {
    // One byte plus the two JSON quotes.
    if (o.id === undefined && Buffer.byteLength(JSON.stringify(first(o.text))) === 3)
      cheapest.set(o.link, o);
  }
  return group
    .filter(o => !cheapest.has(o.link) || cheapest.get(o.link) === o)
    .sort((a, b) => Buffer.byteLength(a.link.item.link) - Buffer.byteLength(b.link.item.link));
}

function preferenceOpenings(base: SearchPlan, groups: Candidate[][]) {
  if (groups.length < 2) return [];
  const empty: Selection = new Map();
  const choices = groups
    .map(openings)
    .filter(group => group.length && canComplete(base, empty, [group]))
    .sort((a, b) => a.length - b.length);
  return choices.length > 1 && canComplete(base, empty, choices) ? choices : [];
}

function preceding(
  ranked: Candidate[],
  index: number,
  { lengths, reserved }: ReturnType<typeof allocateOffers>
) {
  const held: Selection = new Map();
  for (const [i, o] of ranked.entries()) {
    // Earlier offers keep their measured prefixes. Other queries also
    // retain their share of the preference, even at a lower score.
    if (i >= index && o.link.group === ranked[index].link.group) continue;
    const size = (i < index ? lengths : reserved).get(o);
    if (!size) continue;
    if (!held.has(o.link)) held.set(o.link, new Map());
    held.get(o.link)!.set(o.field, o.text.slice(0, size));
  }
  return held;
}

// A tied provider can use a reference only if its opening fits with the
// higher-ranked prefixes and the link's own preceding fields. The reference
// order comes from the same complete ranking used for allocation.
function tieWinner(base: SearchPlan, held: Selection, links: Set<SearchLink>, refs: Candidate[]) {
  for (const o of refs) {
    const { link, field } = o;
    if (!links.has(link)) continue;
    checkDeadline();
    const fields = new Map(held.get(link));
    if (fields.has(field)) return link;
    if (rank(link.item, o) < 0) {
      const { title, snippet } = link.item;
      if (title.length + snippet.length > 4 * effectiveLimits().sourceTokens) continue;
      fields.set('title', title);
      fields.set('snippet', snippet);
    }
    fields.set(field, first(o.text));
    const trial = new Map(held);
    trial.set(link, fields);
    if (fits(project(base, trial).plan)) return link;
  }
  return undefined;
}

function allocateRanked(
  base: SearchPlan,
  links: SearchLink[],
  offers: Candidate[],
  selected: Selection
) {
  const ranked = offers
    .filter(o => o.text)
    .sort((a, b) => rank(a, b, a.link.group - b.link.group) || byLink(a.link, b.link));
  const groups = () => base.payload.queries.map((_, i) => ranked.filter(o => o.link.group === i));
  const choices = preferenceOpenings(base, groups());
  const sources = links.map(link => link.source);
  const allocate = () => {
    selected.clear();
    return allocateOffers(groups(), sources, preference =>
      preference && choices.length
        ? canComplete(base, selected, choices)
        : fits(project(base, selected).plan)
    );
  };

  // Measure actual prefixes first. Resolve tied providers in rank order,
  // remeasuring after a change so later ties also pay for earlier winners.
  let allocation = allocate();
  const refs = ranked.filter(o => o.id !== undefined);
  if (!refs.length) return allocation.lengths;
  for (let i = 0; i < ranked.length; i++) {
    const head = ranked[i];
    if (
      head.id !== undefined ||
      (i > 0 && ranked[i - 1].link === head.link && ranked[i - 1].id === undefined)
    )
      continue;
    let end = i + 1;
    while (
      end < ranked.length &&
      ranked[end].link.group === head.link.group &&
      !rank(head, ranked[end])
    )
      end++;
    const tied = ranked.slice(i, end);
    const pool = new Set(tied.map(o => o.link));
    if (pool.size < 2) continue;
    const held = preceding(ranked, i, allocation);
    const winner = tieWinner(base, held, pool, refs);
    if (!winner || winner === head.link) continue;
    ranked.splice(
      i,
      tied.length,
      ...tied.filter(o => o.link === winner),
      ...tied.filter(o => o.link !== winner)
    );
    allocation = allocate();
  }
  return allocation.lengths;
}

export function selectSearch(
  base: SearchPlan,
  candidates: SearchLink[],
  { omitted, minimal }: { omitted: boolean; minimal?: boolean }
) {
  const links = candidates.filter(l => eligible(l.source));
  const selected: Selection = new Map();
  const offers = offersFor(links, selected);
  const lengths = allocateRanked(base, links, offers, selected);
  // Only after filling evidence may an empty item report a URL, miss or error.
  const remaining = links
    .filter(link => !selected.has(link))
    .sort((a, b) => rank(a.item, b.item, a.group - b.group) || byLink(a, b));
  for (const link of remaining) {
    selected.set(link, new Map());
    if (!fits(project(base, selected).plan)) {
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
