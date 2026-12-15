import { scope } from '../../src/core/security/budget';
import * as guard from '../../src/core/security/fetchGuard';

// Freeze the monotonic budget clock and its timers while HTTP, workers and DuckDB run.
export function holdDeadlines() {
  jest.useFakeTimers({
    doNotFake: ['Date', 'hrtime', 'nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'],
  });
}

export function expireDeadline(owner = scope()) {
  expect(owner.signal.aborted).toBe(false);
  jest.advanceTimersByTime(owner.end - performance.now());
  expect(owner.signal.aborted).toBe(true);
}

// The HTTP server runs outside the client's async context. Match a stalled POST
// to the document or ranking scope that submitted it, using its first input.
export function holdEmbeddingDeadlines() {
  holdDeadlines();
  const owners = new Map<string, ReturnType<typeof scope>>();
  const request = guard.serviceRequest;
  jest.spyOn(guard, 'serviceRequest').mockImplementation((url, options, op, timeout) => {
    if (op === 'embedding') owners.set(JSON.parse(options.body!).input[0], scope());
    return request(url, options, op, timeout);
  });
  return (first: string) => {
    const owner = owners.get(first);
    if (!owner) throw new Error('No embedding request for ' + first);
    expireDeadline(owner);
  };
}
