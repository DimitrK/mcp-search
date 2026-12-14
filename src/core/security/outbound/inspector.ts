import type pino from 'pino';
import { getEnvironment } from '../../../config/environment';
import { CredentialDetectedError } from '../../errors';
import { detectSecrets, type Finding } from './secrets';

// Match one UTF-8 scalar at a time. Never reinterpret unescaped Unicode as bytes,
// or let an invalid escape suppress decoding of an adjacent valid sequence.
const escapedScalar =
  /%[0-7][\da-f]|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-4](?:%[89ab][\da-f]){3}/gi;

function decode(value: string) {
  return value.replace(escapedScalar, sequence => {
    try {
      return decodeURIComponent(sequence);
    } catch {
      return sequence;
    }
  });
}

// Keep each boundary intact before trying compatibility folding, separator
// removal or form encoding. Decode both original and normalized paths twice.
function forms(value: string): Set<string> {
  const variants = new Set<string>();
  let pending = new Set([value]);
  for (let pass = 0; pass <= 2 && pending.size; pass++) {
    const next = new Set<string>();
    for (const raw of pending) {
      const folded = raw.normalize('NFKC');
      for (const form of [raw, folded, folded.replace(/\p{Cf}|\\(?=[_-])/gu, '')]) {
        if (variants.has(form)) continue;
        variants.add(form);
        if (form.includes('+')) variants.add(form.replace(/\+/g, ' '));
        if (pass < 2 && form.includes('%')) {
          const decoded = decode(form);
          if (decoded !== form) next.add(decoded);
        }
      }
    }
    pending = next;
  }
  return variants;
}

/** Preflight the complete operation before starting any parallel work or provider batch. */
export function inspectOutbound(values: readonly string[], log: pino.Logger): void {
  const counts: Partial<Record<Finding['code'], number>> = {};
  let credential = false;
  for (const value of values) {
    const codes = new Set<Finding['code']>();
    for (const form of forms(value)) {
      for (const finding of detectSecrets(form)) {
        codes.add(finding.code);
        if (finding.confidence === 'high') credential = true;
      }
    }
    if (codes.size > 1) codes.delete('opaque_value');
    for (const code of codes) counts[code] = (counts[code] ?? 0) + 1;
  }
  if (!Object.keys(counts).length) return;
  const deny = credential && getEnvironment().OUTBOUND_INSPECTION_MODE === 'enforce';
  try {
    log.info({ counts }, 'outbound_inspection');
  } catch {
    // Diagnostic sinks have no authority over a transmission.
  }
  if (deny) throw new CredentialDetectedError();
}
