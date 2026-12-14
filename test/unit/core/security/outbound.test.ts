import { createLogger } from '../../../../src/utils/logger';
import type pino from 'pino';
import { clearEnvironmentCache, getEnvironment } from '../../../../src/config/environment';
import { CredentialDetectedError } from '../../../../src/core/errors';
import { withCall } from '../../../../src/core/security/budget';
import { failure } from '../../../../src/mcp/results/publish';
import { inspectOutbound } from '../../../../src/core/security/outbound/inspector';
import { detectSecrets } from '../../../../src/core/security/outbound/secrets';

const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = [encoded({ alg: 'HS256' }), encoded({ sub: 'test' }), 'a'.repeat(43)].join('.');
const aws = 'AKIA' + '1BCD'.repeat(4);
const opaque = 'Fq83Iv6zLkUhG8fD3qQ07THbpYnIr2tKioVx18X';
const logger = { info: jest.fn() } as unknown as pino.Logger;
const original = process.env.OUTBOUND_INSPECTION_MODE;

beforeEach(() => {
  clearEnvironmentCache();
  process.env.OUTBOUND_INSPECTION_MODE = 'enforce';
  jest.clearAllMocks();
});

afterEach(() => {
  if (original === undefined) delete process.env.OUTBOUND_INSPECTION_MODE;
  else process.env.OUTBOUND_INSPECTION_MODE = original;
  clearEnvironmentCache();
});

test.each([
  ['private_key', 'pem_private_key', '-----BEGIN PRIVATE KEY-----'],
  ['private_key', 'pem_private_key', '-----BEGIN RSA PRIVATE KEY-----'],
  ['private_key', 'pem_private_key', '-----BEGIN ENCRYPTED PRIVATE KEY-----'],
  ['private_key', 'pem_private_key', '-----BEGIN OPENSSH PRIVATE KEY-----'],
  ['private_key', 'age_private_key', 'AGE-SECRET-KEY-1' + 'Q'.repeat(58)],
  ['provider_credential', 'aws_access_key', aws],
  ...['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'].map(prefix => [
    'provider_credential',
    'github_token',
    prefix + 'abC3'.repeat(9),
  ]),
  ['provider_credential', 'openai_key', 'sk-' + 'Ab91'.repeat(12)],
  ['provider_credential', 'openai_key', 'sk-proj-' + 'A9_b-'.repeat(20)],
  ['provider_credential', 'anthropic_key', 'sk-ant-api03-' + 'A9_b-'.repeat(20)],
  ['provider_credential', 'stripe_live_key', 'sk_live_' + 'Ab91'.repeat(6)],
  ['provider_credential', 'slack_token', 'xoxb-1234567890-1234567890-' + 'a'.repeat(24)],
  ['provider_credential', 'slack_token', 'xoxp-1234567890-1234567890-1234567890-' + 'a'.repeat(32)],
  ['provider_credential', 'google_api_key', 'AIza' + '9a_A-'.repeat(7)],
  ['auth_token', 'jwt', jwt],
  ['auth_token', 'jwt', 'sessionid.' + jwt],
  ['auth_token', 'signed_session', 'connect.sid=s:' + 'b'.repeat(32) + '.' + 'c'.repeat(43)],
])('denies %s / %s (fixture %#) even in documentation', (type, code, value) => {
  expect(detectSecrets(value)).toEqual([{ type, code, confidence: 'high' }]);
  expect(() => inspectOutbound(['safe', 'how do I rotate ' + value + '?'], logger)).toThrow(
    CredentialDetectedError
  );
});

test.each([
  ['documentation', 'how do I rotate an AWS access key'],
  ['example page', 'Try sk-... sk-YOUR-API-KEY sk-proj-<your_key> sk-ant-EXAMPLE '.repeat(60)],
  ['public key', '-----BEGIN PUBLIC KEY-----\n' + opaque + '\n-----END PUBLIC KEY-----'],
  ['SHA-256', 'abcdef0123456789'.repeat(4)],
  ['wallet', '0x' + '0123456789abcdefabcd'.repeat(2)],
  ['ULID', '01ARZ3NDEKTSV4RRFFQ69G5FAV'],
  ['base64', Buffer.from('export function main() { return 12345 }').toString('base64')],
  [
    'personal and business data',
    'Ana Lee Acme ana@example.org +12025550123 GB82WEST12345698765432 4111111111111111',
  ],
  ['three opaque components', [opaque, opaque, opaque].join('.')],
  ['unsigned JWT', encoded({ alg: 'none' }) + '.' + encoded({ sub: 'test' }) + '.'],
  ['non-object claims', encoded({ alg: 'HS256' }) + '.' + encoded([]) + '.' + opaque],
  ['prefix in identifier', 'build' + aws + 'suffix'],
])('allows %s', (_, value) => {
  expect(() => inspectOutbound([value], logger)).not.toThrow();
});

test('opaque high-diversity text can only be observed', () => {
  expect(detectSecrets(opaque)).toEqual([
    { type: 'ambiguous', confidence: 'ambiguous', code: 'opaque_value' },
  ]);
  inspectOutbound([opaque], logger);
  expect(logger.info).toHaveBeenCalledWith({ counts: { opaque_value: 1 } }, 'outbound_inspection');
});

test('default observation counts affected values once across forms and emits only codes and counts', () => {
  delete process.env.OUTBOUND_INSPECTION_MODE;
  expect(getEnvironment().OUTBOUND_INSPECTION_MODE).toBe('observe');
  inspectOutbound(['context ' + aws + ' %20' + aws, aws, jwt], logger);
  expect(logger.info).toHaveBeenCalledTimes(1);
  expect(logger.info).toHaveBeenCalledWith(
    { counts: { aws_access_key: 2, jwt: 1 } },
    'outbound_inspection'
  );
});

test.each([
  'ＡＫＩＡ' + aws.slice(4),
  'AK\u200bIA' + aws.slice(4),
  '%zz?token=%2541' + aws.slice(1),
  '-----BEGIN+RSA+PRIVATE+KEY-----',
  'ghp\\_' + 'a'.repeat(36),
])('also inspects normalized forms (fixture %#)', value => {
  expect(() => inspectOutbound([value], logger)).toThrow(CredentialDetectedError);
});

test('invalid deployment mode fails validation', () => {
  process.env.OUTBOUND_INSPECTION_MODE = 'off';
  expect(getEnvironment).toThrow('OUTBOUND_INSPECTION_MODE');
});

test('both tool error representations supply only a fixed denial with no recovery route', async () => {
  const result = await withCall(async () => failure(new CredentialDetectedError()));
  const error = { code: 'credential_detected', message: 'Disclosure prohibited.', recovery: 'none' };
  expect(result.isError).toBe(true);
  expect(result.structuredContent.error).toEqual(error);
  expect(result.structuredContent).toMatchObject({
    payload: null,
    delivery: { outcome: 'withheld' },
    security: { sources: [{ decision: 'deny', error }] },
  });
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
});

test.each([
  '%41' + aws.slice(1) + '%E2%80%8Bword',
  'word%E2%80%8B%2541' + aws.slice(1),
  '%FF %41' + aws.slice(1).replace('K', '%4B') + '%20',
  'word\u200b%41' + aws.slice(1),
])('retains the boundary at each decode depth %#', value => {
  expect(() => inspectOutbound([value], logger)).toThrow(CredentialDetectedError);
});

test('malformed escapes preserve adjacent Unicode and do not manufacture a token', () => {
  inspectOutbound(['100% AKIA' + 'Ł'.repeat(16) + ' %20%zz'], logger);
  expect(logger.info).not.toHaveBeenCalled();
});

test.each(['observe', 'enforce'])('a failing diagnostic sink cannot change %s', mode => {
  process.env.OUTBOUND_INSPECTION_MODE = mode;
  const sink = createLogger({
    write() {
      throw new Error('unavailable');
    },
  });
  const run = () => inspectOutbound([aws], sink);
  if (mode === 'observe') expect(run).not.toThrow();
  else expect(run).toThrow(CredentialDetectedError);
});

test('the protected child logger preserves only known positive finding counts', () => {
  delete process.env.OUTBOUND_INSPECTION_MODE;
  const lines: string[] = [];
  const log = createLogger({
    write: line => {
      lines.push(line);
    },
  }).child({ url: aws });
  inspectOutbound([aws, aws, jwt], log);
  log.info(
    { counts: { [aws]: 1, jwt: aws, signed_session: -1, opaque_value: 2 }, msg: aws },
    'outbound_inspection'
  );
  expect(lines.map(line => JSON.parse(line))).toEqual([
    { level: 30, reason: 'outbound_inspection', counts: { aws_access_key: 2, jwt: 1 } },
    { level: 30, reason: 'outbound_inspection', counts: { opaque_value: 2 } },
  ]);
});
