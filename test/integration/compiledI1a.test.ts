import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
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
