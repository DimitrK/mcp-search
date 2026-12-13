import type pino from 'pino';
import { scope, checkDeadline } from '../core/security/budget';
import { flows } from '../core/security/policy';
import { SearchInput, ReadFromPageInput } from '../mcp/schemas';
import { getEnvironment } from '../config/environment';
import { isHttpUrl, normalizeUrl } from '../utils/urlValidator';
import { generateCorrelationId } from '../utils/logger';
import { loadPage } from './readFromPage';
import type { HandlerContext } from '../mcp/mcpServer';
import { createSearchProviderFromEnvironment } from '../core/search/searchProviderFactory';
import { minimalToolError, toToolError, toolErrorCodes, type ToolError } from '../core/errors';
import type { SearchQueryResult, SearchResultItem } from '../core/search/searchProvider';
import { sourceUnavailable, denied, runTool, failure, publish, fits } from '../mcp/results/publish';
import {
  record,
  providerRecord,
  classification,
  eligible,
  type Plan,
} from '../mcp/results/envelope';
import { allocate, type Offer } from '../mcp/results/allocation';
import type { Item, SearchPayload, Condition, Source } from '../mcp/results/contract';

function safeError(error: ToolError, minimal?: boolean) {
  const code = toolErrorCodes.includes(error.code) ? error.code : 'internal_error';
  const clean = toToolError(null, { code, status: error.status, retryAfterMs: error.retryAfterMs });
  return minimal ? minimalToolError(clean) : clean;
}
interface Candidate {
  raw: SearchResultItem;
  query: string;
  group: number;
  rank: number;
  items: Item[];
}

type SearchOffer = Offer & { id?: string };
type Ranked = { score?: number; id?: string };

// The allocator merges sorted query streams by score and query position.
function compareRanked(a: Ranked, b: Ranked, queryOrder = 0) {
  const order = (b.score ?? 0.5) - (a.score ?? 0.5) || queryOrder;
  if (order) return order;
  // Provider fields follow tied references and retain title before snippet.
  if (a.id === undefined || b.id === undefined)
    return Number(a.id === undefined) - Number(b.id === undefined);
  return a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export async function handleWebSearch(
  args: unknown,
  logger: pino.Logger,
  context?: HandlerContext
) {
  const input = SearchInput.parse(args);
  return runTool(async () => {
    const { budget } = scope();
    budget.queries(input.query);
    if (!flows().search) return failure(null, { code: 'disclosure_denied' });
    const queries = Array.isArray(input.query) ? input.query : [input.query];
    const log = logger.child({ correlationId: generateCorrelationId() });
    const provider = createSearchProviderFromEnvironment(getEnvironment(), log);
    await context?.sendProgress(0, 100, 'search_started');
    let remaining: SearchQueryResult[];
    try {
      const response = await provider.search(input.query, {
        resultsPerQuery: input.resultsPerQuery,
        topic: input.topic,
        searchDepth: input.searchDepth,
        timeRange: input.timeRange,
      });
      remaining = [...response.queries];
    } catch (cause) {
      remaining = queries.map(query => ({ query, error: toToolError(cause) }));
    }
    const conditions: Condition[] = [];
    const reportFailure = (error: Pick<ToolError, 'code'>) => {
      if (denied(error.code)) conditions.push('withheld');
      else if (sourceUnavailable(error.code)) conditions.push('source_unavailable');
    };
    const payload: SearchPayload = { queries: [] };
    const candidates: Candidate[] = [];
    for (const [group, query] of queries.entries()) {
      const index = remaining.findIndex(entry => entry.query === query);
      const entry = index < 0 ? undefined : remaining.splice(index, 1)[0];
      if (entry?.error || !entry?.result) {
        const error = safeError(entry?.error ?? toToolError(undefined), input.minimal);
        reportFailure(error);
        payload.queries.push({ query, error });
        continue;
      }
      const items: Item[] = [];
      const results = entry.result.items ?? [];
      payload.queries.push({
        query,
        result: { provider: provider.name, items },
        ...(!results.length && { outcome: 'no_relevant_content' }),
      });
      if (!results.length) conditions.push('no_relevant_content');
      results
        .slice(0, input.resultsPerQuery)
        .forEach((raw, rank) => candidates.push({ raw, query, group, rank, items }));
    }
    const allFailed = payload.queries.every(q => q.error);
    const plan: Plan = {
      payload,
      sources: [],
      conditions,
      truncated: true,
      partial: payload.queries.some(q => q.error),
      ...(allFailed && { error: toToolError(null, { code: 'all_queries_failed' }) }),
    };
    const confidential = classification() === 'confidential';
    const makeRecord =
      confidential || input.enableSimilaritySearch === false ? providerRecord : record;
    const projected: {
      source: Source;
      items: Item[];
      item: Item;
      offers: SearchOffer[];
      group: number;
      display: Pick<Item, 'displayLink' | 'formattedUrl'>;
    }[] = [];
    type Reference = NonNullable<Item['inPageMatchingReferences']>['relevantChunks'][number];
    const headings: { chunk: Reference; path: string[]; group: number }[] = [];
    let omitted = false;
    const valid: (Candidate & { url: string })[] = [];
    for (const candidate of candidates.sort((a, b) => a.rank - b.rank)) {
      checkDeadline();
      const { raw } = candidate;
      if (
        typeof raw.link !== 'string' ||
        !isHttpUrl(raw.link) ||
        typeof raw.title !== 'string' ||
        typeof raw.snippet !== 'string'
      ) {
        conditions.push('source_unavailable');
        omitted = true;
        continue;
      }
      valid.push({ ...candidate, url: normalizeUrl(raw.link) });
    }
    // Keep source IDs stable under link reversal without changing fetch order.
    const urls = [...new Set(valid.map(c => c.url))].sort();
    const records = new Map(urls.map((url, i) => [url, makeRecord('s' + (i + 1))]));
    for (const { raw, query, group, rank, items, url } of valid) {
      checkDeadline();
      const source = records.get(url)!;
      if (!eligible(source)) continue;
      const sourceId = source.sourceId;
      const score =
        typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : undefined;
      const item: Item = {
        sourceId,
        link: raw.link,
        title: '',
        snippet: '',
        ...(score !== undefined && { score }),
      };
      const offers: SearchOffer[] = [];
      const offer = (text: string, set: (v: string) => void, chunk?: Reference) =>
        offers.push({
          sourceId,
          text,
          set,
          score: (chunk ? chunk.score : score) ?? 0.5,
          searchField: chunk ? 'chunk' : 'provider',
          id: chunk?.id,
        });
      const enrich = query.trim() && rank < 3 && input.enableSimilaritySearch !== false;
      if (enrich && confidential) {
        item.error = safeError(toToolError(null, { code: 'disclosure_denied' }), input.minimal);
        conditions.push('withheld');
      } else if (enrich) {
        try {
          await context?.sendProgress(20 + rank * 20, 100, 'page_fetch');
          const page = await loadPage(
            ReadFromPageInput.parse({ url, query, maxResults: 30, includeMetadata: false }),
            log
          );
          if ('matches' in page) throw new Error('unexpected_literal');
          item.retrieval = page.retrieval;
          const chunks = [...page.payload.queries[0].results].sort(compareRanked);
          if (!chunks.length) item.outcome = 'no_relevant_content';
          const refs: NonNullable<Item['inPageMatchingReferences']> = {
            sourceId,
            lastCrawled: page.payload.lastCrawled,
            relevantChunks: [],
          };
          for (const c of chunks) {
            const { sectionPath, ...fields } = c;
            const chunk: Reference = { ...fields, sourceId, text: '' };
            if (sectionPath) headings.push({ chunk, path: sectionPath, group });
            offer(
              c.text,
              v => {
                if (v && !chunk.text) refs.relevantChunks.push(chunk);
                if (!v && chunk.text)
                  refs.relevantChunks.splice(refs.relevantChunks.indexOf(chunk), 1);
                chunk.text = v;
                if (refs.relevantChunks.length) item.inPageMatchingReferences = refs;
                else delete item.inPageMatchingReferences;
              },
              chunk
            );
          }
        } catch (cause) {
          const error = toToolError(cause);
          if (denied(error.code)) {
            conditions.push('withheld');
            Object.assign(source, record(sourceId, error.code));
          } else {
            item.error = safeError(error, input.minimal);
            reportFailure(error);
          }
        }
      }
      offer(raw.title, v => (item.title = v));
      offer(raw.snippet, v => (item.snippet = v));
      const display = {
        ...(typeof raw.displayLink === 'string' && { displayLink: raw.displayLink }),
        ...(typeof raw.formattedUrl === 'string' && { formattedUrl: raw.formattedUrl }),
      };
      projected.push({ source, item, items, group, offers, display });
    }
    // Complete all eligibility checks before allocation. A later denial also
    // removes earlier occurrences of the same normalized source.
    for (const source of records.values()) {
      if (eligible(source)) continue;
      plan.sources.push(source);
      if (!fits(plan)) {
        plan.sources.pop();
        omitted = true;
      }
    }
    // Trial prefixes pay for the link, its source and its coverage on first use.
    // The allocator unwinds trials in reverse order, including failed openings.
    const attach = ({ item, source, items }: (typeof projected)[number]) => {
      const fresh = !plan.sources.includes(source);
      if (fresh) plan.sources.push(source);
      items.push(item);
      // A discarded or subsequently denied source cannot assert a search
      // miss or report partial coverage without its associated method counts.
      const priorConditions = conditions.length;
      const priorPartial = plan.partial;
      if (item.error) plan.partial = true;
      if (item.outcome) conditions.push(item.outcome);
      if (item.retrieval?.semanticCoverage === 'partial')
        conditions.push('semantic_coverage_partial');
      return () => {
        items.pop();
        conditions.length = priorConditions;
        plan.partial = priorPartial;
        if (fresh) plan.sources.pop();
      };
    };
    const links = projected.filter(link => eligible(link.source));
    const ranked = links.flatMap(link => {
      const { item, offers, group } = link;
      let detach: (() => void) | undefined;
      return offers.map(offer => ({
        ...offer,
        group,
        link,
        set(value: string) {
          if (value && !detach) detach = attach(link);
          offer.set(value);
          if (!item.title && !item.snippet && !item.inPageMatchingReferences) {
            detach?.();
            detach = undefined;
          }
        },
      }));
    });
    ranked.sort((a, b) => {
      const order = compareRanked(a, b, a.group - b.group);
      // Only tied provider fields need the page's best reference for ordering.
      if (order || a.id !== undefined) return order;
      return compareRanked(a.link.offers[0], b.link.offers[0]);
    });
    const rankedLinks = [...new Set(ranked.map(offer => offer.link))];
    // Partition the full ranking only for the shared per-query preference.
    const groups = queries.map((_, i) => ranked.filter(offer => offer.group === i));
    // At a zero-byte shared boundary, price room for the other queries too.
    // These empty items exist only for the fit check. Any winning offer pays
    // its own actual cost and can come from any link in the query.
    const probes = queries.flatMap((_, i) =>
      rankedLinks
        .filter(link => link.group === i)
        .sort((a, b) => Buffer.byteLength(a.item.link) - Buffer.byteLength(b.item.link))
        .slice(0, 1)
    );
    const fitsPreference = () => {
      const undo = probes.filter(link => !link.items.length).map(attach);
      const ok = fits(plan);
      for (const detach of undo.reverse()) detach();
      return ok;
    };
    const lengths = allocate(plan, groups, {
      sources: [...records.values()],
      fitsPreference: probes.length > 1 && fitsPreference() ? fitsPreference : undefined,
    });
    // Empty provider results can still carry a URL, a miss or an error.
    for (const link of rankedLinks) {
      if (link.items.includes(link.item)) continue;
      const detach = attach(link);
      if (!fits(plan)) {
        detach();
        omitted = true;
      }
    }
    // Keep the truncation notice reserved until all optional paths have been tried.
    headings.sort((a, b) => compareRanked(a.chunk, b.chunk, a.group - b.group));
    for (const { chunk, path } of headings) {
      if (!chunk.text) continue;
      chunk.sectionPath = path;
      if (!fits(plan)) {
        delete chunk.sectionPath;
        omitted = true;
      }
    }
    plan.truncated = omitted || ranked.some(o => (lengths.get(o) ?? 0) < o.text.length);
    // Display labels are optional and must never displace evidence.
    const optional = input.minimal ? [] : links.filter(link => link.items.includes(link.item));
    const best = (item: Item) => item.inPageMatchingReferences?.relevantChunks[0] ?? item;
    optional.sort((a, b) => compareRanked(best(a.item), best(b.item), a.group - b.group));
    for (const { item, display } of optional) {
      Object.assign(item, display);
      if (!fits(plan)) {
        delete item.displayLink;
        delete item.formattedUrl;
      }
    }
    await context?.sendProgress(100, 100, 'completed');
    return publish(plan);
  });
}
