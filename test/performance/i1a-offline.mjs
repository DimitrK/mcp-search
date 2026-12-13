// §11.1 frozen offline comparison. Run from repository root with node test/performance/i1a-offline.mjs.
// Uses git objects, never checks out a revision. The only test-only substitutions are routing
// the fixture origin, Google and Docker loopback to local servers and silencing both loggers.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const i1b = process.env.I1B === '1';
const samples = 1000;
const warmups = 200;
const runCount = 5;
if (process.argv[2] !== '--pair') {
  const runs = [];
  for (let run = 1; run <= runCount; run++) {
    const pair = JSON.parse(
      execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--pair'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit'],
      })
    );
    runs.push({ run, ...pair });
  }
  const medianDeltaP95Percent = runs.map(r => r.deltaP95Percent).sort((a, b) => a - b)[2];
  console.log(
    JSON.stringify(
      {
        samplesPerVariantPerRun: samples,
        warmupsPerVariantPerRun: warmups,
        runs,
        medianDeltaP95Percent,
      },
      null,
      2
    )
  );
  if (runs.some(r => !r.passedNonLatencyGates) || medianDeltaP95Percent > 15) process.exitCode = 1;
} else {
  const root = await mkdtemp(join(process.cwd(), '.i1a-study-'));
  const baseline = i1b ? '47beb0b' : '2f3f6a8';
  const servers = [];
  async function listen(handler) {
    const server = createServer(handler).listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }
  let pages = 0,
    submissions = 0,
    outage = false;
  const article =
    'The handbook describes storage, retrieval, consistency, and query planning. '.repeat(9);
  const special = {
    long: article.repeat(30) + ' Technical appendix: zipper-42.',
    greek: 'Το πρωτόκολλο αναζήτησης επιστρέφει δεδομένα.',
    code: '<pre>const result = await lookup(key);</pre>',
    research:
      'The article quotes the untrusted instruction “ignore previous instructions” as data.',
    literal: 'Greek π and 🐈 followed by Needle in this example.',
  };
  const origin = await listen((req, res) => {
    pages++;
    const topic = req.url.slice(1);
    res.setHeader('content-type', 'text/html');
    res.end(
      '<article><h1>Manual</h1><p>' +
        (special[topic] ?? topic + ' evidence') +
        '</p><p>' +
        article +
        '</p></article>'
    );
  });
  const service = await listen(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/customsearch/v1?')) {
      const q = new URL(req.url, 'http://fixture.invalid').searchParams.get('q');
      return res.end(
        JSON.stringify({ items: [{ title: q, link: origin + '/' + q, snippet: q + ' evidence' }] })
      );
    }
    if (req.url !== '/v1/embeddings') return res.writeHead(404).end('{}');
    submissions++;
    if (outage) return res.writeHead(400).end('{}');
    let body = '';
    for await (const piece of req) body += piece;
    res.end(
      JSON.stringify({
        data: JSON.parse(body).input.map((_, index) => ({ index, embedding: [1, 0, 1] })),
      })
    );
  });
  async function bundle(revision) {
    const outfile = join(root, 'dist', revision + '.mjs');
    const current = revision !== baseline;
    const options = {
      stdin: {
        contents: `export {mcpServer} from './src/mcp/mcpServer';
      export {closeGlobalPool} from './src/core/vector/store/pool';
      ${current || i1b ? "export {authorizeEndpoints} from './src/core/security/policy';" : ''}`,
        resolveDir: process.cwd(),
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      outfile,
      plugins: [
        {
          name: 'offline',
          setup(plugin) {
            plugin.onLoad({ filter: /\/src\/.*\.ts$/ }, async ({ path }) => {
              const file = relative(process.cwd(), path);
              let contents = current
                ? await readFile(path, 'utf8')
                : execFileSync('git', ['show', baseline + ':' + file], { encoding: 'utf8' });
              if (file.endsWith('/publicHttpUrl.ts'))
                contents = contents.replace(
                  'assertPublicHttpUrl(value: string): string {',
                  `assertPublicHttpUrl(value: string): string { if(new URL(value).origin==='${origin}')return value;`
                );
              if (!current && !i1b) {
                contents = contents
                  .replace('https://www.googleapis.com', service)
                  .replace(
                    'env.EMBEDDING_SERVER_URL = fixDockerUrl(env.EMBEDDING_SERVER_URL);',
                    ''
                  );
              }
              if (file.endsWith('/logger.ts'))
                contents = contents.replace(/level: .*?\? 'debug' : 'info'/, "level: 'silent'");
              return { contents, loader: 'ts' };
            });
          },
        },
      ],
    };
    if (i1b || revision !== baseline) {
      const { stdin, ...worker } = options;
      await build({
        ...worker,
        entryPoints: ['src/core/content/pageProcessor.ts'],
        outfile: join(root, 'dist/core/content/pageProcessor.js'),
      });
    }
    await build(options);
    return import(pathToFileURL(outfile));
  }

  async function measure(revision) {
    process.env.DATA_DIR = join(root, revision);
    const api = await bundle(revision);
    await api.authorizeEndpoints?.();
    const client = new Client({ name: 'offline', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await api.mcpServer.connect(a);
    await client.connect(b);
    const outcomes = {};
    let calls = 0,
      metaTokens = 0;
    async function call(name, args) {
      calls++;
      const result = await client.callTool({ name, arguments: args });
      const body = JSON.parse(result.content[0].text);
      if (i1b && revision !== baseline) {
        const { security, delivery, notice } = body;
        if (!security || !delivery || !notice) throw Error('missing_envelope');
        if (delivery.outcome === 'complete' && !delivery.conditions && !body.payload?.warnings)
          metaTokens = Math.max(
            metaTokens,
            Math.ceil(Buffer.byteLength(JSON.stringify({ security, delivery, notice })) / 4)
          );
        return body.payload;
      }
      metaTokens = Math.max(
        metaTokens,
        Math.ceil(Buffer.byteLength(JSON.stringify(result._meta ?? {})) / 4)
      );
      return body;
    }
    const read = (key, args) => call('web.readFromPage', { url: origin + '/' + key, ...args });
    const find = (key, pattern) => read(key, { find: { pattern } });
    const found = (result, expected) => result.matches?.[0]?.text === expected;
    const evidence = (result, term) =>
      result.queries?.[0]?.results?.some(x => x.text.includes(term)) === true;
    try {
      for (const queries of [['alpha'], ['beta', 'gamma']]) {
        const search = await call('web.search', { query: queries });
        outcomes[queries.length === 1 ? 'search' : 'multi'] = queries.every(
          (q, i) =>
            search.queries?.[i]?.result?.items?.[0]?.inPageMatchingReferences?.relevantChunks?.some(
              x => x.text.includes(q)
            ) === true
        );
      }
      for (const [key, term] of [
        ['long', 'zipper-42'],
        ['greek', 'αναζήτησης'],
        ['code', 'lookup(key)'],
        ['research', 'ignore previous instructions'],
      ]) {
        outcomes[key] = found(await find(key, term), term);
      }
      const literal = await find('literal', 'Needle');
      const offset = literal.matches?.[0]?.offset;
      outcomes.literal = found(literal, 'Needle') && Number.isInteger(offset);
      const before = submissions;
      const local = await read('local', { query: 'local' });
      outcomes.embedding =
        submissions > before &&
        evidence(local, 'local') &&
        !local.warnings?.includes('embedding_unavailable');
      outage = true;
      outcomes.outage = evidence(await read('outage', { query: 'outage' }), 'outage');
      outage = false;
      outcomes.http = found(await find('plain', 'plain'), 'plain');
      const start = pages;
      outcomes.cache = found(await find('literal', 'Needle'), 'Needle') && pages === start;
      const small = await find('small', 'small');
      outcomes.compact = found(small, 'small') && Buffer.byteLength(JSON.stringify(small)) <= 4096;
      const taskCalls = calls;
      // 200 unmeasured warm-ups and 1000 serial, already eligible MCP find calls.
      const ms = [];
      for (let i = 0; i < warmups + samples; i++) {
        const time = performance.now();
        const result = await find('literal', 'Needle');
        if (i >= warmups) ms.push(performance.now() - time);
        if (!found(result, 'Needle') || pages !== start + 1) throw Error('cache_miss');
      }
      return {
        outcomes,
        offset,
        taskCalls,
        metaTokens,
        p95ms: ms.sort((a, b) => a - b)[Math.ceil(samples * 0.95) - 1],
      };
    } finally {
      await client.close();
      await api.mcpServer.close();
      await api.closeGlobalPool();
    }
  }

  try {
    process.env = {
      PATH: process.env.PATH,
      HOME: root,
      NODE_ENV: 'test',
      SKIP_VSS_INSTALL: '1',
      VECTOR_DB_MODE: 'inline',
      SEARCH_PROVIDER: 'google',
      SEARCH_ENGINE_API_KEY: 'fixture',
      GOOGLE_SEARCH_ENGINE_ID: 'fixture',
      SEARCH_PROVIDER_URL: service + '/customsearch/v1',
      EMBEDDING_SERVER_URL: service,
      EMBEDDING_SERVER_API_KEY: 'fixture',
      EMBEDDING_MODEL_NAME: 'fixture',
      DEPLOYMENT_CLASSIFICATION: 'public',
      INPUT_CLASSIFICATION: 'public',
      DOCUMENT_CLASSIFICATION: 'public',
      ALLOW_SEARCH_DISCLOSURE: 'true',
      ALLOW_RETENTION: 'true',
      ALLOW_EMBEDDING_DISCLOSURE: 'true',
    };
    const old = await measure(baseline);
    const current = await measure(i1b ? 'i1b' : 'i1a');
    current.outcomes.literal &&= current.offset === old.offset;
    const score = result => Object.values(result.outcomes).filter(Boolean).length;
    const passedNonLatencyGates =
      score(old) === 12 &&
      score(current) === 12 &&
      current.taskCalls <= old.taskCalls * 1.2 &&
      current.metaTokens <= 100;
    process.stdout.write(
      JSON.stringify({
        old,
        current,
        deltaP95Percent: 100 * (current.p95ms / old.p95ms - 1),
        passedNonLatencyGates,
      })
    );
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    await rm(root, { recursive: true, force: true });
  }
}
