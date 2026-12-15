import { guardDelivery } from '../transport/deliveryGuard';
import { onCapabilityChange } from '../core/security/capabilityEvents';
import { capabilityState, retryBrowserProbe } from '../core/security/capabilities';
import { withCall, checkDeadline } from '../core/security/budget';
import { flows } from '../core/security/policy';
import { sessionFor } from '../core/security/continuations';
import { failure, isPublished } from './results/publish';
import { TimeoutError } from './errors';
import { z, ZodError } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { APP_NAME, APP_VERSION, MCP_TOOL_DESCRIPTIONS } from '../config/constants';
import { generateCorrelationId, createChildLogger, withTiming } from '../utils/logger';

import { invalidToolArguments } from './invalidToolArguments';
import { SearchInput, ReadFromPageInput, ContinuationInput, ScreenshotInput } from './schemas';
import { handleWebSearch, handleReadFromPage, handleScreenshot } from '../handlers/index';

/**
 * Context passed to handlers for progress notifications
 */
export interface HandlerContext {
  session?: string;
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
      tools: { listChanged: true },
    },
  }
);

onCapabilityChange(async () => {
  if (mcpServer.getClientVersion()) await mcpServer.sendToolListChanged();
});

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
  return { ...inputSchema, additionalProperties: false, $schema };
}

// Set up request handlers
mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
  const correlationId = generateCorrelationId();
  const childLogger = createChildLogger(correlationId);

  childLogger.debug('Listing available tools');
  if (capabilityState().reasons?.screenshots === 'probe_pending') await retryBrowserProbe();

  return {
    _meta: capabilityState(),
    tools: [
      {
        name: 'web.search',
        description: MCP_TOOL_DESCRIPTIONS.WEB_SEARCH,
        inputSchema: toolInputSchema(SearchInput),
      },
      {
        name: 'web.readFromPage',
        description: MCP_TOOL_DESCRIPTIONS.READ_FROM_PAGE,
        inputSchema: {
          type: 'object',
          oneOf: [toolInputSchema(ReadFromPageInput), toolInputSchema(ContinuationInput)],
        },
      },
      {
        name: 'web.screenshot',
        description: MCP_TOOL_DESCRIPTIONS.SCREENSHOT,
        inputSchema: toolInputSchema(ScreenshotInput),
      },
    ].filter(
      tool =>
        (tool.name !== 'web.screenshot' || capabilityState().capabilities.screenshots) &&
        (tool.name !== 'web.search' || (flows().search && !capabilityState().reasons?.search))
    ),
  };
});

// Handle tool calls
mcpServer.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const correlationId = generateCorrelationId();
  const childLogger = createChildLogger(correlationId);

  try {
    childLogger.info({ tool: request.params.name }, 'Tool call received');

    // Extract progress token from request metadata
    const progressToken = request.params._meta?.progressToken;

    // The read handler owns its call and page deadlines. With no progress
    // subscriber an eligible literal hit needs no asynchronous callbacks.
    if (
      request.params.name === 'web.readFromPage' &&
      request.params.arguments?.find &&
      progressToken === undefined
    ) {
      const result = await withTiming(childLogger, 'tool:web.readFromPage', () =>
        handleReadFromPage(request.params.arguments, childLogger, undefined, extra?.signal)
      );
      return isPublished(result) ? result : withCall(async () => failure(undefined));
    }

    // Create progress notification sender
    const context: HandlerContext = {
      session: sessionFor(mcpServer.transport, extra?.sessionId),
      progressToken,
      sendProgress: async (progress: number, total?: number, message?: string) => {
        checkDeadline();
        if (progressToken !== undefined && String(progressToken).length <= 128) {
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

    const result = await withCall(async () => {
      switch (request.params.name) {
        case 'web.search':
          SearchInput.parse(request.params.arguments);
          if (!flows().search) return failure(undefined, { code: 'disclosure_denied' });
          return await withTiming(childLogger, 'tool:web.search', async () =>
            handleWebSearch(request.params.arguments, childLogger, context)
          );

        case 'web.readFromPage':
          return await withTiming(childLogger, 'tool:web.readFromPage', () =>
            handleReadFromPage(request.params.arguments, childLogger, context)
          );

        case 'web.screenshot':
          ScreenshotInput.parse(request.params.arguments);
          if (!capabilityState().capabilities.screenshots)
            return failure(undefined, { code: 'capability_unavailable' });
          return await withTiming(childLogger, 'tool:web.screenshot', async () =>
            handleScreenshot(request.params.arguments, childLogger)
          );

        default:
          throw new McpError(ErrorCode.MethodNotFound, 'unknown_tool', { recovery: 'none' });
      }
    }, extra?.signal);
    // The literal-find fast path and outer timeout return separately without index claims.
    if (!isPublished(result)) return withCall(async () => failure(undefined));
    return guardDelivery(result, failure);
  } catch (error) {
    childLogger.error({ error, tool: request.params.name }, 'Tool call failed');
    if (error instanceof ZodError) {
      throw invalidToolArguments(error.issues, request.params.arguments);
    }
    if (error instanceof TimeoutError) return withCall(async () => failure(error));
    if (error instanceof McpError && error.code === ErrorCode.MethodNotFound) throw error;
    return withCall(async () => failure(error));
  }
});
