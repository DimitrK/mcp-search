import { getEnvironment, type Environment } from '../../config/environment';
import { ControlError } from '../errors';
import { flows, policyVersion } from './policy';

export interface Provenance {
  readonly classification: Environment['DOCUMENT_CLASSIFICATION'];
  readonly policyVersion: string;
  readonly scannerVersion: string;
  readonly scope: string;
  readonly contentHash: string;
  readonly quarantined: boolean;
  readonly retain: boolean;
  readonly embed: boolean;
}

// Only the trusted host supplies these assertions. A derived record can never
// acquire a permission its parent lacked, even under a more permissive policy.
export function decide(contentHash: string, parent?: Provenance): Provenance {
  const env = getEnvironment();
  const sources = [
    env.DEPLOYMENT_CLASSIFICATION,
    env.INPUT_CLASSIFICATION,
    env.DOCUMENT_CLASSIFICATION,
  ];
  if (parent) sources.push(parent.classification);
  const classification = sources.includes('confidential')
    ? 'confidential'
    : sources.every(value => value === 'public')
      ? 'public'
      : 'unknown';
  const policy = flows(env);
  const quarantined = parent?.quarantined ?? false;
  const valid =
    classification === 'public' &&
    !quarantined &&
    (!parent ||
      (parent.scope === env.DEPLOYMENT_SCOPE &&
        parent.contentHash === contentHash &&
        parent.policyVersion === policyVersion &&
        parent.scannerVersion === 'none' &&
        parent.quarantined === false));
  return Object.freeze({
    policyVersion,
    scannerVersion: 'none',
    scope: env.DEPLOYMENT_SCOPE,
    classification,
    contentHash,
    quarantined,
    retain: valid && policy.retain && (!parent || parent.retain === true),
    embed: valid && policy.embed && (!parent || parent.embed === true),
  });
}

export function requireDecision(contentHash: string, parent?: Provenance, embedding = false) {
  const record = decide(contentHash, parent);
  if (!record.retain || (embedding && !record.embed)) throw new ControlError('disclosure_denied');
  return record;
}

// Internal metadata must stay outside extracted-text accounting, object
// spreads into MCP results, and JSON serialization.
export function withProvenance<T extends object>(
  value: T,
  provenance?: Provenance
): T & { readonly provenance?: Provenance } {
  return Object.defineProperty(value, 'provenance', { value: provenance, enumerable: false });
}

export function parseProvenance(value: unknown): Provenance | undefined {
  if (typeof value !== 'string') return;
  try {
    const record = JSON.parse(value);
    if (record && typeof record === 'object') return Object.freeze(record);
  } catch {
    // Malformed or absent state cannot grant permission.
  }
}
