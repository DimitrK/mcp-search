import { findingCodes } from '../core/security/outbound/secrets';
import { randomUUID } from 'node:crypto';
import { toolErrorCodes, toToolError } from '../core/errors';
import pino from 'pino';
import { getEnvironment } from '../config/environment';
import { getTransport } from './getTransport';

const codes = new Set<string>([
  ...toolErrorCodes,
  'worker_timeout',
  'worker_retire',
  'page_wait',
  'query_failed',
  'query_embedding_failed',
  'embedding_unavailable',
  'screenshot_failed',
  'completed',
  'failed',
  'event',
]);

// Only this emitter can pass metrics through the hook. Rebuild the event
// from finite primitives so neither keys nor serializers come from evidence.
const metrics = new WeakSet<object>();
const inboundFields = [
  'sources',
  'positiveCount',
  'negativeCount',
  'detectionRate',
  'falsePositiveRate',
  'falseNegativeRate',
  'englishDetectionRate',
  'greekDetectionRate',
  'wouldWithholdRate',
  'wouldWithholdCount',
  'unknownCount',
  'scannerMicros',
  'p50Micros',
  'p95Micros',
  'addedTokens',
  'taskCompletionImpact',
  'completedBefore',
  'completedAfter',
] as const;
export function logInbound(
  values: Partial<Record<(typeof inboundFields)[number], number>>,
  log = getLogger()
): void {
  const event: Record<string, string | number> = { reason: 'inbound' };
  for (const field of inboundFields) {
    const value = values[field];
    if (typeof value === 'number' && Number.isFinite(value)) event[field] = value;
  }
  metrics.add(event);
  log.info(event);
}

// Child bindings bypass Pino's log formatter. Keep both paths closed, including
// positional messages, interpolation arguments, nested errors and serializers.
export function createLogger(destination?: pino.DestinationStream): pino.Logger {
  const options: pino.LoggerOptions = {
    base: null,
    timestamp: false,
    level: getEnvironment().NODE_ENV === 'development' ? 'debug' : 'info',
    hooks: {
      logMethod(args, method, level) {
        const first = args[0];
        if (
          args[1] === 'outbound_inspection' &&
          first &&
          typeof first === 'object' &&
          'counts' in first
        ) {
          const counts: Record<string, number> = {};
          const supplied = first.counts as Record<string, unknown> | undefined;
          for (const code of findingCodes) {
            const count = supplied?.[code];
            if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0)
              counts[code] = count;
          }
          method.call(this, { reason: 'outbound_inspection', counts });
          return;
        }
        if (typeof first === 'object' && first !== null && metrics.has(first)) {
          method.call(this, first);
          return;
        }
        const reason =
          typeof first === 'object' && first !== null && 'reason' in first
            ? first.reason
            : undefined;
        method.call(this, {
          reason:
            typeof reason === 'string' && codes.has(reason)
              ? reason
              : level >= 40
                ? 'failed'
                : 'event',
        });
      },
    },
  };
  const root = destination
    ? pino(options, destination)
    : pino({ ...options, transport: getTransport() });
  function protect(log: pino.Logger): pino.Logger {
    // Never return Pino itself. Its mutators and symbol properties can bypass hooks.
    return Object.freeze({
      trace: log.trace.bind(log),
      debug: log.debug.bind(log),
      info: log.info.bind(log),
      warn: log.warn.bind(log),
      error: log.error.bind(log),
      fatal: log.fatal.bind(log),
      child(fields: pino.Bindings) {
        const id = fields.correlationId;
        return protect(
          log.child(
            typeof id === 'string' && /^mcp-[a-f0-9-]{36}$/.test(id) ? { correlationId: id } : {}
          )
        );
      },
    }) as unknown as pino.Logger;
  }
  return protect(root);
}

let cachedLogger: pino.Logger | null = null;
export function getLogger(): pino.Logger {
  if (!cachedLogger) cachedLogger = createLogger();
  return cachedLogger;
}

export const logger: pino.Logger = new Proxy({} as pino.Logger, {
  get: (_target, prop: string | symbol) => {
    const real = getLogger();

    const value = (real as unknown as Record<string | symbol, unknown>)[prop];
    if (typeof value === 'function') {
      return (value as (...args: unknown[]) => unknown).bind(real);
    }
    return value as unknown;
  },
});

// Helper function to create child loggers with correlation IDs
export function createChildLogger(correlationId: string): pino.Logger {
  return getLogger().child({ correlationId });
}

// Helper function to generate correlation IDs
export function generateCorrelationId(): string {
  return `mcp-${randomUUID()}`;
}

export async function withTiming<T>(
  log: pino.Logger,
  _event: string,
  fn: () => Promise<T>,
  _fields?: Record<string, unknown>
): Promise<T> {
  try {
    const result = await fn();
    log.debug?.({ reason: 'completed' });
    return result;
  } catch (error) {
    log.error({ reason: toToolError(error).code });
    throw error as Error;
  }
}
