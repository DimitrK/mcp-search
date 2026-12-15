import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
// The assertions consume plain stdout, including Node's formatting of numbers and booleans.
function run(file: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) {
  return execute(file, args, {
    ...options,
    env: { ...(options.env ?? process.env), FORCE_COLOR: '0' },
  });
}

let root: string;
beforeAll(async () => {
  // Exercise the real multi-entry build without depending on an existing dist.
  root = await mkdtemp(join(process.cwd(), '.compiled-i1a-'));
  for (const path of ['build.mjs', 'src', 'package.json', 'scripts']) {
    await cp(path, join(root, path), { recursive: true });
  }
  await run(process.execPath, ['build.mjs'], { cwd: root });
});
afterAll(async () => {
  await rm(root, { force: true, recursive: true });
});

test('compiled extraction spends the importing entry point budget', async () => {
  const { stdout } = await run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {withCall,scope} from './dist/core/security/budget.js';
    import {extractContent} from './dist/core/content/htmlContentExtractor.js';
    const extract = () => extractContent('<main>needle</main>', 'https://example.test/');
    await withCall(async () => {
      await extract();
      console.log(scope().budget.used.textBytes);
    });
    try { await withCall(extract, undefined, {textBytes:1}); }
    catch (error) { console.log(error.message); }
  `,
    ],
    { cwd: root }
  );
  expect(stdout.trim()).toMatch(/^[1-9]\d+\nlimit_exceeded$/);
});

test('compiled capability registry sees the embedding pin from the policy entry point', async () => {
  const { stdout } = await run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {authorizeEndpoints} from './dist/core/security/policy.js';
    import {capabilityState} from './dist/core/security/capabilities.js';
    console.log(capabilityState().capabilities.semanticSearch);
    await authorizeEndpoints();
    console.log(capabilityState().capabilities.semanticSearch);
  `,
    ],
    { cwd: root, env: { ...process.env, ...approved } }
  );
  expect(stdout.trim()).toBe('false\ntrue');
});

const approved = {
  DEPLOYMENT_CLASSIFICATION: 'public',
  INPUT_CLASSIFICATION: 'public',
  DOCUMENT_CLASSIFICATION: 'public',
  ALLOW_RETENTION: 'true',
  ALLOW_EMBEDDING_DISCLOSURE: 'true',
  ALLOW_SEARCH_DISCLOSURE: 'false',
  EMBEDDING_SERVER_URL: 'http://127.0.0.1:8080',
  EMBEDDING_MODEL_NAME: 'fixture',
  VECTOR_DB_MODE: 'inline',
};

const page = 'https://example.test/record';
async function script(name: string, settings: NodeJS.ProcessEnv, status = 200) {
  const inputs: string[][] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const input: string[] = JSON.parse(body).input;
    inputs.push(input);
    res
      .writeHead(status)
      .end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  try {
    const output = await run(
      process.execPath,
      [
        '--import',
        join(process.cwd(), 'test/fixtures/scriptPage.mjs'),
        'scripts/' + name + '.mjs',
        page,
        ...(name === 'run-extract-content' ? ['--chunk', '--embed', '--quiet'] : []),
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          ...approved,
          JEST_WORKER_ID: '',
          EMBEDDING_SERVER_URL: endpoint,
          ...settings,
        },
      }
    ).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      ({ code, stdout, stderr }) => ({ code, stdout, stderr })
    );
    return { ...output, inputs };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('embedding script authorizes storage, query and reporting submissions', async () => {
  const data = await mkdtemp(join(root, 'success-'));
  const result = await script('run-extract-content', { DATA_DIR: data });
  expect(result.inputs.map(batch => batch.length)).toEqual([1, 1, 1]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('"vectorStorageTested": true');
});

test('embedding script shares two input slots across storage, query and reporting', async () => {
  const data = await mkdtemp(join(root, 'limit-'));
  const result = await script('run-extract-content', { DATA_DIR: data, MAX_EMBEDDING_INPUTS: '2' });
  expect(result.inputs.map(batch => batch.length)).toEqual([1, 1]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('limit_exceeded');
});

// Inspect physical rows from a new process. No process-local eligibility
// decision or retrieval filter can conceal deletion of a pre-existing row.
async function records(data: string, seed = false) {
  const { stdout } = await run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {getPool,closeGlobalPool} from './dist/core/vector/store/pool.js';
    import {replaceChunksForUrl} from './dist/core/vector/store/chunks.js';
    import {promisifyAll} from './dist/core/vector/store/connection.js';
    if (${seed}) await replaceChunksForUrl('${page}', [{
      id:'original', text:'original text', tokens:2,embedding:[0,1]
    }],{document:{content_hash:'original hash'},embeddingConfig:{modelName:'fixture',dimension:2}});
    const pool=await getPool();
    const rows=await pool.withConnection(async conn=>[
      await promisifyAll(conn,'SELECT url,content_hash FROM documents'),
      await promisifyAll(conn,'SELECT url,id,text FROM chunks')
    ]);
    await closeGlobalPool();
    console.log(JSON.stringify(rows));
  `,
    ],
    { cwd: root, env: { ...process.env, ...approved, JEST_WORKER_ID: '', DATA_DIR: data } }
  );
  return JSON.parse(stdout.trim().split('\n').at(-1)!);
}

const originalRows = [
  [{ url: page, content_hash: 'original hash' }],
  [{ url: page, id: 'original', text: 'original text' }],
];

test('unknown stateless fetch preserves the original document and chunk', async () => {
  const data = await mkdtemp(join(root, 'unknown-'));
  expect(await records(data, true)).toEqual(originalRows);
  const result = await script('run-fetch-once', {
    DATA_DIR: data,
    INPUT_CLASSIFICATION: 'unknown',
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('fixture needle');
  expect(await records(data)).toEqual(originalRows);
});

test('failed embedding preserves the original document and chunk', async () => {
  const data = await mkdtemp(join(root, 'failure-'));
  expect(await records(data, true)).toEqual(originalRows);
  const result = await script('run-extract-content', { DATA_DIR: data }, 400);
  expect(result.inputs).toHaveLength(1);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('HTTP 400');
  expect(await records(data)).toEqual(originalRows);
});

test.each(['run-fetch-once', 'run-extract-content'])(
  '%s successful write cleans only the invocation database',
  async name => {
    const data = await mkdtemp(join(root, 'written-'));
    const temp = await mkdtemp(join(root, 'scratch-'));
    expect(await records(data, true)).toEqual(originalRows);
    const result = await script(name, { DATA_DIR: data, TMPDIR: temp, TEMP: temp });
    expect(result.code).toBe(0);
    expect(await records(data)).toEqual(originalRows);
    expect(
      (await (await import('node:fs/promises')).readdir(temp)).filter(name =>
        name.startsWith('mcp-search-')
      )
    ).toEqual([]);
  }
);

test.each(['thread', 'process'])(
  '%s worker smoke preserves a pre-existing smoke table',
  async mode => {
    const data = await mkdtemp(join(root, 'configured-'));
    const temp = await mkdtemp(join(root, 'smoke-'));
    const options = {
      cwd: root,
      env: {
        ...process.env,
        ...approved,
        DATA_DIR: data,
        TMPDIR: temp,
        TEMP: temp,
        JEST_WORKER_ID: '',
        VECTOR_DB_MODE: mode,
      },
    };
    const read = async (seed = false) => {
      const { stdout } = await run(
        process.execPath,
        [
          '-e',
          `
      import {dbAll, dbRun, closeDb} from './dist/core/vector/store/worker/db-client.js';
      try {
        if (${seed}) {
          await dbRun('CREATE TABLE __smoke(n INTEGER)');
          await dbRun('INSERT INTO __smoke VALUES (77)');
        }
        const exists = await dbAll("SELECT table_name FROM information_schema.tables WHERE table_name = '__smoke'");
        console.log(JSON.stringify(exists.length ? await dbAll('SELECT n FROM __smoke') : []));
      } finally { await closeDb(); }
    `,
        ],
        options
      );
      return JSON.parse(stdout.trim().split('\n').at(-1)!);
    };
    expect(await read(true)).toEqual([{ n: 77 }]);
    const { stdout } = await run(process.execPath, ['scripts/test-db-worker.mjs', mode], options);
    expect(stdout).toContain('n: 42');
    expect(await read()).toEqual([{ n: 77 }]);
    expect(stdout).not.toContain('n: 77');
    expect(
      (await (await import('node:fs/promises')).readdir(temp)).filter(name =>
        name.startsWith('mcp-search-')
      )
    ).toEqual([]);
  }
);

test('chunk-only script stops inside chunking at the configured ceiling', async () => {
  const invoke = (limit: string) =>
    run(
      process.execPath,
      [
        '--import',
        join(process.cwd(), 'test/fixtures/scriptPage.mjs'),
        'scripts/run-extract-content.mjs',
        page,
        '--chunk',
        '--quiet',
        '--max-tokens',
        '32',
      ],
      { cwd: root, env: { ...process.env, ...approved, MAX_CHUNKS: limit, TWO_PARAGRAPHS: '1' } }
    );
  const allowed = await invoke('2');
  expect(allowed.stderr).toContain('chunker returned 2');
  expect(allowed.stderr).toContain('charged 2 chunks');
  const denied = invoke('1');
  await expect(denied).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining('limit_exceeded'),
  });
  await expect(denied).rejects.toMatchObject({
    stderr: expect.not.stringContaining('chunker returned'),
  });
});
