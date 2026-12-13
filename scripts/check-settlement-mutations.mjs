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
    ['this.parent && !borrow', 'this.parent'],
    [
      '(budget.allowance || current.documentEmbedding) && current.parent',
      'budget.allowance && current.parent && !current.page',
    ],
  ],
  [
    'C2 #70',
    budget,
    'direct ranking publishes',
    [
      '(budget.allowance || current.documentEmbedding) && current.parent',
      'budget.allowance && current.parent && !current.page',
    ],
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
  [
    'C9 #65',
    read,
    'C9 one funded',
    ['requested.length > 1 && bytes >', 'queries.length > 1 && bytes >'],
  ],
  ['§9', evidence, '§9 rank', ['[preference, Infinity]', '[Infinity]']],
  [
    'C2 page slot alone',
    budget,
    'page-scoped settlement',
    ['this.parent && !borrow', 'this.parent'],
  ],
  [
    'C3 later partial',
    budget,
    'later partial windows',
    [
      'Math.floor(Math.min(width, available - offset) / batches[i])',
      'Math.floor(Math.min(width, available - offset) / batches[i]) % (i ? 100 : Infinity)',
    ],
  ],
  ['C4 query tie', evidence, 'C4 evidence ties', ['compare(a.query, b.query) ||', '']],
  [
    'C7 reconstructed',
    read,
    'C7 output retains',
    ['const owners = settlement.owners;', 'const owners = new Settlement(queries).owners;'],
  ],
  [
    '§9 web bypass',
    web,
    'web serialized evidence',
    ['    deliverEvidence(', '    if (false) deliverEvidence('],
  ],
  [
    'C6 #74',
    read,
    'unconfigured 304',
    ['unconfigured = admittedIndexDimension(url) === 0;', 'unconfigured = false;'],
  ],
  [
    'C2 #75',
    budget,
    'concurrent direct searches',
    ['this.parent && !borrow', 'this.parent && !borrow && (pages || !this.allowance)'],
  ],
  [
    'C2 #88',
    budget,
    'independent page allowances',
    ['this.parent && !borrow', 'this.parent && !borrow && (!pages || !this.allowance || page)'],
  ],
  [
    'C2 #76 lock',
    read,
    'same-URL owner releases',
    ["else signal.addEventListener('abort', finish, { once: true });", ''],
  ],
  [
    'C2 #76 transport',
    budget,
    'same-URL owner releases',
    ["signal?.addEventListener('abort', release, { once: true });", ''],
  ],
  [
    'C2 #77',
    budget,
    'shared document expiry',
    [
      '(budget.allowance || current.documentEmbedding) && current.parent',
      'budget.allowance && current.parent',
    ],
  ],
  [
    'C9 #78',
    budget,
    'C9 web settles',
    ['list.length <= ceilings.queries &&', 'list.length <= this.limits.queries &&'],
  ],
  [
    'C7 #79',
    budget,
    'failed transient embedding',
    ['if (!child.used.queries) child.queries(this.queries[index]);', ''],
  ],
  [
    '§9 #80',
    evidence,
    'web serialized evidence',
    [
      'allocate(selected, capacity, sourceLimit)',
      'allocate(selected, {bytes:responseBytes,tokens:responseTokens}, sourceLimit)',
    ],
  ],
  [
    'C7 #81',
    read,
    'direct output charges',
    [
      'if (requested.length && !budget.allowance)',
      'const requestedBytes = results.map(e=>outputBytes(e.results)); if (requested.length && !budget.allowance)',
    ],
    ['const bytes = outputBytes(entry.results);', 'const bytes = requestedBytes[i];'],
  ],
  [
    'C1 #82',
    evidence,
    'delivered text stays|web delivered escaped',
    ['allocate(selected, capacity, sourceLimit)', 'allocate(selected, capacity)'],
  ],
  [
    'C1 continuation #82',
    evidence,
    'C1 continuation',
    ['Math.min(grant, Math.floor(floor / sources.size))', 'Math.floor(floor / sources.size)'],
  ],
  [
    'C4 #83',
    evidence,
    'C4 evidence ties',
    ['compare(a.query, b.query)', 'a.query.localeCompare(b.query)'],
  ],
  [
    'C1 transfer #82',
    evidence,
    'delivered text stays|web delivered escaped',
    [
      'allocate(selected, capacity, sourceLimit)',
      'allocate(selected, capacity, new Set(rows.map(r=>r.occurrence)).size === 1 ? sourceTokens : sourceLimit)',
    ],
  ],
  ['C3 #84', budget, '1069/1070', ['child.reserveOutput(this.output[index] ?? 0);', '']],
  [
    'C3 asymmetric #84',
    budget,
    'asymmetric lexical reservation',
    ['budget.reserveOutput(required);', 'budget.reserveOutput(this.output.reduce((a,b)=>a+b,0));'],
  ],
  [
    'C3 partial #84',
    budget,
    'partial lexical reservation',
    [
      "Math.min(bytes, this.remaining('textBytes') + this.reservedText)",
      "bytes <= this.remaining('textBytes') + this.reservedText ? bytes : 0",
    ],
  ],
  ['C5 #85', web, 'sorted crawl progress', ['state.next / 3', 'index / 3']],
  [
    'C7 #86',
    budget,
    'direct owner positions',
    ['budgets: settlement.owners', 'budgets: settlement.slots.map(slot=>slot.child)'],
  ],
  [
    'C7 #87',
    'core/similarity/similaritySearchManager',
    'direct unconfigured search',
    ['await unconfiguredChunks(url, options)', 'undefined'],
  ],
];

const manager = 'core/similarity/similaritySearchManager';
const reviewMutations = [
  [
    'C2 #88 immediate only',
    budget,
    '#88',
    ['fromAllowance || !!this.allowance', '!!this.allowance'],
  ],
  [
    'C2 #88 reduced owner',
    budget,
    '#88',
    [
      'page.owner === this.parent',
      '(page.owner === this.parent || page.owner === this.parent?.parent)',
    ],
  ],
  [
    'C3 #84 preview',
    read,
    '#84',
    [
      'allocate({ ...responseFields(document), queries: preview })',
      'allocate({ queries: preview })',
    ],
  ],
  ['C7 #87 delivery', manager, '#87', ["if (bytes > owner.remaining('textBytes'))", 'if (false)']],
  [
    'C9 #91 batch',
    manager,
    '#91 shared read exhaustion returns',
    ['chunks = null;', 'throw error;'],
  ],
  ['C7 #92 duplicate', manager, '#92', ['if (!budgets[i] && this.has(query)) return;', '']],
  [
    'C7 #93 separator',
    manager,
    '#93',
    ["textBytes(chunk.sectionPath?.join('|'))", 'textBytes(chunk.sectionPath)'],
  ],
  [
    'C7 #93 code units',
    manager,
    '#93',
    ["textBytes(chunk.sectionPath?.join('|'))", "(chunk.sectionPath?.join('|').length ?? 0)"],
  ],
  [
    'C7 #87 whole list',
    manager,
    '#87',
    [
      'return deliverLexical(entry, owner);',
      `const bytes = entry.results.reduce((sum, chunk) =>
        sum + textBytes(chunk.text) + textBytes(chunk.sectionPath?.join('|')), 0);
      if (bytes > owner.remaining('textBytes')) {
        entry.results = [];
        entry.note = 'limit_exceeded';
      } else owner.charge('textBytes', bytes);
      return entry;`,
    ],
  ],
  [
    'C7 #92 zero payment',
    manager,
    '#92',
    [
      'if (payment < (payments.get(query) ?? 0))',
      'if (payment > 0 && payment < (payments.get(query) ?? 0))',
    ],
  ],
];

function replay(id, paths, pattern, edits, baseline, suite = 'settlementContract') {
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
      `test/integration/${suite}.test.ts`,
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
if (process.argv.includes('--round13-baseline')) {
  replay(
    'Round 13 controls',
    [
      budget,
      read,
      web,
      evidence,
      'core/similarity/retrieval',
      'core/similarity/similaritySearchManager',
    ],
    '#(7[4-9]|8[0-6])\\b',
    [],
    '0002ad6'
  );
} else if (process.argv.includes('--baseline')) {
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
  for (const [id, path, pattern, ...edits] of reviewMutations)
    if (process.argv.length === 2 || process.argv.includes(id))
      replay(id, [path], pattern, edits, undefined, 'settlementReview');
}
