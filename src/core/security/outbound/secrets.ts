const patterns = {
  pem_private_key: /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY-----/,
  age_private_key: /\bAGE-SECRET-KEY-1[023456789ACDEFGHJKLMNPQRSTUVWXYZ]{58}\b/,
  aws_access_key: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  github_token: /\bgh[pousr]_[A-Za-z0-9]{36}\b/,
  openai_key:
    /\bsk-(?:[A-Za-z0-9]{48}|(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,200})(?![A-Za-z0-9_-])/,
  anthropic_key: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{40,160}(?![A-Za-z0-9_-])/,
  stripe_live_key: /\bsk_live_[A-Za-z0-9]{24,128}\b/,
  slack_token: /\bxox[bp]-\d{8,15}-\d{8,15}-(?:\d{8,15}-)?[A-Za-z0-9]{24,64}\b/,
  google_api_key: /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/,
  // Express signed session cookie: session id followed by an unpadded SHA-256 MAC.
  signed_session: /\bconnect\.sid=s:[A-Za-z0-9_-]{16,128}\.[A-Za-z0-9+/]{43}(?![A-Za-z0-9+/])/,
};

export const findingCodes = Object.freeze([...Object.keys(patterns), 'jwt', 'opaque_value']);

type CredentialCode = keyof typeof patterns | 'jwt';
export type Finding =
  | {
      type: 'private_key' | 'provider_credential' | 'auth_token';
      confidence: 'high';
      code: CredentialCode;
    }
  | { type: 'ambiguous'; confidence: 'ambiguous'; code: 'opaque_value' };

function jsonObject(segment: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Invalid base64url/JSON is common in technical text. Never log parse errors.
  }
}

function containsJwt(text: string): boolean {
  // Bound decoding work and require both JOSE metadata and a claims object.
  const compact = /(?<![\w-])([\w-]{8,4096})\.(?=([\w-]{3,65536})\.[\w-]{8,2048}(?![\w-]))/g;
  for (const [, header, claims] of text.matchAll(compact)) {
    const alg = jsonObject(header)?.alg;
    if (typeof alg === 'string' && alg && alg !== 'none' && jsonObject(claims)) return true;
  }
  return false;
}

// Character diversity is only an observation signal. Never infer a credential from it.
function containsOpaqueValue(text: string): boolean {
  for (const [value] of text.matchAll(/[A-Za-z0-9_+-]{32,}/g)) {
    if (/^(?:0x)?[a-f0-9]+$/i.test(value)) continue;
    if (new Set(value).size >= 16) return true;
  }
  return false;
}

/** One finding per code per value, with no captured material or source offsets. */
export function detectSecrets(text: string): Finding[] {
  const findings: Finding[] = [];
  for (const [code, pattern] of Object.entries(patterns) as [keyof typeof patterns, RegExp][]) {
    if (!pattern.test(text)) continue;
    const type =
      code === 'pem_private_key' || code === 'age_private_key'
        ? 'private_key'
        : code === 'signed_session'
          ? 'auth_token'
          : 'provider_credential';
    findings.push({ type, confidence: 'high', code });
  }
  if (containsJwt(text)) findings.push({ type: 'auth_token', confidence: 'high', code: 'jwt' });
  if (!findings.length && containsOpaqueValue(text)) {
    findings.push({ type: 'ambiguous', confidence: 'ambiguous', code: 'opaque_value' });
  }
  return findings;
}
