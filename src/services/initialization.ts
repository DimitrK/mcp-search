import { onBrowserChange, probeBrowser, capabilityState } from '../core/security/capabilities';
import { mcpServer } from '../mcp/mcpServer';
import { authorizeEndpoints, flows } from '../core/security/policy';
import { validateEnvironment } from '../config/environment';
import { initializeDataDirectory } from '../utils/dataDirectory';
import { logger } from '../utils/logger';

export class InitializationService {
  async initialize(): Promise<void> {
    try {
      // Validate environment variables
      logger.info('Validating environment configuration');
      validateEnvironment();

      // Initialize data directory structure
      logger.info('Initializing data directory structure');
      await authorizeEndpoints().catch(() => logger.error({ reason: 'endpoint_denied' }));
      onBrowserChange(async () => {
        if (mcpServer.getClientVersion()) await mcpServer.sendToolListChanged();
      });
      await probeBrowser();
      if (mcpServer.getClientVersion()) await mcpServer.sendToolListChanged();
      else mcpServer.registerCapabilities({ experimental: { 'mcp-search': capabilityState() } });
      if (flows().retain) await initializeDataDirectory();

      logger.info('Application initialized successfully');
    } catch (error) {
      logger.error({ error }, 'Failed to initialize application');
      throw error;
    }
  }
}
