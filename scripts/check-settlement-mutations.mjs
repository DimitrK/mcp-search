import { spawnSync } from 'node:child_process';
import jestConfig from '../jest.config.js';

const budget = 'core/security/budget';
const chunks = 'core/vector/store/chunks';
const read = 'handlers/readFromPage';
const web = 'handlers/webSearch';
const evidence = 'core/similarity/evidence';
const mutations = [
  ['C1', budget, 'C1 fixed', ['Math.floor(total / count)', 'total']],
  [
    'C2 #69',
    budget,
    'expired crawl',
    ['this.parent && !this.allowance', 'this.parent'],
    ['budget.allowance && current.parent', 'budget.allowance && current.parent && !current.page'],
  ],
  [
    'C2 #70',
    budget,
    'direct ranking publishes',
    ['budget.allowance && current.parent', 'budget.allowance && current.parent && !current.page'],
  ],
  ['C3 #72', budget, 'C3 a new rate', ["this.rate && unit === 'textBytes' && base < 400", 'false']],
  [
    'C3 time',
    budget,
    'C3 a new rate',
    ['Math.min(width, available - offset)', 'available % width || width'],
  ],
  ['C4', web, 'C4 link', ['left < right ? -1 : left > right ? 1 : a - b', 'a - b']],
  ['C5', web, 'C5 provider', ['state.warnings.add(warning)', 'void warning']],
  [
    'C6 #56',
    chunks,
    'exact threshold 0.5',
    ['[url, limit, query]', '[url, limit, query.map((n,i)=>i===0?n+2**-24:n)]'],
  ],
  ['C6 #63', chunks, 'unconfigured', ['opts?.embeddingConfig ? dimension : 0', 'dimension']],
  [
    'C7 #71',
    budget,
    'C7',
    ['a.query < b.query ? -1 : a.query > b.query ? 1 : a.index - b.index', 'a.index - b.index'],
  ],
  ['C8', evidence, 'C8 continuation', ['cursor: offset + delivered', 'cursor: offset']],
  ['C9 #65', read, 'C9 one funded', ['requested.length > 1', 'queries.length > 1']],
  ['§9', evidence, '§9 rank', ['[preference, Infinity]', '[Infinity]']],
];

function replay(id, paths, pattern, edits, baseline) {
  const key = '/src/(' + paths.join('|') + ')\\.ts$';
  const config = {
    ...jestConfig,
    transform: {
      [key]: ['<rootDir>/test/fixtures/settlementMutation.cjs', { baseline, edits }],
      ...jestConfig.transform,
      '^.+\\.ts$': ['ts-jest', { isolatedModules: true, tsconfig: 'tsconfig.json' }],
    },
  };
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/jest/bin/jest.js',
      '--config',
      JSON.stringify(config),
      '--silent',
      '--runInBand',
      '--json',
      '--runTestsByPath',
      'test/integration/settlementContract.test.ts',
      '-t',
      pattern,
    ],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
  );
  const summary = JSON.parse(result.stdout.trim().split('\n').at(-1));
  const failures = summary.testResults
    .flatMap(s => s.assertionResults)
    .filter(a => a.status === 'failed');
  if (
    result.status !== 1 ||
    !failures.length ||
    (!baseline && failures.some(a => !a.failureMessages.join('').includes('expect(')))
  ) {
    console.error(id, 'no verified assertion failure', result.stderr.slice(-1500));
    process.exitCode = 1;
  } else
    console.log(
      id,
      failures.length,
      'failed',
      summary.numPassedTests,
      'passed',
      failures.map(a => a.fullName).join(' | ')
    );
}
if (process.argv.includes('--baseline')) {
  replay(
    'Supplemental baseline',
    [
      budget,
      read,
      web,
      chunks,
      'core/vector/store/connection',
      'core/similarity/retrieval',
      'core/similarity/similaritySearchManager',
      'core/search/searchProvider',
    ],
    'C7 continuation|direct 304 duplicates|new unconfigured|bound batches|configured 304 output shares|subtracting distance|direct ranking preserves',
    [],
    '1906dc3'
  );
} else {
  for (const [id, path, pattern, ...edits] of mutations)
    if (process.argv.length === 2 || process.argv.includes(id)) replay(id, [path], pattern, edits);
}
