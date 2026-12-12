// @ts-check
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import OpenAI from 'openai';
import dotenv from 'dotenv';
import { Agent, fetch } from 'undici';

// Load environment variables from .env file
dotenv.config();

// --- Configuration ---
const LMSTUDIO_URL = process.env.LMSTUDIO_URL ?? 'http://127.0.0.1:2020/v1';
const MCP_SERVER_COMMAND = 'npm';
const MCP_SERVER_ARGS = ['run', 'dev'];

// --- Main Agent Logic ---
/** @returns {Promise<void>} */
async function main() {
  console.log('🚀 Starting agent...');

  // Initialize the MCP transport, which will spawn the server.
  /** @type {Record<string, string>} */
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) env[name] = value;
  }
  const mcpTransport = new StdioClientTransport({
    command: MCP_SERVER_COMMAND,
    args: MCP_SERVER_ARGS,
    env,
  });

  const mcpClient = new Client({
    name: 'mcp-search-agent',
    version: '1.0.0',
  });

  const modelSession = new Agent();
  try {
    const openai = new OpenAI({
      baseURL: LMSTUDIO_URL,
      apiKey: 'not-needed-for-lm-studio',
      // The SDK sends URLs and fetch options. Pair the dispatcher with its own fetch implementation.
      fetch: /** @type {NonNullable<import('openai').ClientOptions['fetch']>} */ (fetch),
      fetchOptions: { dispatcher: modelSession },
    });
    console.log('✅ Connected to LM Studio model.');

    await mcpClient.connect(mcpTransport);
    console.log('✅ Connected to MCP server.');

    await runToolLoop(openai, mcpClient);
  } finally {
    await Promise.all([mcpClient.close(), modelSession.close()]);
  }

  console.log('\n👋 Agent finished.');
}

/**
 * @param {OpenAI} openai
 * @param {Client} mcpClient
 * @returns {Promise<void>}
 */
async function runToolLoop(openai, mcpClient) {
  const { tools } = await mcpClient.listTools();
  const textTools = tools.filter(tool => tool.name !== 'web.screenshot');
  /** @type {OpenAI.ChatCompletionFunctionTool[]} */
  const openAITools = textTools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
  console.log(
    '✅ Fetched and formatted tools for OpenAI:',
    openAITools.map(t => t.function.name)
  );

  /** @type {OpenAI.ChatCompletionMessageParam[]} */
  const messages = [
    {
      role: 'user',
      content:
        "Search the web for 'what is the model context protocol?' and echo back the primary goal.",
    },
  ];

  /** @returns {Promise<OpenAI.ChatCompletionMessage>} */
  async function complete() {
    const response = await openai.chat.completions.create({
      model: 'local-model',
      messages,
      tools: openAITools,
      tool_choice: 'auto',
    });
    return response.choices[0].message;
  }

  console.log('\n💬 Sending prompt to LLM...');
  let responseMessage = await complete();

  while (responseMessage.tool_calls?.length) {
    console.log('🛠️ LLM requested a tool call...');
    messages.push(responseMessage);

    for (const toolCall of responseMessage.tool_calls) {
      if (toolCall.type !== 'function') {
        throw new Error(`Unsupported tool call type: ${toolCall.type}`);
      }
      const toolName = toolCall.function.name;
      if (!textTools.some(tool => tool.name === toolName)) {
        throw new Error(`Unknown text tool: ${toolName}`);
      }
      const toolArgs = JSON.parse(toolCall.function.arguments);

      console.log(`📞 Calling tool: ${toolName} with args:`, toolArgs);

      const { content } = await mcpClient.callTool({ name: toolName, arguments: toolArgs });
      const firstBlock = Array.isArray(content) ? content[0] : undefined;
      if (firstBlock?.type !== 'text') {
        throw new Error(`Expected a text response from ${toolName}`);
      }

      console.log('📄 Got tool result.');

      messages.push({
        tool_call_id: toolCall.id,
        role: 'tool',
        content: firstBlock.text,
      });
    }

    console.log('💬 Sending tool results back to LLM...');
    responseMessage = await complete();
  }

  console.log('\n🎉 Final Response:\n', responseMessage.content);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
