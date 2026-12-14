import { capabilityState } from '../security/capabilities';
import { scope } from '../security/budget';

// Browser output has independent size and complexity. Always isolate it.
export function canExtractInline(html: string) {
  return (
    Buffer.byteLength(html) <= 256 &&
    (html.match(/</g)?.length ?? 0) <= 8 &&
    scope().end - performance.now() > 250 &&
    !capabilityState().capabilities.browserExtraction
  );
}
