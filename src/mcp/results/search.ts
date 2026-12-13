import { allocateFields, type Offer } from './allocation';
import type { Item, SearchPayload, Source } from './contract';
import { eligible, type Plan } from './envelope';
import { bothCopies, fits, remainingTextBytes } from './publish';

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
type Heading = { chunk: Reference; path: string[]; link: SearchLink };

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function rank(a: Ranked, b: Ranked, queryOrder = 0) {
  const order = (b.score ?? 0.5) - (a.score ?? 0.5) || queryOrder;
  if (order) return order;
  if (a.id === undefined || b.id === undefined)
    return Number(a.id === undefined) - Number(b.id === undefined);
  return (
    a.id.length - b.id.length ||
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

// Identical provider text in one query has no intrinsic URL tie-breaker.
// Bind each admitted copy to a matching reference first, then to the
// canonical URL. Every projection pays for the actual resulting links.
function bindProviders(selection: Selection) {
  const result = new Map(selection);
  for (const [link, fields] of selection) {
    if (!fields.size || fields.has('title') || fields.has('snippet')) continue;
    const first = fields.keys().next().value;
    if (!first || typeof first === 'string' || (first.score ?? 0.5) >= (link.item.score ?? 0.5))
      continue;
    const { item, group } = link;
    for (const [same, copy] of result) {
      if (
        same.group !== group ||
        same.item.score !== item.score ||
        same.item.title !== item.title ||
        same.item.snippet !== item.snippet ||
        !copy.size ||
        [...copy.keys()].some(field => typeof field !== 'string')
      )
        continue;
      result.delete(same);
      result.set(link, new Map([...copy, ...fields]));
      break;
    }
  }
  return result;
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
    compare(a.item.link, b.item.link) ||
    compare(a.item.title, b.item.title) ||
    compare(a.item.snippet, b.item.snippet) ||
    rank(a.item, b.item) ||
    compare(JSON.stringify(a.display), JSON.stringify(b.display)) ||
    compare(linkContent(a), linkContent(b))
  );
}

function canonicalOrder(a: Candidate, b: Candidate) {
  return rank(a, b, a.link.group - b.link.group) || byLink(a.link, b.link);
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
        sectionPath: provider ? undefined : field.sectionPath,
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

// Only the variable reference containers compete for this wire allowance.
// The minimum item shape and any source common to every field in a query
// are structural costs. No URL, prefix or source tokens are assigned here.
function referenceAllowance(base: SearchPlan, groups: Candidate[][]) {
  const active = groups.filter(group => group.length);
  if (active.length < 2) return Infinity;
  const sources = new Set(base.sources);
  let bytes = 0;
  for (const group of active) {
    const choices = new Set(group.map(o => o.link));
    const common = group[0].link.source;
    if (group.every(o => o.link.source === common)) sources.add(common);
    let minimum = Infinity;
    for (const { item } of choices) {
      const { inPageMatchingReferences: _refs, ...rest } = item;
      minimum = Math.min(minimum, bothCopies(JSON.stringify({ ...rest, title: '', snippet: '' })));
    }
    bytes += minimum;
  }
  const available = remainingTextBytes({ ...base, sources: [...sources] }) - bytes;
  return available > 0 ? available : Infinity;
}

export function selectSearch(
  base: SearchPlan,
  candidates: SearchLink[],
  { omitted, minimal }: { omitted: boolean; minimal?: boolean }
) {
  const links = candidates.filter(l => eligible(l.source));
  const admitted: Selection = new Map();
  // Equal provider copies are indistinguishable. Generate title before
  // snippet for each copy, preserving multiplicity even for identical URLs.
  const ranked = offersFor(links, admitted).sort(canonicalOrder);
  const groups = base.payload.queries.map(() => [] as Candidate[]);
  for (const candidate of ranked) {
    if (candidate.text) groups[candidate.link.group].push(candidate);
  }
  const allowance = referenceAllowance(base, groups);
  const lengths = allocateFields(groups, () => {
    const { plan, items } = project(base, bindProviders(admitted));
    if (!fits(plan)) return false;
    if (allowance === Infinity) return true;
    let used = 0;
    for (const { inPageMatchingReferences: refs } of items.values()) {
      if (refs) used += bothCopies(',"inPageMatchingReferences":' + JSON.stringify(refs));
    }
    return used <= allowance;
  });
  const selected = bindProviders(admitted);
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
  const withheld = ranked.filter(o => (lengths.get(o) ?? 0) < o.text.length);
  plan.truncated = omitted || withheld.length > 0;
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
