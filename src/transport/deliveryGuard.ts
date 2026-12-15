import { AsyncLocalStorage } from 'node:async_hooks';

// Bind a check to the exact result that carries the claim. Only the publisher
// needs its original call scope (for metering a failure after the call drains).
const claims = new WeakMap<
  object,
  { check: () => void; publish: ReturnType<typeof AsyncLocalStorage.snapshot> }
>();

export function holdClaim(result: object, check: () => void) {
  check();
  claims.set(result, { check, publish: AsyncLocalStorage.snapshot() });
}

export function guardDelivery<T extends object, F extends object>(
  result: T,
  failure: (error: unknown) => F,
  fields?: object
) {
  const claim = claims.get(result);
  const output = fields ? { ...result, ...fields } : result;
  if (!claim) return output;

  // Direct callers observe the result after pending releases drain. The SDK
  // copies enumerable extensions, so toJSON rechecks at wire serialization.
  const deliver = () => {
    try {
      claim.check();
      return output;
    } catch (error) {
      const rejected = claim.publish(failure, error);
      return fields ? { ...rejected, ...fields } : rejected;
    }
  };
  const checked = deliver();
  return checked === output ? { ...output, toJSON: deliver } : checked;
}
