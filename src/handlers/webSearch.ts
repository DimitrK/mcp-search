import { inspectOutbound } from '../core/security/outbound/inspector';
import { bindProjection, extractions, inspectSearch } from '../core/security/inbound/coverage';
import { textBytes } from '../core/content/textBytes';
import { deliverEvidence } from '../core/similarity/evidence';

import type pino from 'pino';
import { scope, checkDeadline, settleQueryBatch } from '../core/security/budget';
import { flows, snapshotAdmissions } from '../core/security/policy';
import { SearchInput, ReadFromPageInput } from '../mcp/schemas';
import { getEnvironment } from '../config/environment';
import { isHttpUrl, normalizeUrl } from '../utils/urlValidator';
import { generateCorrelationId } from '../utils/logger';
import { loadPage } from './readFromPage';
import type { HandlerContext } from '../mcp/mcpServer';
import { createSearchProviderFromEnvironment } from '../core/search/searchProviderFactory';
import {
  minimalToolError,
  toToolError,
  toolErrorCodes,
  type ToolError,
  type WarningCode,
} from '../core/errors';
import type { SearchResultItem } from '../core/search/searchProvider';
import { sourceUnavailable, denied, runTool, failure, publish } from '../mcp/results/publish';
import {
  record,
  providerRecord,
  classification,
  eligible,
  type Plan,
} from '../mcp/results/envelope';
import {
  pricedSourceId,
  reserveSearch,
  selectSearch,
  type SearchLink,
  type SearchOwner,
} from '../mcp/results/search';
import type { Item, SearchPayload, Condition } from '../mcp/results/contract';

function safeError(
  error: Pick<ToolError, 'code' | 'status' | 'retryAfterMs'>,
  { minimal }: { minimal?: boolean }
): NonNullable<Item['error']> {
  const code = toolErrorCodes.includes(error.code) ? error.code : 'internal_error';
  const clean = toToolError(null, { code, status: error.status, retryAfterMs: error.retryAfterMs });
  return minimal ? minimalToolError(clean) : clean;
}
interface Candidate {
  url: string;
  raw: SearchResultItem;
  page?: Awaited<ReturnType<typeof loadPage>>;
  error?: ToolError;
}

export async function handleWebSearch(
  args: unknown,
  logger: pino.Logger,
  context?: HandlerContext
) {
  const input = SearchInput.parse(args);
  return runTool(async () => {
    const { budget } = scope();
    budget.validateQueryShape(input.query);
    if (!flows().search) return failure(null, { code: 'disclosure_denied' });
    const queries = Array.isArray(input.query) ? input.query : [input.query];
    const log = logger.child({ correlationId: generateCorrelationId() });
    inspectOutbound(queries, log);
    const provider = createSearchProviderFromEnvironment(getEnvironment(), log);
    await context?.sendProgress(0, 100, 'search_started');

    const confidential = classification() === 'confidential';
    const enrich = input.enableSimilaritySearch !== false;
    const reservation =
      enrich && !confidential && queries.length > 1
        ? {
            queries,
            provider: provider.name,
            resultsPerQuery: input.resultsPerQuery,
            count: Math.min(queries.length, budget.remaining('queries')),
            unfunded: safeError(toToolError(null, { code: 'limit_exceeded' }), input),
          }
        : undefined;
    const conditionsByQuery = queries.map(() => [] as Condition[]);
    const serial = flows().retain && enrich;
    const atStart = serial && queries.length > 1 ? snapshotAdmissions() : undefined;
    const accepted = new Map<
      number,
      {
        items: Candidate[];
        warnings: Set<WarningCode>;
        links: number[];
        next: number;
        empty: boolean;
      }
    >();
    let omitted = false;
    const searchQuery = async (query: string, position: number) => {
      const response = await provider.search(query, {
        resultsPerQuery: input.resultsPerQuery,
        topic: input.topic,
        searchDepth: input.searchDepth,
        timeRange: input.timeRange,
      });
      const entry = response.queries.find(item => item.query === query);
      checkDeadline();
      if (entry?.error || !entry?.result) {
        return entry?.error ?? toToolError(undefined);
      }

      const results = entry.result.items ?? [];
      const items: Candidate[] = [];
      for (const raw of results.slice(0, input.resultsPerQuery)) {
        if (
          typeof raw.link !== 'string' ||
          !isHttpUrl(raw.link) ||
          typeof raw.title !== 'string' ||
          typeof raw.snippet !== 'string'
        ) {
          omitted = true;
          conditionsByQuery[position].push('source_unavailable');
          continue;
        }
        items.push({ raw, url: normalizeUrl(raw.link) });
      }
      // Preserve provider fields even when a later crawl expires.
      const links = items
        .map((_, i) => i)
        .sort((a, b) => {
          const left = items[a].raw.link,
            right = items[b].raw.link;
          return left < right ? -1 : left > right ? 1 : a - b;
        })
        .slice(0, 3);
      const state = {
        items,
        warnings: new Set<WarningCode>(),
        links,
        next: 0,
        empty: !results.length,
      };
      accepted.set(position, state);
      if (enrich && query.trim()) {
        for (; state.next < links.length; state.next++) {
          const index = links[state.next];
          const candidate = items[index];
          const { url } = candidate;
          if (confidential) {
            candidate.error = toToolError(null, { code: 'disclosure_denied' });
            continue;
          }
          await context?.sendProgress(20 + Math.round((state.next / 3) * 70), 100, 'page_fetch');
          checkDeadline();
          try {
            const page = await loadPage(
              ReadFromPageInput.parse({
                url,
                query,
                maxResults: 30,
                includeMetadata: false,
                forceRefresh: !!atStart && !atStart('index:' + url),
              }),
              log
            );
            checkDeadline();
            if ('matches' in page) throw new Error('unexpected_literal');
            candidate.page = page;
            for (const warning of page.payload.warnings ?? []) state.warnings.add(warning);
          } catch (cause) {
            checkDeadline();
            candidate.error = toToolError(cause);
          }
        }
      }
      return undefined;
    };
    // Retained pages serialize by URL. Start each query's clock after the
    // preceding read releases its lock, even if both providers return one URL.
    const { settled, budgets } = await settleQueryBatch(
      queries,
      searchQuery,
      serial ? 1 : undefined,
      provider.rate
    );
    checkDeadline();
    const warnings = new Set<WarningCode>();
    const payload: SearchPayload = { queries: [] };

    const makeRecord = confidential || !enrich ? providerRecord : record;
    const urls = [
      ...new Set([...accepted.values()].flatMap(state => state.items.map(c => c.url))),
    ].sort();
    const records = new Map(urls.map((url, i) => [url, makeRecord('s' + (i + 1))]));
    // Each selection spends its own grants, based on the pre-settlement query count.
    const createOwners = (): (SearchOwner | undefined)[] | undefined => {
      if (!reservation) return;
      const pricing = reserveSearch(reservation);
      return queries.map((_, i) => {
        const rank = budgets[i]?.allowance?.rank;
        if (rank === undefined) return;
        const state = accepted.get(i);
        return {
          ...pricing[rank],
          conditions: conditionsByQuery[i],
          warnings: [...(state?.warnings ?? [])],
          width: ('s' + (pricing[rank].otherDestinations + (state?.items.length ?? 0))).length,
        };
      });
    };
    const owners = createOwners();
    const projected: SearchLink[] = [];
    for (const [group, attempt] of settled.entries()) {
      const conditions = conditionsByQuery[group];
      const reportFailure = (error: Pick<ToolError, 'code'>) => {
        if (denied(error.code)) conditions.push('withheld');
        else if (sourceUnavailable(error.code)) conditions.push('source_unavailable');
      };
      const query = queries[group];
      const state = accepted.get(group);
      const cause = attempt.status === 'rejected' ? toToolError(attempt.reason) : attempt.value;
      if (!state) {
        const error = safeError(cause ?? toToolError(undefined), input);
        reportFailure(error);
        payload.queries.push({ query, error });
        continue;
      }
      for (const warning of state.warnings) warnings.add(warning);
      if (cause) for (const i of state.links.slice(state.next)) state.items[i].error = cause;
      const items: Item[] = [];
      payload.queries.push({
        query,
        result: { provider: provider.name, items },
        ...(state.empty && { outcome: 'no_relevant_content' }),
      });
      if (state.empty) conditions.push('no_relevant_content');
      for (const { raw, url, page, error } of state.items) {
        checkDeadline();
        const source = records.get(url)!;
        if (!eligible(source)) continue;
        // Settlement serializes the item, reference wrapper and every chunk.
        // Price them at the same width as final selection, before any text is cut.
        const sourceId = pricedSourceId(source.sourceId, owners?.[group]);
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

        if (error) {
          reportFailure(error);
          if (denied(error.code) && !confidential)
            Object.assign(source, record(source.sourceId, error.code));
          else item.error = safeError(error, input);
        } else if (page && !('matches' in page)) {
          if (page.retrieval.error?.code === 'credential_detected')
            item.error = safeError(page.retrieval.error, input);
          const { outcome, method, note, results } = page.payload.queries[0];
          item.retrieval = outcome
            ? {
                outcome,
                method,
                note,
                ...(page.retrieval.semanticCoverage === 'partial' && {
                  semanticCoverage: page.retrieval.semanticCoverage,
                  lexicalCoverage: 'complete' as const,
                  totalChunks: page.retrieval.totalChunks,
                  embeddedChunks: page.retrieval.embeddedChunks,
                }),
              }
            : page.retrieval;
          if (page.payload.warnings?.length) item.warnings = page.payload.warnings;
          const relevantChunks = results
            .filter(c => c?.text)
            .map(({ id, text, score, sectionPath, scoreKind, sourceScores }) => ({
              sourceId,
              id,
              text,
              sectionPath,
              scoreKind,
              sourceScores,
              ...(score !== undefined && (outcome || score !== 0.5) && { score }),
            }));
          if (relevantChunks.length)
            item.inPageMatchingReferences = {
              sourceId,
              lastCrawled: page.payload.lastCrawled,
              relevantChunks,
            };
        }
        const display = {
          ...(typeof raw.displayLink === 'string' && { displayLink: raw.displayLink }),
          ...(typeof raw.formattedUrl === 'string' && { formattedUrl: raw.formattedUrl }),
        };
        items.push(item);
        projected.push({
          source,
          item,
          group,
          display,
          extraction: page && !('matches' in page) ? extractions.get(page.payload) : undefined,
        });
      }
    }
    if (warnings.size) payload.warnings = [...warnings].sort();
    const notify = async () => context?.sendProgress(100, 100, 'completed');
    if (accepted.size) void notify().catch(() => {});
    else await notify();
    // Settle actual page retrievals. Provider-only fields and display labels
    // are allocated independently by selectSearch.
    const inspection = inspectSearch(projected.filter(link => eligible(link.source)));
    const enhancedResults = payload.queries;
    const settlementPayload = {
      ...payload,
      queries: enhancedResults.map(entry => {
        if (!entry.result) return entry;
        const items = entry.result.items.filter(
          item => item.retrieval && 'outcome' in item.retrieval
        );
        return { ...entry, result: { ...entry.result, items } };
      }),
    };
    deliverEvidence(
      settlementPayload.queries.flatMap(({ query, result }, occurrence) =>
        (result?.items ?? []).flatMap(item => {
          const refs = item.inPageMatchingReferences;
          if (!refs) return [];
          return [
            {
              query,
              occurrence,
              source: normalizeUrl(item.link),
              preferFirst: item.retrieval?.semanticCoverage === 'partial',
              chunks: refs.relevantChunks,
              truncate: () => {
                item.truncated = true;
              },
            },
          ];
        })
      ),
      settlementPayload,
      budgets,
      (occurrence, omitEvidence) => {
        const entry = settlementPayload.queries[occurrence];
        if (!entry.result || !omitEvidence) return entry;
        const result = { provider: entry.result.provider, items: [] };
        return { ...entry, result: { ...result, truncated: true } };
      }
    );
    enhancedResults.forEach(({ result }, occurrence) => {
      if (result && settlementPayload.queries[occurrence].result?.truncated) {
        result.truncated = true;
        result.items = result.items.filter(
          item => !item.retrieval || !('outcome' in item.retrieval)
        );
      }
      const owner = budgets[occurrence];
      if (!owner) return;
      for (const item of result?.items ?? []) {
        const refs = item.inPageMatchingReferences;
        if (!refs) continue;
        const bytes = refs.relevantChunks.reduce(
          (sum, c) => sum + textBytes(c.text) + textBytes(c.sectionPath),
          0
        );
        if (bytes > owner.remaining('textBytes')) {
          refs.relevantChunks = [];
          item.truncated = true;
        } else owner.charge('textBytes', bytes);
      }
    });

    // Selection owns the final source and wire accounting. Retain the query frame
    // and only offer links whose evidence survived the per-owner settlement.
    const candidates = projected.filter(link =>
      payload.queries[link.group].result?.items.includes(link.item)
    );
    for (const q of payload.queries)
      if (q.result) {
        if (q.result.truncated || q.result.items.some(item => item.truncated)) omitted = true;
        q.result.items = [];
      }
    // Only the canonical IDs from the sorted URL set go on the wire.
    for (const { source, item } of candidates) {
      item.sourceId = source.sourceId;
      const refs = item.inPageMatchingReferences;
      if (!refs) continue;
      refs.sourceId = source.sourceId;
      for (const chunk of refs.relevantChunks) chunk.sourceId = source.sourceId;
    }
    const allFailed = payload.queries.every(q => q.error);
    const plan: Plan & { payload: SearchPayload } = {
      payload,
      sources: [],
      inspection,
      conditions: conditionsByQuery.flat(),
      partial: payload.queries.some(q => q.error),
      ...(allFailed && { error: toToolError(null, { code: 'all_queries_failed' }) }),
    };
    // A later denial also removes earlier occurrences of the same source.
    const withheld = [...records.values()].filter(source => !eligible(source));
    // Standalone pages expose coverage but no per-query outcome, and are
    // ranked together outside settlement. Only attempted links determine
    // that format. Missing pages and crawl errors retain their grants.
    const standalonePages =
      accepted.size === queries.length &&
      [...accepted.values()].every(
        ({ items, links }) =>
          links.length > 0 &&
          links.every(index => {
            const page = items[index].page;
            return page && !('matches' in page) && !page.payload.queries[0].outcome;
          })
      );
    // A lower score must not displace the leading literal hit from the
    // unembedded part of a page. Keep the original scores for every trial.
    const priority = new Map<NonNullable<Item['retrieval']>, string>();
    for (const { item } of candidates) {
      const first = item.inPageMatchingReferences?.relevantChunks[0];
      if (first && item.retrieval?.semanticCoverage === 'partial')
        priority.set(item.retrieval, first.id);
    }
    const select = (trialOwners: typeof owners) =>
      selectSearch(plan, candidates, {
        omitted,
        minimal: input.minimal,
        withheld,
        owners: standalonePages ? undefined : trialOwners,
      });
    let selected = select(owners);
    if (priority.size) {
      let retry = false;
      for (const { result } of selected.payload.queries) {
        for (const item of result?.items ?? []) {
          const chunks = item.inPageMatchingReferences?.relevantChunks;
          if (!chunks || !item.retrieval) continue;
          const id = priority.get(item.retrieval);
          if (!id || chunks.some(c => c.id === id)) continue;
          // Reoffer the leading hit in the last paid slot. The selector
          // owns the wire price and any necessary truncation on this pass too.
          const original = candidates.find(c => c.item.retrieval === item.retrieval)!.item;
          const refs = original.inPageMatchingReferences!;
          const first = refs.relevantChunks.find(c => c.id === id)!;
          refs.relevantChunks = [first, ...refs.relevantChunks.slice(0, chunks.length - 1)];
          original.truncated = omitted = retry = true;
        }
      }
      if (retry) selected = select(createOwners());
      for (const { result } of selected.payload.queries) {
        for (const item of result?.items ?? []) {
          const chunks = item.inPageMatchingReferences?.relevantChunks;
          if (!chunks || !item.retrieval) continue;
          const id = priority.get(item.retrieval);
          const index = chunks.findIndex(chunk => chunk.id === id);
          if (index > 0) chunks.unshift(...chunks.splice(index, 1));
        }
      }
    }
    return publish(bindProjection(selected));
  });
}
