import { z, ZodError } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { APP_NAME, APP_VERSION, MCP_TOOL_DESCRIPTIONS } from '../config/constants';
import { generateCorrelationId, createChildLogger, withTiming } from '../utils/logger';
import { handleMcpError } from './errors';
import { invalidToolArguments } from './invalidToolArguments';
import { SearchInput, ReadFromPageInput, ScreenshotInput } from './schemas';
import { handleWebSearch, handleReadFromPage, handleScreenshot } from '../handlers/index';

/**
 * Context passed to handlers for progress notifications
 */
export interface HandlerContext {
  progressToken?: string | number;
  sendProgress: (progress: number, total?: number, message?: string) => Promise<void>;
}

// Create the MCP server instance
export const mcpServer = new Server(
  {
    name: APP_NAME,
    version: APP_VERSION,
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

function toolInputSchema(schema: z.ZodObject): z.core.JSONSchema.JSONSchema {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema, {
    io: 'input',
    target: 'draft-7',
    override: ({ jsonSchema }) => {
      // Serialize annotations after the validation keywords, as in the published schemas.
      const { default: defaultValue, description } = jsonSchema;
      delete jsonSchema.default;
      delete jsonSchema.description;
      if (defaultValue !== undefined) jsonSchema.default = defaultValue;
      if (description !== undefined) jsonSchema.description = description;
    },
  });
  // Keep the published schemas closed while the runtime validators strip unknown keys.
  return { ...inputSchema, additionalProperties: false, $schema };
}

// Set up request handlers
mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
  const correlationId = generateCorrelationId();
  const childLogger = createChildLogger(correlationId);

  childLogger.debug('Listing available tools');

  return {
    tools: [
      {
        name: 'web.search',
        description: MCP_TOOL_DESCRIPTIONS.WEB_SEARCH,
        inputSchema: toolInputSchema(SearchInput),
      },
      {
        name: 'web.readFromPage',
        description: MCP_TOOL_DESCRIPTIONS.READ_FROM_PAGE,
        inputSchema: toolInputSchema(ReadFromPageInput),
      },
      {
        name: 'web.screenshot',
        description: MCP_TOOL_DESCRIPTIONS.SCREENSHOT,
        inputSchema: toolInputSchema(ScreenshotInput),
      },
    ],
  };
});

// Handle tool calls
mcpServer.setRequestHandler(CallToolRequestSchema, async request => {
  const correlationId = generateCorrelationId();
  const childLogger = createChildLogger(correlationId);

  try {
    childLogger.info({ tool: request.params.name }, 'Tool call received');

    // Extract progress token from request metadata
    const progressToken = request.params._meta?.progressToken;

    // Create progress notification sender
    const context: HandlerContext = {
      progressToken,
      sendProgress: async (progress: number, total?: number, message?: string) => {
        if (progressToken) {
          await mcpServer.notification({
            method: 'notifications/progress',
            params: {
              progressToken,
              progress,
              ...(total !== undefined && { total }),
              ...(message && { message }),
            },
          });
          childLogger.debug({ progress, total, message }, 'Progress notification sent');
        }
      },
    };

    switch (request.params.name) {
      case 'web.search':
        return await withTiming(childLogger, 'tool:web.search', async () =>
          handleWebSearch(request.params.arguments, childLogger, context)
        );

      case 'web.readFromPage':
        return await withTiming(childLogger, 'tool:web.readFromPage', async () =>
          handleReadFromPage(request.params.arguments, childLogger, context)
        );

      case 'web.screenshot':
        return await withTiming(childLogger, 'tool:web.screenshot', async () =>
          handleScreenshot(request.params.arguments, childLogger)
        );

      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${request.params.name}`);
    }
  } catch (error) {
    childLogger.error({ error, tool: request.params.name }, 'Tool call failed');
    if (error instanceof ZodError) {
      throw invalidToolArguments(error.issues, request.params.arguments);
    }
    throw handleMcpError(error, `Tool call: ${request.params.name}`);
  }
});
