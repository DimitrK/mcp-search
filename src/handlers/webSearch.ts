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
import { selectSearch, type SearchLink } from '../mcp/results/search';
import type { Item, SearchPayload, Condition } from '../mcp/results/contract';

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
        .forEach((raw, rank) => candidates.push({ raw, query, group, rank }));
    }
    const allFailed = payload.queries.every(q => q.error);
    const plan: Plan & { payload: SearchPayload } = {
      payload,
      sources: [],
      conditions,
      partial: payload.queries.some(q => q.error),
      ...(allFailed && { error: toToolError(null, { code: 'all_queries_failed' }) }),
    };
    const confidential = classification() === 'confidential';
    const makeRecord =
      confidential || input.enableSimilaritySearch === false ? providerRecord : record;
    const projected: SearchLink[] = [];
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
    for (const { raw, query, group, rank, url } of valid) {
      checkDeadline();
      const source = records.get(url)!;
      if (!eligible(source)) continue;
      const sourceId = source.sourceId;
      const score =
        typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : undefined;
      const item: Item = {
        sourceId,
        link: raw.link,
        title: raw.title,
        snippet: raw.snippet,
        // The implicit neutral score has one representation, including on aliases.
        ...(score !== undefined && score !== 0.5 && { score }),
      };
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
          const chunks = page.payload.queries[0].results.filter(chunk => chunk?.text);
          if (!chunks.length) item.outcome = 'no_relevant_content';
          else
            item.inPageMatchingReferences = {
              sourceId,
              lastCrawled: page.payload.lastCrawled,
              relevantChunks: chunks.map(({ score, ...c }) => ({
                ...c,
                sourceId,
                ...(score !== undefined && score !== 0.5 && { score }),
              })),
            };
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
      const display = {
        ...(typeof raw.displayLink === 'string' && { displayLink: raw.displayLink }),
        ...(typeof raw.formattedUrl === 'string' && { formattedUrl: raw.formattedUrl }),
      };
      projected.push({ source, item, group, display });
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
    const selected = selectSearch(plan, projected, { omitted, minimal: input.minimal });
    await context?.sendProgress(100, 100, 'completed');
    return publish(selected);
  });
}
