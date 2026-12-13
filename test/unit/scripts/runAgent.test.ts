import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { createServer } from 'node:http';
import { delimiter, resolve } from 'node:path';
import { promisify } from 'node:util';
import type OpenAI from 'openai';

type Completion = Pick<OpenAI.ChatCompletionMessage, 'role' | 'content' | 'tool_calls'>;
type CompletionRequest = OpenAI.ChatCompletionCreateParamsNonStreaming;

const fixtureBin = resolve(__dirname, '../../fixtures/agent-bin');
const agentScript = resolve(__dirname, '../../../scripts/run-agent.mjs');

// Leave time for the child watchdog to include diagnostics before Jest times out.
const childTimeout = 30_000;
const child = { execFile: promisify(execFile) };
function execute(url: string) {
  // A non-executable shim would silently fall through to the real npm on PATH.
  accessSync(resolve(fixtureBin, 'npm'), constants.X_OK);
  return child.execFile(process.execPath, [agentScript], {
    cwd: fixtureBin,
    env: {
      ...process.env,
      PATH: `${fixtureBin}${delimiter}${process.env.PATH ?? ''}`,
      LMSTUDIO_URL: url,
    },
    timeout: childTimeout,
  });
}
jest.setTimeout(childTimeout + 15_000);

let modelServer: ReturnType<typeof createServer> | undefined;

afterEach(async () => {
  jest.restoreAllMocks();
  if (!modelServer) return;
  const server = modelServer;
  modelServer = undefined;
  const closed = new Promise<void>((done, reject) => {
    server.close(error => (error ? reject(error) : done()));
  });
  server.closeAllConnections();
  await closed;
});

function toolCall(id: string, name: string, args: string): Completion {
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{ type: 'function', id, function: { name, arguments: args } }],
  };
}

async function stubModel(replies: Completion[]): Promise<{
  requests: CompletionRequest[];
  runAgent: () => Promise<{ stdout: string; stderr: string }>;
}> {
  const requests: CompletionRequest[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const message = replies[requests.length];
    requests.push(JSON.parse(body) as CompletionRequest);
    if (!message) {
      response.writeHead(400).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message }] }));
  });
  modelServer = server;
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP model endpoint');
  const runAgent = () =>
    execute(`http://127.0.0.1:${address.port}/v1`).catch(error => {
      const { code, signal, killed, stdout, stderr } = error;
      const message = [
        error.message.split('\n', 1)[0],
        `code=${code} signal=${signal} killed=${killed}`,
        `stdout\n${stdout || '<empty>'}`,
        `stderr\n${stderr || '<empty>'}`,
      ].join('\n');
      throw Object.assign(new Error(message, { cause: error }), {
        code,
        signal,
        killed,
        stdout,
        stderr,
      });
    });
  return { requests, runAgent };
}

test('the agent keeps its text tools and sends results back across multiple rounds', async () => {
  const first = toolCall('first', 'web.search', '{"query":"first query"}');
  const second = toolCall('second', 'web.search', '{"query":"second query"}');
  const { requests, runAgent } = await stubModel([
    first,
    second,
    { role: 'assistant', content: 'Final stub answer' },
  ]);

  const launch = jest.spyOn(child, 'execFile');
  const { stdout } = await runAgent();
  expect(stdout).toContain('Final stub answer');
  // Check the watchdog without sleeping under artificial contention.
  expect(launch.mock.calls.at(-1)?.[2]).toMatchObject({ timeout: 30_000 });
  expect(requests).toHaveLength(3);
  for (const request of requests) {
    expect(request.tool_choice).toBe('auto');
    expect(request.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'web.search',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
        },
      },
    ]);
  }
  const firstResult = {
    role: 'tool',
    tool_call_id: 'first',
    content: 'Stub result for first query',
  };
  expect(requests[1].messages).toEqual([...requests[0].messages, first, firstResult]);
  expect(requests[2].messages).toEqual([
    ...requests[1].messages,
    second,
    { role: 'tool', tool_call_id: 'second', content: 'Stub result for second query' },
  ]);
});

test.each([
  ['web.screenshot', '{}', 'Unknown text tool: web.screenshot'],
  ['web.search', '{', 'SyntaxError'],
])(
  'the agent exits with status 1 when rejecting %s with arguments %s',
  async (name, args, error) => {
    const { requests, runAgent } = await stubModel([toolCall('rejected', name, args)]);

    const result = await runAgent().catch(
      (failure: Error & { stdout: string; stderr: string }) => failure
    );
    expect(result).toMatchObject({
      code: 1,
      signal: null,
      killed: false,
      stdout: expect.stringContaining('Starting agent'),
      stderr: expect.stringContaining(error),
      message: expect.stringContaining(`stdout\n${result.stdout}\nstderr\n${result.stderr}`),
    });
    expect(requests).toHaveLength(1);
  }
);
