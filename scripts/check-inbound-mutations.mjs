import { spawnSync } from 'node:child_process';
import jestConfig from '../jest.config.js';
import { readFileSync } from 'node:fs';
const cov = 'src/core/security/inbound/coverage',
  scan = 'src/core/security/inbound/scanner',
  uni = 'src/core/security/inbound/unicode',
  pub = 'src/mcp/results/publish',
  env = 'src/mcp/results/envelope',
  log = 'src/utils/logger',
  metrics = 'test/integration/inboundObservation.test';
const runs = [
  ['control', cov, 'const jobs:', 'const jobs:'],
  ['retention', cov, 'if (recent.size > 1024)', 'if (false)'],
  ['refresh', cov, 'recent.delete(id);', ''],
  ['auto-flush', cov, 'if (times.length >= 256) flushObservations();', ''],
  ['shutdown', 'src/cli', 'flushObservations();', ''],
  ['timing', cov, 'Math.round((performance.now() - start) * 1000)', '0'],
  ['identity-version', cov, '.update(version)', ''],
  ['identity-text', cov, '[s, hash]', '[s, null]'],
  [
    'record-policy',
    cov,
    '    policyVersion,\n    scannerMicros:',
    "    policyVersion: 'unversioned',\n    scannerMicros:",
  ],
  ['record-decisions', cov, 'positive ? true : complete ? false : null', 'false'],
  ['record-omitted', cov, ' || source.findingsOmitted > 0', ''],
  ['record-publication', pub, 'recordObservation(plan.sources, inspection);', ''],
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
  ['read-title', cov, "'title' in payload ? payload.title : null", 'null'],
  ['headings', cov, "add(id ?? c.sourceId, 'metadata', ...(c.sectionPath ?? []));", ''],
  [
    'search-reference',
    cov,
    'chunks(item.inPageMatchingReferences?.relevantChunks ?? [], id);',
    'void 0;',
  ],
  ['search-snippet', cov, "add(id, 'text', item.snippet);", ''],
  ['requested-url', cov, "'requestedUrl' in payload ? payload.requestedUrl : null", 'null'],
  ['literal-context', cov, 'm.text, m.context', 'm.text'],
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
];
// One edit per Jest process. Count only failed expectations, never syntax,
// import or setup errors. The control must be green with all tests present.
let count;
for (const [id, path, from, to] of runs) {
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
      'test/unit/core/security/inbound.test.ts',
    ],
    { encoding: 'utf8', maxBuffer: 10e6 }
  );
  const result = JSON.parse(p.stdout.trim().split('\n').at(-1));
  const fails = result.testResults
    .flatMap(t => t.assertionResults)
    .filter(a => a.status === 'failed');
  const assertions = fails.filter(a => a.failureMessages.join('').includes('expect('));
  if (id === 'control') {
    if (p.status !== 0) throw Error(p.stderr);
    count = result.numPassedTests;
  } else if (result.numTotalTests !== count || !assertions.length) process.exitCode = 1;
  console.log(
    id,
    JSON.stringify({
      passed: result.numPassedTests,
      failed: fails.length,
      assertions: assertions.length,
      first: assertions[0]?.fullName,
    })
  );
}
