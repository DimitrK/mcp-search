import { authorizeEndpoints } from '../../../src/core/security/policy';
import { findPage } from '../../../src/mcp/results/pages';
import { clearEnvironmentCache, validateEnvironment } from '../../../src/config/environment';
import { withCall, scope } from '../../../src/core/security/budget';
import {
  envelope,
  pageRecord,
  record,
  security,
  jsonBytes,
  trimFindings,
  type Plan,
} from '../../../src/mcp/results/envelope';
import {
  Meta,
  Result,
  read,
  item,
  type Body,
  type Source,
} from '../../../src/mcp/results/contract';
import { evidence, failure, publish, withinLimits } from '../../../src/mcp/results/publish';
import { toToolError, toolErrorCodes } from '../../../src/core/errors';

const finding = {
  code: 'instruction_like_text',
  representation: 'extracted_text',
  unit: 'utf16',
  offset: 5,
  length: 6,
} as const;
function ordinary(): Plan {
  return {
    sources: [record('s1')],
    payload: {
      sourceId: 's1',
      url: 'https://example.org/',
      title: null,
      lastCrawled: '2026-01-01',
      queries: [{ query: '', results: [{ sourceId: 's1', id: 'a', text: 'π"\\' }] }],
    },
  };
}
const warning = () => ({ sources: [record('s1', 'classification_deferred')], payload: null });
const complex = () => ({
  sources: Array.from({ length: 8 }, (_, i) => ({ ...record('s' + (i + 1)), findings: [finding] })),
  payload: null,
});

// Independent host interpretation. Compare the entire normalized decision input,
// including links and notices. Only the encoding's own token cost may differ.
function interpret(body: Body) {
  const {
    security: s,
    delivery: { envelopeTokens, ...delivery },
    ...rest
  } = body;
  const sources = s.sources.map(x =>
    typeof x === 'string' && 'coverage' in s
      ? {
          sourceId: x,
          classification: s.classification,
          decision: s.decision,
          coverage: s.coverage,
          findingsOmitted: s.findingsOmitted,
        }
      : x
  );
  return {
    ...rest,
    delivery,
    schema: s.schemaVersion,
    policy: s.policyVersion,
    origin: s.origin,
    classification: s.classification,
    omitted: s.findingsOmitted,
    sources,
  };
}
test.each([
  ordinary(),
  warning(),
  complex(),
  { ...ordinary(), sources: [pageRecord()] },
  { ...ordinary(), sources: [record('s1'), record('s2')] },
  {
    ...ordinary(),
    sources: [
      {
        ...record('s1'),
        coverage: { text: 'complete', metadata: 'partial', image: 'not_scanned' },
      },
    ],
    truncated: true,
  },
] as Plan[])('host decisions survive compact encoding %#', plan => {
  const decode = (compact: boolean) =>
    interpret(
      Result.parse({
        ...envelope(plan, compact).result,
        payload: plan.payload,
        ...(plan.retrieval && { retrieval: plan.retrieval }),
        ...(plan.error && { error: plan.error }),
      })
    );
  expect(decode(true)).toStrictEqual(decode(false));
});
test.each([
  ['ordinary', ordinary(), 100],
  ['warning', warning(), 250],
  ['complex', complex(), 1024],
] as const)('%s envelope cost', (label, plan, limit) => {
  const { result, bytes } = envelope(plan);
  expect(bytes).toBe(jsonBytes(result));
  expect(result.delivery.envelopeTokens).toBe(Math.ceil(bytes / 4));
  expect(result.delivery.envelopeTokens).toBeLessThanOrEqual(limit);
  if (label === 'complex') expect(result.delivery.envelopeTokens).toBeGreaterThan(250);
  if (label === 'ordinary') expect(result.security.sources).toEqual(['s1']);
  console.log(label, bytes, result.delivery.envelopeTokens);
});
test.each([
  { classification: 'public' },
  { decision: 'allow' },
  { coverage: { ...record('s1').coverage, image: 'complete' } },
  { coverage: { ...record('s1').coverage, text: 'complete' } },
  { coverage: { ...record('s1').coverage, metadata: 'complete' } },
  { findings: [finding] },
  { findingsOmitted: 1 },
] as Partial<Source>[])('no inheritance across %j', delta => {
  const pair = [record('s1'), { ...record('s2'), ...delta }];
  expect(security(pair).sources).toEqual(pair);
});
test('withheld classification contributes to aggregate', () => {
  expect(
    security([
      { ...record('s1'), classification: 'public' },
      record('s2', 'classification_deferred'),
    ]).classification
  ).toBe('unknown');
});
test('optional finding overflow keeps omission count', () => {
  const plan = complex();
  plan.sources[0].findings = Array(50).fill(finding);
  trimFindings(plan);
  expect(plan.sources[0].findingsOmitted).toBe(50);
  expect(envelope(plan).result.security.findingsOmitted).toBe(57);
  expect(envelope(plan).bytes).toBeLessThanOrEqual(4096);
});
test.each([
  ['logical', 4096],
  ['text', 24576],
  ['serialized', 9000000],
  ['pool', 2400],
  ['source', 800],
  ['tokens', 2000],
] as const)('%s cap ±1', (key, max) => {
  const i = ['logical', 'text', 'serialized', 'pool', 'source', 'tokens'].indexOf(key);
  for (const d of [-1, 0, 1]) {
    const args: [number, number, number, number, number, number] = [1, 1, 1, 1, 1, 1];
    args[i] = max + d;
    expect(withinLimits(...args)).toBe(d <= 0);
  }
});
test('escaped UTF-8 bytes include both representations', () =>
  withCall(async () => {
    const result = publish(ordinary());
    expect(scope().budget.used.resultTextBytes).toBe(Buffer.byteLength(JSON.stringify(result)));
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  }));
test.each([
  { raw: 'private' },
  { metadata: { secret: 'x' } },
  { title: { nodeType: 1 } },
  { sourceId: 's2' },
])('closed validator rejects %j', delta =>
  withCall(async () => {
    const plan = ordinary();
    Object.assign(plan.payload!, delta);
    expect(() => publish(plan)).toThrow('invalid_result');
  })
);
test('no evidence linked to a failed inspection', () =>
  withCall(async () => {
    const plan = ordinary();
    plan.sources[0].coverage.text = 'failed';
    expect(() => publish(plan)).toThrow('invalid_result');
  }));
test('every error has a fixed recovery', () => {
  for (const code of toolErrorCodes) expect(toToolError(null, { code }).recovery).toBeDefined();
});
test.each([
  ['invalid_cursor', 'none'],
  ['inspection_failed', 'none'],
  ['credential_detected', 'none'],
  ['blocked_address', 'none'],
  ['endpoint_denied', 'none'],
  ['cursor_revoked', 'none'],
  ['cursor_stale', 'narrow_request'],
  ['limit_exceeded', 'narrow_request'],
  ['classification_deferred', 'requires_operator'],
  ['rate_limited', 'retry_later'],
  ['network_error', 'retry_later'],
  ['capability_unavailable', 'use_alternative'],
  ['embedding_unavailable', 'use_alternative'],
] as const)('%s recovery', (code, expected) => {
  expect(toToolError(null, { code }).recovery).toBe(expected);
});

test.each([
  { truncated: true },
  { conditions: ['no_relevant_content'] },
  {
    retrieval: {
      method: 'hybrid',
      semanticCoverage: 'partial',
      lexicalCoverage: 'complete',
      totalChunks: 2,
      embeddedChunks: 1,
    },
  },
  { error: toToolError(null, { code: 'timeout' }) },
] as Partial<Plan>[])('ordinary page fields cannot mask %j', delta => {
  const plan = { ...ordinary(), ...delta };
  const reference = envelope(plan);
  expect(envelope({ ...plan, sources: [pageRecord()] })).toEqual(reference);
});
const literal = {
  sourceId: 's1',
  url: 'https://example.com',
  title: 'abc',
  totalMatches: 1,
  truncated: false,
  matches: [{ sourceId: 's1', text: 'αβγ', context: 'αβγ', offset: 0, sectionPath: ['δδδ'] }],
};
test('literal evidence includes repeated context, heading and title', () => {
  expect(evidence(literal)).toEqual({ tokens: 6, peak: 6 });
});
test('literal windows cannot switch source', () =>
  withCall(async () => {
    const payload = structuredClone(literal);
    payload.matches[0].sourceId = 's2';
    expect(() => publish({ payload, sources: [pageRecord()] })).toThrow('invalid_result');
  }));
test.each([
  { conditions: ['more_available'] },
  { truncated: true, conditions: ['more_available'] },
  { truncated: true, cursor: 'a'.repeat(43) },
  { cursor: 'b'.repeat(43) },
] as Partial<Plan>[])('inconsistent or unissued continuation rejected %j', delta =>
  withCall(async () => {
    expect(() => publish({ ...ordinary(), ...delta })).toThrow('invalid_result');
  })
);
test('combined response cost trims findings below the logical cap', () =>
  withCall(async () => {
    const plan = ordinary();
    plan.sources[0].findings = Array(30).fill(finding);
    expect(envelope(plan).bytes).toBeLessThan(4096);
    const result = publish(plan);
    expect(result.structuredContent.security.findingsOmitted).toBe(30);
    expect(result.structuredContent.security.sources[0]).toMatchObject({ findingsOmitted: 30 });
    expect(result.structuredContent.payload).toEqual(plan.payload);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  }));
test('the wire and per-source ceilings stay fixed when the evidence pool is reduced', () => {
  const env = process.env;
  process.env = { ...env, MAX_EVIDENCE_TOKENS: '1' };
  clearEnvironmentCache();
  try {
    expect(withinLimits(4096, 24576, 9000000, 1, 800, 2000)).toBe(true);
    expect(withinLimits(1, 1, 1, 2, 1)).toBe(false);
  } finally {
    process.env = env;
    clearEnvironmentCache();
  }
});
test('cached literal publication serializes evidence once and meters every escaped byte', () =>
  withCall(async () => {
    const payload = structuredClone(literal);
    payload.matches[0].context = 'π"\\\u0000📚\n\ud800';
    findPage(payload);
    const before = scope().budget.used.resultBytes;
    const stringify = jest.spyOn(JSON, 'stringify');
    let traversals = 0;
    const result = (() => {
      try {
        return findPage(payload);
      } finally {
        traversals = stringify.mock.calls.filter(
          ([value]) => value?.matches || value?.payload || value?.structuredContent
        ).length;
        stringify.mockRestore();
      }
    })();
    expect(traversals).toBe(1);
    expect(scope().budget.used.resultBytes - before).toBe(jsonBytes(result));
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    expect(Result.parse(result.structuredContent)).toEqual(result.structuredContent);
  }));
test.each([
  ['literal header', Result, 'security'],
  ['capability framing', Meta, '_meta'],
] as const)('warm calls reuse validated and serialized %s', (_name, schema, field) =>
  withCall(async () => {
    findPage(literal);
    const validate = jest.spyOn(schema, 'safeParse');
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      findPage(literal);
      expect(validate).not.toHaveBeenCalled();
      expect(stringify.mock.calls.some(([value]) => value?.[field])).toBe(false);
    } finally {
      stringify.mockRestore();
      validate.mockRestore();
    }
  })
);
test('ordinary literal path rejects undeclared nested fields after a valid call', () =>
  withCall(async () => {
    findPage(literal);
    const bad = structuredClone(literal);
    Object.assign(bad.matches[0], { raw: 'private' });
    expect(() => findPage(bad)).toThrow('invalid_result');
  }));

test('ordinary literal publication rechecks match linkage on every call', () =>
  withCall(async () => {
    findPage(literal);
    const changed = structuredClone(literal);
    changed.matches[0].sourceId = 's2';
    expect(() => findPage(changed)).toThrow('invalid_result');
  }));
test('cached framing follows current provider authorization and exact byte cost', async () => {
  const env = process.env;
  process.env = {
    ...env,
    ALLOW_SEARCH_DISCLOSURE: 'true',
    SEARCH_PROVIDER_URL: 'http://127.0.0.1:23456',
  };
  clearEnvironmentCache();
  try {
    await withCall(async () => {
      const first = findPage(literal);
      expect(first._meta.reasons.search).toBe('endpoint_denied');
      await authorizeEndpoints();
      const next = findPage(literal);
      expect(next._meta.reasons.search).toBeUndefined();
      expect(first._meta.reasons.search).toBe('endpoint_denied');
      expect(scope().budget.used.resultBytes).toBe(jsonBytes(first) + jsonBytes(next));
    });
  } finally {
    process.env = env;
    clearEnvironmentCache();
  }
});

describe('operator result limits', () => {
  const env = process.env;
  beforeEach(() => {
    process.env = { ...env };
    clearEnvironmentCache();
  });
  afterEach(() => {
    process.env = env;
    clearEnvironmentCache();
  });

  test.each([
    ['MAX_ENVELOPE_BYTES', 'envelopeBytes', 0, 2048, 4096],
    ['MAX_RESPONSE_BYTES', 'resultTextBytes', 1, 6000, 24576],
    ['MAX_RESPONSE_TOKENS', 'resultTokens', 5, 1200, 2000],
    ['MAX_SOURCE_TOKENS', 'sourceTokens', 4, 100, 800],
  ] as const)(
    '%s binds independently and callers can only lower it',
    async (key, unit, index, cap, max) => {
      process.env[key] = String(cap);
      const check = (limit: number) => {
        for (const delta of [-1, 0, 1]) {
          const costs: [number, number, number, number, number, number] = [1, 1, 1, 1, 1, 1];
          costs[index] = limit + delta;
          expect(withinLimits(...costs)).toBe(delta <= 0);
        }
      };
      check(cap);
      await withCall(
        async () => {
          check(cap);
          await withCall(async () => check(cap - 1), undefined, { [unit]: cap - 1 });
        },
        undefined,
        { [unit]: max }
      );
      for (const invalid of ['0', '1.5', 'bad', String(max + 1)]) {
        process.env[key] = invalid;
        clearEnvironmentCache();
        expect(validateEnvironment).toThrow(key);
      }
    }
  );

  test.each([
    { MAX_RESPONSE_BYTES: '3071', MAX_ENVELOPE_BYTES: '1024' },
    { MAX_RESPONSE_TOKENS: '767' },
    { MAX_ENVELOPE_BYTES: '1023' },
    { MAX_RESPONSE_BYTES: '3072', MAX_ENVELOPE_BYTES: '3073' },
  ])('startup rejects unsupported response combinations %j', settings => {
    Object.assign(process.env, settings);
    expect(validateEnvironment).toThrow('invalid_limit_combination');
  });

  test('the minimum supported response carries every fixed error', async () => {
    Object.assign(process.env, {
      MAX_RESPONSE_BYTES: '3072',
      MAX_RESPONSE_TOKENS: '768',
      MAX_ENVELOPE_BYTES: '1024',
      MAX_SOURCE_TOKENS: '1',
      MAX_EVIDENCE_TOKENS: '1',
    });
    await withCall(async () => {
      for (const code of toolErrorCodes) {
        const output = failure(null, { code });
        expect(output.structuredContent.error?.code).toBe(code);
        expect(jsonBytes(output)).toBeLessThanOrEqual(3072);
      }
    });
  });
});

test('retrieval fields and score provenance are closed at the public boundary', () => {
  const chunk = {
    sourceId: 's1',
    id: 'ab',
    text: 'match',
    scoreKind: 'merged_max',
    score: 1,
    sourceScores: [
      { id: 'a', score: 1 },
      { id: 'b', score: 0.8 },
    ],
  };
  const query = { query: 'match', outcome: 'hybrid_match', method: 'hybrid', results: [chunk] };
  const payload = { ...ordinary().payload, queries: [query] };
  expect(read.parse(payload)).toEqual(payload);
  expect(read.safeParse({ ...payload, metadata: {} }).success).toBe(false);
  for (const delta of [
    { method: undefined },
    { outcome: undefined },
    { outcome: 'no_relevant_content' },
    { note: 'untrusted prose' },
    { warnings: ['unknown'] },
    { metadata: {} },
    { results: [{ ...chunk, sourceScores: [{ id: 'a', score: 1, extra: true }] }] },
    { results: [{ ...chunk, scoreKind: 'unknown' }] },
  ])
    expect(read.safeParse({ ...payload, queries: [{ ...query, ...delta }] }).success).toBe(false);
  const link = { sourceId: 's1', link: 'https://example.com/', title: 'T', snippet: 'S' };
  expect(item.safeParse({ ...link, retrieval: { outcome: 'lexical_match' } }).success).toBe(false);
  expect(
    item.safeParse({
      ...link,
      retrieval: { outcome: 'no_match', method: 'lexical', note: 'no_match' },
    }).success
  ).toBe(false);
});
