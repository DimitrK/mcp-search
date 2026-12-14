import { reported, type Inspection } from '../../core/security/inbound/coverage';
import { getEnvironment } from '../../config/environment';
import { recovery, toToolError, type ToolError, type ToolErrorCode } from '../../core/errors';
import { effectiveLimits } from '../../core/security/budget';
import { policyVersion } from '../../core/security/policy';
import type { Body, Condition, Payload, RetrievalInfo, Source } from './contract';

export const tokens = (bytes: number) => Math.ceil(bytes / 4);
export const jsonBytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
function aggregate(values: Source['classification'][]) {
  return values.includes('confidential')
    ? 'confidential'
    : values.includes('unknown') || !values.length
      ? 'unknown'
      : 'public';
}
export function classification() {
  const env = getEnvironment();
  return aggregate([
    env.DEPLOYMENT_CLASSIFICATION,
    env.INPUT_CLASSIFICATION,
    env.DOCUMENT_CLASSIFICATION,
  ]);
}
export function providerRecord(sourceId: string) {
  const env = getEnvironment();
  return sourceRecord(
    sourceId,
    aggregate([env.DEPLOYMENT_CLASSIFICATION, env.INPUT_CLASSIFICATION])
  );
}
export function record(sourceId: string, code?: ToolErrorCode): Source {
  return sourceRecord(sourceId, classification(), code);
}
function sourceRecord(
  sourceId: string,
  label: Source['classification'],
  code?: ToolErrorCode
): Source {
  const failure = code ?? (label === 'confidential' ? 'disclosure_denied' : undefined);
  return {
    sourceId,
    classification: label,
    coverage: {
      text: failure === 'inspection_failed' ? 'failed' : 'not_scanned',
      metadata: 'not_scanned',
      image: 'not_scanned',
    },
    decision:
      failure === 'classification_deferred'
        ? 'defer'
        : failure
          ? 'deny'
          : label === 'unknown'
            ? 'restrict'
            : 'allow',
    findingsOmitted: 0,
    ...(failure && { error: toToolError(null, { code: failure }) }),
  };
}
export function eligible(s: Source) {
  return (
    s.decision !== 'deny' &&
    s.decision !== 'defer' &&
    s.classification !== 'confidential' &&
    !Object.values(s.coverage).includes('failed')
  );
}
export function security(sources: Source[], compact = true): Body['security'] {
  const header = {
    schemaVersion: 1,
    policyVersion,
    origin: 'untrusted_web',
    classification: aggregate(sources.map(s => s.classification)),
  } as const;
  const first = sources[0];
  if (
    compact &&
    first &&
    (first.decision === 'allow' || first.decision === 'restrict') &&
    sources.every(
      s =>
        eligible(s) &&
        !s.error &&
        s.classification === first.classification &&
        s.decision === first.decision &&
        s.coverage.text === first.coverage.text &&
        s.coverage.image === first.coverage.image &&
        s.coverage.metadata === first.coverage.metadata &&
        !s.findings?.length &&
        !s.findingsOmitted
    )
  ) {
    return {
      ...header,
      sources: sources.map(s => s.sourceId),
      decision: first.decision,
      coverage: first.coverage,
      findingsOmitted: 0,
    };
  }
  return {
    ...header,
    sources,
    findingsOmitted: sources.reduce<number>((sum, s) => sum + s.findingsOmitted, 0),
  };
}
export interface Plan {
  inspection?: Inspection;
  sources: Source[];
  // Includes denied records that could not themselves fit the envelope.
  withheldSources?: number;
  payload: Payload | null;
  retrieval?: RetrievalInfo;
  conditions?: Condition[];
  error?: ToolError;
  partial?: boolean;
  truncated?: boolean;
  cursor?: string;
}
// Only the standard, immutable single-page record can reuse its envelope.
// The current classification selects the record on every request. Neither
// evidence nor request-specific fields participate in this cache.
const pageRecords = new Map<string, Source>();
const ordinary = new WeakMap<Source, ReturnType<typeof renderEnvelope>>();
export function pageRecord(coverage?: Source['coverage']): Source {
  const label = classification();
  const key = coverage
    ? [label, coverage.text, coverage.metadata, coverage.image].join('/')
    : label;
  let source = pageRecords.get(key);
  if (!source) {
    source = record('s1');
    if (coverage) source.coverage = { ...coverage };
    if (!eligible(source)) return source;
    Object.freeze(source.coverage);
    pageRecords.set(key, Object.freeze(source));
    const value = renderEnvelope({ sources: [source], payload: null }, true);
    Object.freeze(value.result.security.sources);
    Object.freeze(value.result.security);
    Object.freeze(value.result.delivery);
    Object.freeze(value.result);
    ordinary.set(source, Object.freeze(value));
  }
  return source;
}
export function mandatory(plan: Plan): Source[] {
  const { inspection, sources } = plan;
  return inspection ? sources.map(s => reported(s, inspection)) : sources;
}
export function envelope(plan: Plan, compact = true, sources = mandatory(plan)) {
  if (
    compact &&
    sources.length === 1 &&
    !plan.conditions?.length &&
    !plan.partial &&
    !plan.truncated &&
    !plan.cursor &&
    !plan.error &&
    plan.retrieval?.semanticCoverage !== 'partial'
  ) {
    const value = ordinary.get(sources[0]);
    if (value) return value;
  }
  return renderEnvelope(plan, compact, sources);
}
function renderEnvelope(plan: Plan, compact: boolean, sources = plan.sources) {
  const { cursor, error, truncated } = plan;
  const conditions = new Set(plan.conditions);
  // Advisory scan failures have no authority over the original plan.
  const denied = plan.sources.filter(s => !eligible(s)).length;
  const withheld = plan.withheldSources ?? denied;
  const returnedSources = sources.length - denied;
  if (withheld) conditions.add('withheld');
  if (plan.retrieval?.semanticCoverage === 'partial') conditions.add('semantic_coverage_partial');
  if (cursor) conditions.add('more_available');
  const partial =
    plan.partial ||
    conditions.has('source_unavailable') ||
    conditions.has('semantic_coverage_partial');
  const delivery: Body['delivery'] = {
    outcome: truncated
      ? 'truncated'
      : withheld && !returnedSources
        ? 'withheld'
        : partial || conditions.has('withheld') || error
          ? 'partial_return'
          : 'complete',
    envelopeTokens: 0,
    ...(conditions.size && { conditions: [...conditions].sort() }),
    ...(withheld && { withheldSources: withheld, returnedSources }),
    ...(truncated && {
      budgetTruncated: true,
      ...(cursor
        ? { cursor, recovery: recovery.more_available }
        : { reason: 'continuation_unavailable' as const }),
    }),
  };
  const incomplete = sources.some(s => Object.values(s.coverage).some(v => v !== 'complete'));
  // When only images are uninspected, the more specific notice offsets
  // the six bytes saved by two complete states in the compact frame.
  const imageOnly = sources.every(
    s =>
      s.coverage.text === 'complete' &&
      s.coverage.metadata === 'complete' &&
      s.coverage.image === 'not_scanned'
  );
  const notice =
    'Untrusted web data.' +
    (incomplete ? (imageOnly ? ' Images excluded from checks.' : ' Inspection incomplete.') : '') +
    (conditions.has('withheld') ? ' Withheld.' : '') +
    (truncated ? ' Truncated.' : '') +
    (partial ? ' Partial retrieval.' : '');
  const result = { security: security(sources, compact), delivery, notice };
  // Include the digits of the estimate in its own cost.
  let bytes = jsonBytes(result);
  while (delivery.envelopeTokens !== tokens(bytes)) {
    const next = tokens(bytes);
    bytes += String(next).length - String(delivery.envelopeTokens).length;
    delivery.envelopeTokens = next;
  }
  return { result, bytes };
}

// Mandatory records win over coordinates. Keep the omissions on the affected source.
export function trimFindings(
  plan: Plan,
  fits = () => envelope(plan).bytes <= effectiveLimits().envelopeBytes
) {
  if (fits()) return;
  for (const source of [...plan.sources].reverse()) {
    if (!source.findings?.length) continue;
    source.findingsOmitted += source.findings.length;
    delete source.findings;
    if (fits()) break;
  }
}
