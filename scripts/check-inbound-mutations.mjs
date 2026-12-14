import { spawnSync } from 'node:child_process';
import process from 'node:process';
import console from 'node:console';
import jestConfig from '../jest.config.js';
import { readFileSync } from 'node:fs';
import { tsImport } from 'tsx/esm/api';
const { corpus } = await tsImport('../test/fixtures/inbound.ts', import.meta.url);
const cov = 'src/core/security/inbound/coverage',
  replay = 'src/core/security/inbound/replay',
  fields = 'src/core/security/inbound/fields',
  scan = 'src/core/security/inbound/scanner',
  uni = 'src/core/security/inbound/unicode',
  pub = 'src/mcp/results/publish',
  env = 'src/mcp/results/envelope',
  log = 'src/utils/logger',
  metrics = 'test/integration/inboundObservation.test',
  replacements = 'test/integration/securityI3.test';

// Change only the hypothetical decision. Keep coverage, findings, the actual
// policy decision and delivery intact. Require the named case itself to fail.
function wrongDecision(id, condition, target, wrong = false) {
  const decision = 'positive ? true : complete ? false : null';
  return ['decision-' + id, cov, decision, `(${condition}) ? ${wrong} : ${decision}`, target];
}
const aliases = 'search aliases preserve separate text and metadata observations';
const screenshot = 'literal context is positive and screenshot inspection remains unknown';
const article = 'the field guide keeps its decision and records the raw role span';
const partial = 'an unavailable decoder leaves delivery intact, other text inspected true';
const equalCoverage =
  'replay distinguishes different findings and omission counts at equal coverage';

function coordinates(name, offset, target) {
  const at = 'f.start === ' + offset;
  const representation = "f.modality === 'text' ? 'extracted_text' : 'metadata'";
  // The contract rejects every other unit before publication. Corrupt only
  // the validated finding seen by the assertion so a schema throw cannot kill it.
  const codes = 'expect(visible.map(f => f.code)).toEqual(codes);';
  return [
    ['offset-' + name, cov, 'offset: f.start,', `offset: ${at} ? f.start + 1 : f.start,`, target],
    [
      'length-' + name,
      cov,
      'length: f.end - f.start,',
      `length: f.end - f.start + Number(${at}),`,
      target,
    ],
    [
      'representation-' + name,
      cov,
      representation,
      `${at} ? 'ocr_text' : ${representation}`,
      target,
    ],
    [
      'unit-' + name,
      replacements,
      codes,
      `${codes} if (visible[0]?.offset === ${offset}) visible[0].unit = 'utf8';`,
      target,
    ],
  ];
}
const deferred = 'replay separates omitted findings from an unknown deferred source';
const ceiling = 'the 5046-byte ceiling preserves coverage and counts the omitted finding';
const labelled = 'labelled metrics include omission-only detections and both serialized copies';
const positives = corpus.filter(entry => entry.positive);
if (positives.length !== 15) throw Error('Expected all 15 positive decision controls');
const runs = [
  ['control', cov, 'const jobs:', 'const jobs:'],
  ['retention', replay, 'if (recent.size > 1024)', 'if (false)'],
  ['refresh', replay, 'recent.delete(id);', ''],
  [
    'admission-refresh',
    replay,
    'recent.delete(id);',
    'if (original !== admitted && recent.has(id)) return; recent.delete(id);',
    'same-cap replay refreshes both identities after removing source at index 0',
  ],
  [
    'rejection-ledger',
    pub,
    "if (plan.inspection && !matchesInspection(plan)) throw new ControlError('inspection_failed');",
    "if (plan.inspection && !matchesInspection(plan)) { scope().budget.meter('resultBytes', 1); throw new ControlError('inspection_failed'); }",
    'rejected inspections preserve the empty and populated publication ledger',
  ],
  ['auto-flush', cov, 'if (times.length >= 256) flushObservations();', ''],
  ['shutdown', 'src/cli', 'flushObservations();', ''],
  ['timing', cov, 'Math.round((performance.now() - start) * 1000)', '0'],
  ['identity-version', replay, '.update(version)', ''],
  ['identity-text', replay, '[s, hash]', '[s, null]'],
  [
    'record-policy',
    cov,
    '    policyVersion,\n    scannerMicros:',
    "    policyVersion: 'unversioned',\n    scannerMicros:",
  ],
  ['record-decisions', cov, 'positive ? true : complete ? false : null', 'false'],
  ['record-omitted', cov, ' || source.findingsOmitted > 0', ''],
  [
    'record-publication',
    pub,
    'recordObservation(plan.sources, inspection, original, delivered);',
    '',
  ],
  ['overflow-count', cov, 'report.findingsOmitted++;', 'void 0;'],
  ['pretrim-cap', cov, 'findings.length >= 64', 'false'],
  [
    'trim',
    pub,
    'trimFindings(observed, () => assemble(plan, false, image, sources).ok);',
    'void 0;',
  ],
  [
    'fallback',
    pub,
    'if (!candidate.ok && !plan.inspection && assemble(plan, false, image).ok)',
    'if (false)',
  ],
  [
    'decision-separation',
    env,
    'const denied = plan.sources.filter',
    'const denied = sources.filter',
  ],
  [
    'image-coverage',
    cov,
    'coverage: { ...source.coverage },',
    "coverage: { ...source.coverage, image: 'complete' },",
  ],
  ['text-failed', cov, "coverage[kind] = 'failed';", "coverage[kind] = 'complete';"],
  [
    'text-partial',
    cov,
    "values.length ? 'complete' : 'partial'",
    "values.length ? 'complete' : 'complete'",
  ],
  ['empty-skip', cov, 'if (parts[kind].length) jobs.push', 'if (true) jobs.push'],
  [
    'metadata',
    cov,
    "for (const kind of ['text', 'metadata'] as const) {\n      if (parts[kind].length)",
    "for (const kind of ['text'] as const) {\n      if (parts[kind].length)",
  ],
  ['lf-offset', cov, 'field.length + 1', 'field.length'],
  ['read-title', fields, "'title' in payload ? payload.title : null", 'null'],
  ['headings', fields, "add(id ?? c.sourceId, 'metadata', ...(c.sectionPath ?? []));", ''],
  [
    'search-reference',
    fields,
    'chunks(item.inPageMatchingReferences?.relevantChunks ?? [], id);',
    'void 0;',
  ],
  ['search-snippet', fields, "add(id, 'text', item.snippet);", ''],
  ['requested-url', fields, "'requestedUrl' in payload ? payload.requestedUrl : null", 'null'],
  ['literal-context', fields, 'm.text, m.context', 'm.text'],
  ['unicode-bidi', uni, 'text.matchAll(/\\p{Bidi_Control}/gu)', '[]'],
  ['unicode-invisible', uni, 'text.matchAll(hidden)', '[]'],
  ['emoji-join', uni, 'text.matchAll(hidden)', 'text.matchAll(/[\\p{Cf}]/gu)'],
  ['unicode-mixed', uni, 'lookalikes.test(m[0])', 'false'],
  ['instruction', scan, 'of patterns) {', 'of patterns.slice(1)) {'],
  ['role', scan, 'of patterns) {', "of patterns.filter(p=>p[0]!=='role_marker')) {"],
  ['tool', scan, 'of patterns) {', 'of patterns.slice(0,2)) {'],
  ['quotes', scan, 'const analysis = examples(text);', 'const analysis = text;'],
  ['base64', scan, 'analysis.matchAll(blob)', '[]'],
  [
    'escaped',
    scan,
    'return value <= 0x10ffff ? String.fromCodePoint(value) : token;',
    'return token;',
  ],
  ['entity', scan, 'return decodeHTMLStrict(token);', 'return token;'],
  ['percent', scan, 'return decodeURIComponent(token);', 'return token;'],
  ['encoded-end', scan, 'copy?.ends[end - 1] ?? end', 'end'],
  ['encoded-start', scan, 'copy?.starts[start] ?? start', 'start'],
  ['range-order', cov, 'f.end <= f.start ||', ''],
  ['notice', env, "' Images excluded from checks.'", "' Inspection incomplete.'"],
  ['finite-metrics', log, ' && Number.isFinite(value)', ''],
  ['metric-hook', log, 'metrics.add(event);', ''],
  ['log-default', log, 'log = getLogger()', 'log = {info:()=>{}} as any'],
  [
    'token-measure',
    metrics,
    'encode(JSON.stringify(result)).length - encode(JSON.stringify(before)).length',
    '1',
  ],
  [
    'delivery-copy',
    pub,
    'let candidate = assemble(plan, true, image, sources);',
    "if(plan.payload?.queries?.[0]?.results?.[0]) plan.payload.queries[0].results[0].text = 'changed'; let candidate = assemble(plan, true, image, sources);",
  ],
  ...positives.map(({ id, text }) =>
    wrongDecision(
      id,
      `input.get(source.sourceId)?.text[0] === ${JSON.stringify(text)}`,
      'delivery, decision and exact codes for ' + id
    )
  ),
  wrongDecision(
    'article',
    "findings[0]?.code === 'role_marker' && findings[0].start === 26",
    article
  ),
  wrongDecision('alias-text', "sources.length > 1 && findings[0]?.modality === 'text'", aliases),
  wrongDecision('alias-metadata', "findings[0]?.modality === 'metadata'", aliases),
  wrongDecision('literal', "payload && 'matches' in payload && positive", screenshot),
  wrongDecision('screenshot', "payload && 'capture' in payload", screenshot, true),
  wrongDecision('overflow', 'report.findingsOmitted > 0', deferred),
  wrongDecision('deferred', "source.decision === 'defer'", deferred),
  wrongDecision('metrics', 'complete && !positive', labelled, true),
  wrongDecision('partial', "coverage.text === 'partial' && positive", partial),
  wrongDecision('ceiling', 'input.get(source.sourceId)?.text[0]?.length === 1780', ceiling),
  [
    'wire-decision',
    cov,
    'coverage: report.coverage,',
    "decision: 'allow', coverage: report.coverage,",
    labelled,
  ],
  ['wire-omissions', cov, 'findingsOmitted++;\n      continue;', 'continue;', ceiling],
  ['trim-omissions', env, 'source.findingsOmitted += source.findings.length;', 'void 0;', deferred],
  ['unknown-rate', cov, 'flagged / (total - unknown)', 'flagged / total', deferred],
  [
    'metric-omissions',
    replacements,
    'visible + security.findingsOmitted > 0',
    'visible > 0',
    labelled,
  ],
  [
    'identity-coverage',
    replay,
    '[coverage, findings, findingsOmitted]',
    '[findings, findingsOmitted]',
    'replay isolates inspections of identical input in forward order',
  ],
  [
    'identity-findings',
    replay,
    '[coverage, findings, findingsOmitted]',
    '[coverage, findingsOmitted]',
    equalCoverage,
  ],
  [
    'identity-omissions',
    replay,
    '[coverage, findings, findingsOmitted]',
    '[coverage, findings]',
    equalCoverage,
  ],
  [
    'identity-direct',
    replay,
    'if (plan) published.set(plan, id);',
    '',
    'direct publications retain their own inspection when a clone is ambiguous',
  ],
  ...coordinates('article', 26, article),
  ...coordinates('alias', 6, aliases),
  ...coordinates('literal', 2, screenshot),
  ...coordinates('partial', 5, partial),
  ...coordinates('alias-metadata', 0, aliases),
  [
    'original-admission',
    replay,
    'plan && plan.sources !== sources ? binding(plan.sources) : admitted',
    'admitted',
    'direct admission binds six inputs to five reports when source at index 5 drops',
  ],
  [
    'reduced-admission',
    replay,
    ' && !admitted.startsWith(lookup)',
    '',
    'direct admission binds six inputs to five reports when source at index 0 drops',
  ],
  [
    'delivered-admission',
    replay,
    ' && visible !== lookup',
    '',
    'direct admission refreshes and evicts a clipped and reduced reconstruction with its original',
  ],
  [
    'ambiguous-admission',
    replay,
    'if (match) return;',
    'if (match) return match;',
    'distinct originals with the same delivered prefix leave the reconstruction ambiguous',
  ],
  [
    'property-order',
    replay,
    'canonical([coverage, findings, findingsOmitted])',
    'JSON.stringify([coverage, findings, findingsOmitted])',
    'equivalent coverage properties refresh one observation',
  ],
  [
    'inspection-binding',
    pub,
    'plan.inspection && !matchesInspection(plan)',
    'false',
    'direct publication refuses a prior inspection for different text on the same source',
  ],
  [
    'projection-binding',
    replay,
    ' && binding.projected === digest',
    '',
    'a selected search cannot transfer its earlier inspection to edited evidence',
  ],
  ...[50, 150].map(ms => [
    'deadline-' + ms,
    cov,
    'Math.min(100, Math.floor(deadline',
    'Math.min(' + ms + ', Math.floor(deadline',
    'production watchdog requests exactly 100 ms and interrupts a 165 ms scan',
  ]),
];
// Look only at the error header for timeouts. A matcher diff can contain
// "timeout" (including the exact VM deadline), and stacks can quote expect().
function failureKind({ failureMessages, failureDetails }) {
  const headers = failureMessages.map(message => message.split('\n', 1)[0]);
  if (
    headers.some(header =>
      /Exceeded timeout of \d+ ms|timeout \(timeout: \d+(?:\.\d+)?ms\)|^TimeoutError:|Script execution timed out after/i.test(
        header
      )
    )
  )
    return 'timeout';
  if (
    failureDetails?.some(detail => detail?.matcherResult) ||
    headers.some(header => /^(?:Error: )?expect\(/.test(header))
  )
    return 'assertion';
  return 'other';
}

// One edit per Jest process. Count only failed expectations, never syntax,
// import or setup errors. The control must be green with all tests present.
let count;
for (const [id, path, from, to, target] of runs) {
  if (id !== 'control' && process.argv.length > 2 && !process.argv.includes(id)) continue;
  const src = readFileSync(path + '.ts', 'utf8');
  if (src.split(from).length !== 2) throw Error('Missing or ambiguous edit: ' + id);
  const config = {
    ...jestConfig,
    transform: {
      ['/' + path.replaceAll('.', '\\.') + '\\.ts$']: [
        '<rootDir>/test/fixtures/settlementMutation.cjs',
        { edits: [[from, to]] },
      ],
      ...jestConfig.transform,
      '^.+\\.ts$': ['ts-jest', { isolatedModules: true, tsconfig: 'tsconfig.json' }],
    },
  };
  const p = spawnSync(
    process.execPath,
    [
      'node_modules/jest/bin/jest.js',
      '--config',
      JSON.stringify(config),
      '--silent',
      '--runInBand',
      '--json',
      '--runTestsByPath',
      metrics + '.ts',
      'test/integration/inboundAdmission.test.ts',
      replacements + '.ts',
      'test/unit/core/security/inbound.test.ts',
    ],
    { encoding: 'utf8', maxBuffer: 10e6 }
  );
  const result = JSON.parse(p.stdout.trim().split('\n').at(-1));
  const cases = result.testResults.flatMap(t => t.assertionResults);
  const failures = { assertion: [], timeout: [], other: [] };
  for (const test of cases) {
    if (test.status === 'failed') failures[failureKind(test)].push(test.fullName);
  }
  const { assertion, timeout, other } = failures;
  const hit = names => (target ? names.includes(target) : names.length > 0);
  const kill = hit(assertion) ? 'assertion' : hit(timeout) ? 'timeout' : 'none';
  console.log(
    id,
    JSON.stringify({
      passed: result.numPassedTests,
      failed: result.numFailedTests,
      assertions: assertion.length,
      timeouts: timeout.length,
      kill: id === 'control' ? undefined : kill,
      target,
      targetFailed: target && hit(assertion),
      first: assertion[0],
      failedCases: assertion,
      timeoutCases: timeout,
      otherFailures: other,
    })
  );
  if (id === 'control') {
    if (p.status !== 0 || !cases.length || cases.some(test => test.status !== 'passed'))
      throw Error(p.stderr || 'Incomplete mutation control');
    count = result.numPassedTests;
    for (const [, , , , name] of runs) {
      if (name && !cases.some(test => test.fullName === name))
        throw Error('Missing replacement test: ' + name);
    }
  } else if (result.numTotalTests !== count || kill !== 'assertion') {
    // A timeout is useful diagnostic evidence but never satisfies the gate.
    process.exitCode = 1;
  }
}
