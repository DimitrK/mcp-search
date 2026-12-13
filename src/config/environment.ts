import { withdrawCapabilities } from '../core/security/capabilityEvents';
import { limitSettings, operatorLimits } from '../core/security/limits';
import { z } from 'zod';
import envPaths from 'env-paths';
import { join } from 'path';
import fs from 'fs';
import { urlString } from '../utils/urlString';

const classification = z.enum(['unknown', 'public', 'confidential']).default('unknown');
const permission = z
  .enum(['true', 'false'])
  .default('false')
  .transform(value => value === 'true');
const EnvironmentSchema = z
  .object({
    ...limitSettings,
    DEPLOYMENT_SCOPE: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,128}$/)
      .default('default'),
    DEPLOYMENT_CLASSIFICATION: classification,
    INPUT_CLASSIFICATION: classification,
    DOCUMENT_CLASSIFICATION: classification,
    ALLOW_SEARCH_DISCLOSURE: permission,
    ALLOW_EMBEDDING_DISCLOSURE: permission,
    ALLOW_RETENTION: permission,
    SEARCH_PROVIDER_URL: urlString().optional(),
    SEARCH_ENGINE_API_KEY: z.string().optional(),
    GOOGLE_SEARCH_ENGINE_ID: z.string().optional(),
    EMBEDDING_SERVER_URL: urlString('Valid embedding server URL is required').optional(),
    EMBEDDING_SERVER_API_KEY: z
      .string()
      .min(1, { error: 'Embedding server API key is required' })
      .optional(),
    EMBEDDING_MODEL_NAME: z
      .string()
      .min(1, { error: 'Embedding model name is required' })
      .optional(),

    // Optional environment variables with defaults
    DATA_DIR: z.string().optional(),
    SIMILARITY_THRESHOLD: z.coerce.number().min(0).max(1).default(0.6),
    EMBEDDING_TOKENS_SIZE: z.coerce.number().int().min(16).max(8192).default(512),

    // Embedding-specific configuration
    EMBEDDING_BATCH_SIZE: z.coerce.number().int().min(1).max(32).default(8),

    // Deployment-only security settings
    OUTBOUND_INSPECTION_MODE: z.enum(['observe', 'enforce']).default('observe'),

    // Search integration configuration
    SEARCH_PROVIDER: z.enum(['google', 'brave', 'duckduckgo', 'tavily']).default('google'),
    ENABLE_SIMILARITY_SEARCH: z.union([z.literal('true'), z.literal('false')]).optional(),

    // Vector DB execution mode
    VECTOR_DB_MODE: z.enum(['inline', 'thread', 'process']).optional(),
    VECTOR_DB_RESTART_ON_CRASH: z.union([z.literal('true'), z.literal('false')]).optional(),

    // Node environment
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  })
  .superRefine((env, ctx) => {
    if (
      env.ALLOW_EMBEDDING_DISCLOSURE &&
      env.ENABLE_SIMILARITY_SEARCH !== 'false' &&
      env.DEPLOYMENT_CLASSIFICATION === 'public' &&
      env.INPUT_CLASSIFICATION === 'public' &&
      env.DOCUMENT_CLASSIFICATION === 'public' &&
      (!env.EMBEDDING_SERVER_URL || !env.EMBEDDING_SERVER_API_KEY || !env.EMBEDDING_MODEL_NAME)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Embedding configuration required' });
    }
    for (const key of ['SEARCH_PROVIDER_URL', 'EMBEDDING_SERVER_URL'] as const) {
      const raw = env[key];
      if (!raw || !URL.canParse(raw)) continue;
      const url = new URL(raw);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        raw.includes('?') ||
        raw.includes('#')
      ) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'Invalid service endpoint' });
      }
    }
    if (
      !env.ALLOW_SEARCH_DISCLOSURE ||
      [env.INPUT_CLASSIFICATION, env.DEPLOYMENT_CLASSIFICATION].includes('confidential')
    )
      return;
    if (env.SEARCH_PROVIDER === 'google') {
      if (!env.SEARCH_ENGINE_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SEARCH_ENGINE_API_KEY'],
          message: 'Search engine API key is required when SEARCH_PROVIDER=google',
        });
      }
      if (!env.GOOGLE_SEARCH_ENGINE_ID) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['GOOGLE_SEARCH_ENGINE_ID'],
          message: 'Google Search Engine ID is required when SEARCH_PROVIDER=google',
        });
      }
    }

    if (
      (env.SEARCH_PROVIDER === 'brave' || env.SEARCH_PROVIDER === 'tavily') &&
      !env.SEARCH_ENGINE_API_KEY
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SEARCH_ENGINE_API_KEY'],
        message: `Search engine API key is required when SEARCH_PROVIDER=${env.SEARCH_PROVIDER}`,
      });
    }
  });

export type Environment = Readonly<z.infer<typeof EnvironmentSchema>>;

let generation = 0;
export function configurationGeneration() {
  return generation;
}
let cachedEnvironment: Environment | null = null;

export function getEnvironment(): Environment {
  if (cachedEnvironment) {
    return cachedEnvironment;
  }

  try {
    const env = EnvironmentSchema.parse(process.env);

    operatorLimits(env);
    // Set DATA_DIR default using env-paths if not provided
    if (!env.DATA_DIR) {
      const paths = envPaths('mcp-search');
      env.DATA_DIR = paths.data;
    }

    cachedEnvironment = Object.freeze(env);
    return env;
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issues = error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`);
      throw new Error(`Environment validation failed:\n${issues.join('\n')}`);
    }
    throw error;
  }
}

// Check if running in Docker container
export function isRunningInDocker(): boolean {
  // Check for .dockerenv file (Linux containers)
  try {
    fs.accessSync('/.dockerenv');
    return true;
  } catch {
    // Ignore error
  }

  // Check for container environment variable (Docker Compose)
  if (process.env.DOCKER_CONTAINER) {
    return true;
  }

  // Check cgroup (more comprehensive check)
  try {
    const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8');
    return cgroup.includes('docker') || cgroup.includes('containerd');
  } catch {
    // Ignore error - not on Linux or /proc not available
  }

  return false;
}

// Fix localhost/127.0.0.1 URLs for Docker networking
export function fixDockerUrl(url: string): string {
  // Replace localhost/127.0.0.1 with host.docker.internal for Docker Desktop (Mac/Windows).
  // Note: On Linux Docker, host.docker.internal is not available by default; this replacement will not work unless manually configured.
  // Case-insensitive replacement for localhost and 127.0.0.1
  return url.replace(/(127\.0\.0\.1|localhost)/gi, 'host.docker.internal');
}

export function validateEnvironment(): void {
  getEnvironment(); // This will throw if validation fails
}

export function getDataDirectory(): string {
  return getEnvironment().DATA_DIR!;
}

export function getDatabasePath(): string {
  const env = getEnvironment();
  const modelName = env.EMBEDDING_MODEL_NAME ?? 'unconfigured';

  // Sanitize model name for safe filename (replace special chars with hyphens)
  const safeModelName = modelName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, ''); // Remove leading/trailing hyphens

  // Use model-specific database file: mcp-{model-name}.duckdb
  const dbFileName = `mcp-${safeModelName}.duckdb`;

  return join(getDataDirectory(), 'db', dbFileName);
}

// For testing purposes
export function clearEnvironmentCache(): void {
  generation++;
  cachedEnvironment = null;
  withdrawCapabilities();
}
