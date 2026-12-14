import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { serialize, deserialize } from 'node:v8';
import { configurationGeneration, getEnvironment } from '../../config/environment';
import { textBytes } from '../content/textBytes';
import { ControlError } from '../errors';
import { checkDeadline, scope, type Budget } from './budget';
import { flows, policyVersion } from './policy';
import { normalizeUrl } from '../../utils/urlValidator';
import { sha256Hex } from '../../utils/contentHash';
import type { ReadFromPageInputType } from '../../mcp/schemas';
import type { ReadPayload, RetrievalInfo } from '../../mcp/results/contract';

export interface PageState {
  inspection?: import('./inbound/coverage').Inspection;
  generation: number;
  input: ReadFromPageInputType;
  hash: string;
  payload: ReadPayload;
  retrieval: RetrievalInfo;
  ownerRanks?: (number | undefined)[];
  continuation?: ReadPayload['queries'];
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
  generation: number;
  scope: string;
  document: string;
  hash: string;
  expires: number;
  binding: string;
  iv: Buffer;
  tag: Buffer;
  encrypted: Buffer;
  chunks: number;
  textBytes: number;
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
// A read captures its generation before waiting for the page lock. Generations
// are never reused, even after a bulk purge or eviction of an idle document.
let sequence = 0;
const generations = new Map<string, { id: number; hash?: string }>();
export function beginRead(url: string) {
  const document = sha256Hex(normalizeUrl(url));
  const current = generations.get(document);
  if (current) return current.id;
  if (generations.size >= 2048) {
    const live = new Set([...entries.values()].map(e => e.snapshot.document));
    for (const key of generations.keys()) {
      if (live.has(key)) continue;
      generations.delete(key);
      break;
    }
  }
  generations.set(document, { id: ++sequence });
  return sequence;
}
export function invalidateContinuations(url?: string, replacementHash?: string, reader?: number) {
  const document =
    url === undefined || !URL.canParse(url) || !/^https?:/i.test(url)
      ? undefined
      : sha256Hex(normalizeUrl(url));
  const current = document && generations.get(document);
  if (reader !== undefined && (!current || current.id !== reader)) return reader;
  if (!document) generations.clear();
  else if (!replacementHash) generations.delete(document);
  else if (current) {
    if (current.hash && current.hash !== replacementHash) current.id = ++sequence;
    current.hash = replacementHash;
  }
  for (const [key, { snapshot }] of entries) {
    if (document && document !== snapshot.document) continue;
    if (replacementHash !== snapshot.hash)
      remove(key, replacementHash ? 'cursor_stale' : 'cursor_revoked');
  }
  return current ? current.id : undefined;
}
function seal(state: PageState, session: string): Snapshot | undefined {
  const ids = new Set<string>();
  let work = textBytes(state.payload.title);
  for (const q of state.payload.queries) {
    for (const chunk of q.results) {
      if (!chunk?.text) continue;
      ids.add(chunk.id);
      // Reconstruct repeated strings, but only one extracted chunk per ID.
      work += textBytes(chunk.text) + textBytes(chunk.sectionPath);
    }
  }
  const { limits } = scope().budget;
  if (ids.size > limits.chunks || work > limits.textBytes) return;
  const bytes = serialize(state);
  if (bytes.length > 16 * 1024 * 1024) return;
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
    state.generation,
    ids.size,
    work,
    expires,
    iv.toString('hex'),
  ]);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
  cipher.setAAD(Buffer.from(binding));
  const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return {
    generation: state.generation,
    scope: owner,
    document,
    hash: state.hash,
    expires,
    binding,
    iv,
    encrypted,
    tag: cipher.getAuthTag(),
    chunks: ids.size,
    textBytes: work,
  };
}
function handle(snapshot: Snapshot, position: Position[]) {
  return createHmac('sha256', macKey)
    .update(snapshot.binding)
    .update(snapshot.tag)
    .update(JSON.stringify(position))
    .digest('base64url');
}
// Only the handle minted for this response can be advertised. Allocation
// probes reserve space using a placeholder and never pass through this gate.
const issued = new WeakMap<Budget, string>();
function markIssued(key: string) {
  issued.set(scope().budget, key);
  return key;
}
export function issuedForRead(key: string, url: string) {
  checkDeadline();
  const entry = entries.get(key);
  return (
    !!entry &&
    issued.get(scope().budget) === key &&
    flows().retain &&
    entry.snapshot.expires > Date.now() &&
    entry.snapshot.document === sha256Hex(normalizeUrl(url)) &&
    handle(entry.snapshot, entry.position) === key
  );
}
export function issue(state: PageState, position: Position[], session: string, previous?: string) {
  checkDeadline();
  if (!flows().retain) return;
  expire();
  const snapshot = previous ? entries.get(previous)?.snapshot : seal(state, session);
  if (!snapshot || snapshot.scope !== scopeId(session) || snapshot.expires <= Date.now()) return;
  const current = generations.get(snapshot.document);
  if (
    !current ||
    current.id !== snapshot.generation ||
    (current.hash && current.hash !== snapshot.hash)
  )
    return;
  current.hash = snapshot.hash;
  const key = handle(snapshot, position);
  if (entries.has(key)) return markIssued(key);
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
  return markIssued(key);
}
export function resume(key: string, session: string) {
  checkDeadline();
  expire();
  const entry = entries.get(key);
  if (!entry) throw new ControlError(retired.get(key) ?? 'invalid_cursor');
  const { snapshot: s, position } = entry;
  if (
    generations.get(s.document)?.id !== s.generation ||
    !flows().retain ||
    s.scope !== scopeId(session)
  )
    throw new ControlError('cursor_revoked');
  if (key !== handle(s, position)) throw new ControlError('invalid_cursor');
  const { budget } = scope();
  budget.charge('chunks', s.chunks);
  budget.charge('textBytes', s.textBytes);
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
