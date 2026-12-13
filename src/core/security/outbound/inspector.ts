import { unescape } from 'node:querystring';
import type pino from 'pino';
import { getEnvironment } from '../../../config/environment';
import { CredentialDetectedError } from '../../errors';
import { detectSecrets, type Finding } from './secrets';

// Analysis copies only. Keep the original, including literal plus signs in signed cookies.
// Tolerant percent decoding handles malformed escapes elsewhere in the value.
function forms(value: string): Set<string> {
  const variants = new Set([value]);
  let decoded = value;
  for (let pass = 0; pass <= 2; pass++) {
    const normalized = decoded.normalize('NFKC').replace(/\p{Cf}|\\(?=[_-])/gu, '');
    variants.add(normalized);
    if (normalized.includes('+')) variants.add(normalized.replace(/\+/g, ' '));
    if (pass === 2 || !normalized.includes('%')) break;
    decoded = unescape(normalized);
    if (decoded === normalized) break;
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
  log.info({ counts }, 'outbound_inspection');
  if (credential && getEnvironment().OUTBOUND_INSPECTION_MODE === 'enforce') {
    throw new CredentialDetectedError();
  }
}
