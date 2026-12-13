import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { serialize, deserialize } from 'node:v8';
import { configurationGeneration, getEnvironment } from '../../config/environment';
import { ControlError } from '../errors';
import { checkDeadline, scope } from './budget';
import { flows, policyVersion } from './policy';
import { normalizeUrl } from '../../utils/urlValidator';
import { sha256Hex } from '../../utils/contentHash';
import type { ReadFromPageInputType } from '../../mcp/schemas';
import type { ReadPayload, RetrievalInfo } from '../../mcp/results/contract';

export interface PageState {
  input: ReadFromPageInputType;
  hash: string;
  payload: ReadPayload;
  retrieval: RetrievalInfo;
}
export interface Position {
  index: number;
  offset: number;
}
const representation = 1;
const ttl = 5 * 60_000;
const encryptionKey = randomBytes(32);
const macKey = randomBytes(32);
const sessions = new WeakMap<object, string>();
export function sessionFor(transport?: object, sessionId?: string) {
  if (!transport) return 'direct';
  let id = sessions.get(transport);
  if (!id) {
    id = randomBytes(16).toString('hex');
    sessions.set(transport, id);
  }
  return sessionId === undefined ? id : sha256Hex(JSON.stringify([id, sessionId]));
}
function scopeId(session: string) {
  return sha256Hex(
    JSON.stringify([
      session,
      getEnvironment().DATA_DIR,
      configurationGeneration(),
      policyVersion,
      representation,
    ])
  );
}
interface Snapshot {
  scope: string;
  document: string;
  hash: string;
  expires: number;
  binding: string;
  iv: Buffer;
  tag: Buffer;
  encrypted: Buffer;
  chunks: number;
}
interface Entry {
  snapshot: Snapshot;
  position: Position[];
}
const entries = new Map<string, Entry>();
const retired = new Map<string, 'cursor_stale' | 'cursor_revoked'>();
function remove(key: string, reason: 'cursor_stale' | 'cursor_revoked') {
  entries.delete(key);
  retired.set(key, reason);
  if (retired.size > 2048) retired.delete(retired.keys().next().value!);
}
let timer: NodeJS.Timeout | undefined;
function expire() {
  const now = Date.now();
  for (const [key, { snapshot }] of entries)
    if (snapshot.expires <= now) remove(key, 'cursor_stale');
}
export function invalidateContinuations(url?: string, replacementHash?: string) {
  if (!entries.size) return;
  const document =
    url === undefined || !URL.canParse(url) || !/^https?:/i.test(url)
      ? undefined
      : sha256Hex(normalizeUrl(url));
  for (const [key, { snapshot }] of entries) {
    if (document && document !== snapshot.document) continue;
    if (replacementHash !== snapshot.hash)
      remove(key, replacementHash ? 'cursor_stale' : 'cursor_revoked');
  }
}
function seal(state: PageState, session: string): Snapshot | undefined {
  const bytes = serialize(state);
  if (bytes.length > Math.min(16 * 1024 * 1024, scope().budget.limits.textBytes)) return;
  const iv = randomBytes(12);
  const owner = scopeId(session);
  const document = sha256Hex(normalizeUrl(state.input.url));
  const expires = Date.now() + ttl;
  // The encrypted state includes the effective options, query, method and ordered
  // eligible results. The handle authenticates this exact snapshot and position.
  const binding = JSON.stringify([
    'web.readFromPage',
    owner,
    document,
    state.hash,
    expires,
    iv.toString('hex'),
  ]);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
  cipher.setAAD(Buffer.from(binding));
  const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return {
    scope: owner,
    document,
    hash: state.hash,
    expires,
    binding,
    iv,
    encrypted,
    tag: cipher.getAuthTag(),
    chunks: state.payload.queries.reduce((sum, q) => sum + q.results.length, 0),
  };
}
function handle(snapshot: Snapshot, position: Position[]) {
  return createHmac('sha256', macKey)
    .update(snapshot.binding)
    .update(snapshot.tag)
    .update(JSON.stringify(position))
    .digest('base64url');
}
export function issue(state: PageState, position: Position[], session: string, previous?: string) {
  checkDeadline();
  if (!flows().retain) return;
  expire();
  const snapshot = previous ? entries.get(previous)?.snapshot : seal(state, session);
  if (!snapshot || snapshot.scope !== scopeId(session) || snapshot.expires <= Date.now()) return;
  const key = handle(snapshot, position);
  if (entries.has(key)) return key;
  const seen = new Set<Snapshot>();
  let count = 0,
    local = 0,
    total = 0;
  for (const entry of entries.values()) {
    const s = entry.snapshot;
    if (s.scope === snapshot.scope) count++;
    if (seen.has(s)) continue;
    seen.add(s);
    total += s.encrypted.length;
    if (s.scope === snapshot.scope) local += s.encrypted.length;
  }
  const extra = seen.has(snapshot) ? 0 : snapshot.encrypted.length;
  if (
    count >= 256 ||
    entries.size >= 1024 ||
    local + extra > 16 * 1024 * 1024 ||
    total + extra > 32 * 1024 * 1024
  )
    return;
  entries.set(key, { snapshot, position: structuredClone(position) });
  if (!timer)
    timer = setInterval(() => {
      expire();
      if (!entries.size) {
        clearInterval(timer);
        timer = undefined;
      }
    }, 1000).unref();
  return key;
}
export function resume(key: string, session: string) {
  checkDeadline();
  expire();
  const entry = entries.get(key);
  if (!entry) throw new ControlError(retired.get(key) ?? 'invalid_cursor');
  const { snapshot: s, position } = entry;
  if (!flows().retain || s.scope !== scopeId(session)) throw new ControlError('cursor_revoked');
  if (key !== handle(s, position)) throw new ControlError('invalid_cursor');
  const { budget } = scope();
  budget.charge('chunks', s.chunks);
  budget.charge('textBytes', s.encrypted.length);
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey, s.iv);
  decipher.setAAD(Buffer.from(s.binding));
  decipher.setAuthTag(s.tag);
  const state = deserialize(
    Buffer.concat([decipher.update(s.encrypted), decipher.final()])
  ) as PageState;
  budget.queries(state.input.query);
  if (state.hash !== s.hash || sha256Hex(normalizeUrl(state.input.url)) !== s.document)
    throw new ControlError('cursor_stale');
  return { state, position: structuredClone(position) };
}
