import { urlString } from '../../utils/urlString';
import { z } from 'zod';
import { recovery, toolErrorCodes, toToolError, warningCodes } from '../../core/errors';
import { policyVersion } from '../../core/security/policy';

const count = z.int().nonnegative();
const id = z.string().regex(/^s[1-9]\d*$/);
const classification = z.enum(['public', 'unknown', 'confidential']);
const scan = z.enum(['complete', 'partial', 'failed', 'not_scanned']);
const coverage = z.strictObject({ text: scan, metadata: scan, image: scan });
const decision = z.enum(['allow', 'deny', 'restrict', 'defer']);
const finding = z.strictObject({
  code: z.enum([
    'instruction_like_text',
    'credential_material',
    'unicode_direction_control',
    'quarantined',
  ]),
  representation: z.enum(['extracted_text', 'metadata', 'ocr_text']),
  unit: z.literal('utf16'),
  offset: count,
  length: count,
});
export const Failure = z
  .strictObject({
    code: z.enum(toolErrorCodes),
    recovery: z.enum([
      'narrow_request',
      'retry_later',
      'use_alternative',
      'none',
      'requires_operator',
    ]),
    message: z.string().optional(),
    status: z.int().min(100).max(599).optional(),
    retryAfterMs: count.optional(),
  })
  .refine(
    e =>
      e.recovery === recovery[e.code] &&
      (e.message === undefined || e.message === toToolError(null, { code: e.code }).message)
  );
export const SourceRecord = z.strictObject({
  sourceId: id,
  classification,
  coverage,
  decision,
  findings: z.array(finding).optional(),
  findingsOmitted: count,
  error: Failure.optional(),
});
export type Source = z.infer<typeof SourceRecord>;
const header = {
  schemaVersion: z.literal(1),
  policyVersion: z.literal(policyVersion),
  origin: z.literal('untrusted_web'),
  classification,
};
const security = z.union([
  z.strictObject({
    ...header,
    sources: z.array(id).min(1),
    coverage,
    decision: z.enum(['allow', 'restrict']),
    findingsOmitted: z.literal(0),
  }),
  z.strictObject({ ...header, sources: z.array(SourceRecord), findingsOmitted: count }),
]);
const condition = z.enum([
  'more_available',
  'withheld',
  'source_unavailable',
  'semantic_coverage_partial',
  'no_relevant_content',
]);
export type Condition = z.infer<typeof condition>;
// SHA-256 handle, unpadded base64url.
export const cursorBytes = Math.ceil((32 * 8) / 6);
const delivery = z
  .strictObject({
    outcome: z.enum(['complete', 'partial_return', 'truncated', 'withheld']),
    conditions: z.array(condition).optional(),
    envelopeTokens: count,
    budgetTruncated: z.boolean().optional(),
    withheldSources: count.optional(),
    returnedSources: count.optional(),
    cursor: z
      .string()
      .length(cursorBytes)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    reason: z.literal('continuation_unavailable').optional(),
    recovery: z.literal('continue').optional(),
  })
  .refine(d => {
    const more = d.conditions?.includes('more_available') ?? false;
    const truncated = d.outcome === 'truncated';
    return (
      more === !!d.cursor &&
      more === !!d.recovery &&
      truncated === !!d.budgetTruncated &&
      (truncated ? more !== !!d.reason : !more && !d.reason)
    );
  });
const methodCoverage = z.enum(['complete', 'partial', 'failed', 'not_run']);
export const Retrieval = z
  .strictObject({
    method: z.enum(['semantic', 'lexical', 'hybrid', 'literal', 'document']),
    semanticCoverage: methodCoverage,
    lexicalCoverage: methodCoverage,
    totalChunks: count.optional(),
    embeddedChunks: count.optional(),
    error: Failure.optional(),
  })
  .refine(
    r =>
      r.semanticCoverage !== 'partial' ||
      (r.totalChunks !== undefined &&
        r.embeddedChunks !== undefined &&
        r.embeddedChunks > 0 &&
        r.embeddedChunks < r.totalChunks)
  );
export type RetrievalInfo = z.infer<typeof Retrieval>;
export const Chunk = z.strictObject({
  sourceId: id,
  id: z.string(),
  text: z.string(),
  score: z.number().optional(),
  scoreKind: z.literal('merged_max').optional(),
  sourceScores: z.array(z.strictObject({ id: z.string(), score: z.number() })).optional(),
  sectionPath: z.array(z.string()).optional(),
});
const warnings = z.array(z.enum(warningCodes)).optional();
const outcome = z.enum([
  'semantic_match',
  'hybrid_match',
  'lexical_match',
  'no_match',
  'not_attempted',
]);
const method = z.enum(['semantic', 'lexical', 'hybrid']);
const note = z.enum([
  'no_match',
  'limit_exceeded',
  'embedding_unavailable',
  'truncated',
  'semantic_coverage_partial',
]);
const queryFields = { outcome, method: method.optional(), note: note.optional() };
const readQuery = z.strictObject({
  query: z.string(),
  results: z.array(Chunk),
  ...queryFields,
  outcome: outcome.optional(),
  warnings,
});
type LinkedQuery = z.infer<typeof readQuery>;
export type QueryResult = Omit<LinkedQuery, 'results'> & {
  results: Omit<LinkedQuery['results'][number], 'sourceId'>[];
};

function validOutcome(q: Pick<QueryResult, 'outcome' | 'method' | 'note' | 'warnings'>) {
  const degraded = q.warnings?.includes('embedding_unavailable');
  if (q.outcome === 'not_attempted')
    return (
      (!q.method && q.note === 'limit_exceeded') ||
      (q.note === 'semantic_coverage_partial' &&
        (q.method === 'hybrid' || (q.method === 'lexical' && degraded))) ||
      (q.method === 'lexical' && q.note === 'embedding_unavailable' && degraded)
    );
  if (q.outcome === 'no_match')
    return q.note === 'no_match' && (q.method === 'hybrid' || (q.method === 'lexical' && degraded));
  return (
    !!q.method &&
    q.outcome === q.method + '_match' &&
    (!q.note || q.note === 'truncated' || q.note === 'limit_exceeded')
  );
}

// Only the containing page or enriched item can substantiate a query's note.
function validCoverageNote(
  value: string | undefined,
  r?: Partial<RetrievalInfo>,
  partial = r?.semanticCoverage === 'partial'
): boolean {
  if (value === 'semantic_coverage_partial')
    return (
      r?.semanticCoverage === 'partial' &&
      r.embeddedChunks !== undefined &&
      r.embeddedChunks > 0 &&
      r.totalChunks !== undefined &&
      r.embeddedChunks < r.totalChunks
    );
  if (value === 'semantic_coverage_complete')
    return !partial && r?.semanticCoverage === 'complete' && r.embeddedChunks === r.totalChunks;
  if (value === 'no_match' || value === 'no_relevant_content') return !partial;
  return true;
}

const checkedQuery = readQuery.refine(q => {
  if (!q.query && !q.outcome) return !q.method && !q.warnings && !q.note;
  // Admission redacts an overlong query, retaining its unfunded position.
  if (!q.query && q.outcome !== 'not_attempted') return false;
  if (q.results.length && (q.outcome === 'no_match' || q.outcome === 'not_attempted')) return false;
  return validOutcome(q);
});
const readBase = {
  sourceId: id,
  url: urlString(),
  title: z.string().nullable(),
  warnings,
  note: z.string().optional(),
};
export const read = z.strictObject({
  ...readBase,
  lastCrawled: z.string(),
  queries: z.array(checkedQuery),
});
export const literalRetrieval = Object.freeze({
  method: 'literal',
  lexicalCoverage: 'complete',
  semanticCoverage: 'not_run',
} as const);
export const find = z.strictObject({
  ...readBase,
  // The literal fast path validates this payload directly, without Result.
  note: readBase.note.refine(
    value => value?.split('. ').every(part => validCoverageNote(part, literalRetrieval)) ?? true
  ),
  totalMatches: count,
  truncated: z.boolean(),
  matches: z.array(
    z.strictObject({
      sourceId: id,
      text: z.string(),
      context: z.string(),
      offset: count,
      sectionPath: z.array(z.string()),
    })
  ),
});
export const item = z
  .strictObject({
    sourceId: id,
    link: urlString(),
    title: z.string(),
    snippet: z.string(),
    displayLink: z.string().optional(),
    formattedUrl: z.string().optional(),
    score: z.number().optional(),
    error: Failure.optional(),
    retrieval: z
      .union([
        Retrieval,
        z
          .strictObject({
            ...queryFields,
            semanticCoverage: z.literal('partial').optional(),
            lexicalCoverage: z.literal('complete').optional(),
            totalChunks: count.optional(),
            embeddedChunks: count.optional(),
          })
          .refine(r =>
            r.semanticCoverage === 'partial'
              ? r.lexicalCoverage === 'complete' &&
                r.totalChunks !== undefined &&
                r.embeddedChunks !== undefined &&
                r.embeddedChunks > 0 &&
                r.embeddedChunks < r.totalChunks
              : r.lexicalCoverage === undefined &&
                r.totalChunks === undefined &&
                r.embeddedChunks === undefined
          ),
      ])
      .optional(),
    warnings,
    truncated: z.literal(true).optional(),
    inPageMatchingReferences: z
      .strictObject({ sourceId: id, lastCrawled: z.string(), relevantChunks: z.array(Chunk) })
      .optional(),
  })
  .refine(
    ({ retrieval, warnings }) =>
      !retrieval ||
      !('outcome' in retrieval) ||
      (validOutcome({ ...retrieval, warnings }) && validCoverageNote(retrieval.note, retrieval))
  );
export type Item = z.infer<typeof item>;
const search = z.strictObject({
  warnings,
  queries: z.array(
    z.strictObject({
      query: z.string(),
      error: Failure.optional(),
      outcome: z.literal('no_relevant_content').optional(),
      result: z
        .strictObject({
          provider: z.enum(['google', 'brave', 'duckduckgo', 'tavily']),
          items: z.array(item),
          truncated: z.literal(true).optional(),
        })
        .optional(),
    })
  ),
});
const screenshot = z.strictObject({
  sourceId: id,
  url: urlString(),
  requestedUrl: z.string().optional(),
  capture: z.enum(['viewport', 'content', 'fullPage']),
  width: count,
  height: count,
  bytes: count,
  truncated: z.boolean(),
  downscaled: z.boolean().optional(),
  warnings: z.array(z.enum(['consent_overlay_hidden', 'possibly_blank', 'downscaled'])),
});
export type ReadPayload = z.infer<typeof read>;
export type FindPayload = z.infer<typeof find>;
export type SearchPayload = z.infer<typeof search>;
export type ScreenshotPayload = z.infer<typeof screenshot>;
export type Payload = ReadPayload | FindPayload | SearchPayload | ScreenshotPayload;
export const Result = z
  .strictObject({
    security,
    delivery,
    notice: z.string(),
    retrieval: Retrieval.optional(),
    error: Failure.optional(),
    payload: z.union([find, read, search, screenshot, z.null()]),
  })
  .refine(({ payload, retrieval, delivery }) => {
    if (!payload || !('lastCrawled' in payload)) return true;
    if (
      retrieval?.embeddedChunks === 0 &&
      delivery.conditions?.includes('semantic_coverage_partial')
    )
      return false;
    const partial =
      retrieval?.semanticCoverage === 'partial' ||
      delivery.conditions?.includes('semantic_coverage_partial');
    const valid = (value?: string) => validCoverageNote(value, retrieval, partial);
    // Page notices are joined with ". " and can carry several independent claims.
    return (
      (payload.note?.split('. ').every(valid) ?? true) && payload.queries.every(q => valid(q.note))
    );
  });
export type Body = z.infer<typeof Result>;
export const Meta = z.strictObject({
  capabilities: z.strictObject({
    httpExtraction: z.boolean(),
    browserExtraction: z.boolean(),
    screenshots: z.boolean(),
    semanticSearch: z.boolean(),
  }),
  reasons: z.strictObject({
    browserExtraction: z
      .enum(['browser_missing', 'sandbox_unverified', 'probe_pending'])
      .optional(),
    screenshots: z.enum(['browser_missing', 'sandbox_unverified', 'probe_pending']).optional(),
    semanticSearch: z.enum(['endpoint_denied', 'disclosure_denied']).optional(),
    search: z.enum(['endpoint_denied', 'disclosure_denied']).optional(),
  }),
});
