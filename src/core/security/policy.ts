import { inspectOutbound } from './outbound/inspector';
import { logger } from '../../utils/logger';
import { checkEmbeddingSource } from './persistence';
import { capabilityChanged } from './capabilityEvents';
import { lookup } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import { z } from 'zod';
import { getEnvironment, type Environment } from '../../config/environment';
import { ControlError } from '../errors';
import { assertPublicHttpUrl, BlockedAddressError } from './publicHttpUrl';
import { checkDeadline, scope, track } from './budget';

export const policyVersion = 'i2a.1';

// §3.1 "Authorization of an endpoint permits a particular operation at that destination.
// Authorization to disclose the operation's payload is evaluated independently."
export function flows(env = getEnvironment()) {
  const sources = [
    env.DEPLOYMENT_CLASSIFICATION,
    env.INPUT_CLASSIFICATION,
    env.DOCUMENT_CLASSIFICATION,
  ];
  const eligible = sources.every(value => value === 'public');
  return {
    retain: eligible && env.ALLOW_RETENTION,
    embed: eligible && env.ALLOW_EMBEDDING_DISCLOSURE && env.ENABLE_SIMILARITY_SEARCH !== 'false',
    search:
      env.ALLOW_SEARCH_DISCLOSURE &&
      ![env.DEPLOYMENT_CLASSIFICATION, env.INPUT_CLASSIFICATION].includes('confidential'),
  };
}

export function requireRetention() {
  checkDeadline();
  if (!flows().retain) throw new ControlError('disclosure_denied');
}

// Live admissions also bind revalidation and ranking to a committed replacement
// in this deployment. Stored provenance is checked independently on every read.
interface Admission {
  identity: string;
  dimension?: number;
  incomplete?: boolean;
  cursorHash?: string;
}
const decisions = new WeakMap<Environment, Map<string, Admission>>();
// DuckDB can expose a COMMIT to other connections before the writer gets
// its acknowledgement. Hide affected admissions during that interval without
// destroying them on rollback. A table rebuild affects every URL.
const committing = new Set<{ deployment: Environment; url?: string }>();
export function beginIndexCommit(url?: string) {
  requireRetention();
  const entry = { deployment: getEnvironment(), url };
  committing.add(entry);
  return () => committing.delete(entry);
}
export function indexCommitPending(url: string) {
  for (const entry of committing)
    if (entry.deployment === getEnvironment() && (!entry.url || entry.url === url)) return true;
  return false;
}
// Every committed index replacement installs a new admission, even when
// the text, model and vector width are unchanged.
export function indexGeneration(url: string) {
  requireRetention();
  if (!indexCommitPending(url)) return decisions.get(getEnvironment())?.get('index:' + url);
}
// Freeze membership, never authorization. Eviction, replacement (even at
// the same hash) and deployment changes still revoke the original record.
export function snapshotAdmissions() {
  const atStart = new WeakSet(decisions.get(getEnvironment())?.values() ?? []);
  return (key: string) => {
    const current = decisions.get(getEnvironment())?.get(key);
    return !!current && atStart.has(current);
  };
}
export function admittedIndexDimension(url: string) {
  return indexGeneration(url)?.dimension;
}
export function hasDecision(key: string) {
  checkDeadline();
  return flows().retain && decisions.get(getEnvironment())?.has(key);
}
export function eligibleRecord(key: string, identity?: string | null) {
  checkDeadline();
  return (
    flows().retain &&
    !!identity &&
    decisions.get(getEnvironment())?.get(key)?.identity === identity &&
    !(key.startsWith('index:') && indexCommitPending(key.slice(6)))
  );
}
let revokeSnapshot: ((url: string) => void) | undefined;
export function onRecordInvalidated(listener: NonNullable<typeof revokeSnapshot>) {
  revokeSnapshot = listener;
}

export function invalidateRecord(key: string) {
  decisions.get(getEnvironment())?.delete(key);
  revokeSnapshot?.(key.slice(key.indexOf(':') + 1));
}
export function reconcileDocument(url: string, hash?: string) {
  // A text hash cannot attest to the title, metadata or heading offsets.
  revokeSnapshot?.(url);
  const records = decisions.get(getEnvironment());
  for (const key of ['index:' + url, 'http:' + url]) {
    // Revocation must finish even when the committing call has expired.
    if (!hash || records?.get(key)?.identity !== hash) records?.delete(key);
  }
}

export function invalidateIndexes() {
  const records = decisions.get(getEnvironment());
  if (records)
    for (const key of records.keys()) if (key.startsWith('index:')) invalidateRecord(key);
}
export function admitRecord(
  key: string,
  identity: string,
  {
    dimension,
    isIncomplete = false,
    cursorHash,
  }: { dimension?: number; isIncomplete?: boolean; cursorHash?: string } = {}
) {
  checkDeadline();
  const env = getEnvironment();
  if (!flows(env).retain) throw new ControlError('disclosure_denied');
  const records = decisions.get(env) ?? new Map<string, Admission>();
  // Reaffirming the same document after storage must preserve its width.
  if (dimension === undefined && records.get(key)?.identity === identity) return;
  // Legacy admissions use the original fixed-width schema. Replacements
  // supply the committed width, including zero for an empty, untyped index.
  if (dimension === undefined && key.startsWith('index:')) dimension = 1536;
  records.set(key, Object.freeze({ identity, dimension, incomplete: isIncomplete, cursorHash }));
  if (records.size > 1024) invalidateRecord(records.keys().next().value!);
  decisions.set(env, records);
}

export const providers = Object.freeze({
  google: 'https://www.googleapis.com/customsearch/v1',
  brave: 'https://api.search.brave.com/res/v1/web/search',
  duckduckgo: 'https://api.duckduckgo.com/',
  tavily: 'https://api.tavily.com/search',
});
export type Operation = keyof typeof providers | 'embedding';
interface Endpoint {
  url: string;
  addresses: readonly string[];
}
type Deployment = Partial<Record<Operation, Endpoint>>;
const approved = new WeakMap<Environment, Deployment>();
function deny(): never {
  throw new ControlError('endpoint_denied');
}
function host(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '');
}
function resolveHost(name: string) {
  return new Promise<string[]>((resolve, reject) => {
    if (isIP(name)) return resolve([name]);
    const timer = setTimeout(() => reject(new ControlError('endpoint_denied')), 5000);
    lookup(name, { all: true }, (error, records) => {
      clearTimeout(timer);
      if (error || !records.length) reject(new ControlError('endpoint_denied'));
      else resolve([...new Set(records.map(r => r.address))].sort());
    });
  });
}
async function pin(raw: string): Promise<Endpoint> {
  const url = new URL(raw);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    deny();
  return { url: url.href, addresses: await resolveHost(host(url)) };
}
export function embeddingUrl(base: string) {
  return new URL(base).href.replace(/\/$/, '') + '/v1/embeddings';
}
export function pinned(op: Operation) {
  return !!approved.get(getEnvironment())?.[op];
}
export async function authorizeEndpoints() {
  const env = getEnvironment();
  const policy = flows(env);
  const authorize = async (op: Operation, url: string) => {
    try {
      if (approved.get(env)?.[op]) return;
      const endpoint = await pin(url);
      // Publish only resolved operations. Never change an existing pin on retry.
      const resolved = approved.get(env) ?? {};
      if (resolved[op] || env !== getEnvironment()) return;
      resolved[op] = endpoint;
      approved.set(env, resolved);
      await capabilityChanged();
    } catch {
      return op;
    }
  };
  const failed = await Promise.all([
    policy.search &&
      authorize(env.SEARCH_PROVIDER, env.SEARCH_PROVIDER_URL ?? providers[env.SEARCH_PROVIDER]),
    policy.embed && authorize('embedding', embeddingUrl(env.EMBEDDING_SERVER_URL!)),
  ]);
  if (failed.some(Boolean)) throw new ControlError('endpoint_denied');
}

// Undici calls this lookup for the socket itself. Literal hosts are already fixed by
// the exact URL match. No connection pooling across operations or retry attempts.
function socketLookup(check: (addresses: string[]) => void): LookupFunction {
  return (name, options, callback) => {
    const { signal, page } = scope();
    let finish!: () => void;
    track(
      new Promise<void>(resolve => {
        finish = resolve;
      })
    );
    // dns.lookup cannot be interrupted. Revoke its socket callback immediately
    // on page cancellation so a delayed answer cannot spend fallback time.
    let revoked = false;
    const revoke = () => {
      revoked = true;
      finish();
      callback(new ControlError('endpoint_denied'), []);
    };
    if (signal.aborted) return revoke();
    // Standalone calls allow an already-running lookup a short grace period.
    // The aborted signal always forbids a late connection.
    let grace: NodeJS.Timeout | undefined;
    const abort = () => {
      if (page) revoke();
      else grace = setTimeout(revoke, 100);
    };
    signal.addEventListener('abort', abort, { once: true });
    lookup(name, { all: true }, (err, records) => {
      if (revoked) return;
      clearTimeout(grace);
      signal.removeEventListener('abort', abort);
      finish();
      if (signal.aborted) return revoke();
      try {
        checkDeadline();
      } catch {
        return revoke();
      }

      if (err || !records.length) return callback(new ControlError('endpoint_denied'), []);
      try {
        check([...new Set(records.map(r => r.address))].sort());
      } catch (error) {
        return callback(error as Error, []);
      }
      if (options.all) callback(null, records);
      else callback(null, records[0].address, records[0].family);
    });
  };
}
export function publicDestination(url: URL) {
  assertPublicHttpUrl(url.href);
  if (url.username || url.password) throw new BlockedAddressError();
  const services = Object.values(approved.get(getEnvironment()) ?? {});
  if (services.some(service => new URL(service.url).origin === url.origin))
    throw new BlockedAddressError();
  return socketLookup(addresses => {
    for (const address of addresses)
      assertPublicHttpUrl(isIP(address) === 6 ? `http://[${address}]/` : `http://${address}/`);
  });
}

export interface ServiceRequest {
  queryCount?: number;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
}
const tavily = z.strictObject({
  query: z.string(),
  topic: z.enum(['general', 'news', 'finance']),
  search_depth: z.enum(['basic', 'advanced', 'fast', 'ultra-fast']),
  max_results: z.number().int().min(1).max(20),
  time_range: z.enum(['day', 'week', 'month', 'year']).optional(),
});
const queryShapes = {
  google: z.strictObject({
    q: z.string(),
    num: z.string().regex(/^(?:[1-9]|10)$/),
    key: z.string(),
    cx: z.string(),
    dateRestrict: z.enum(['d1', 'w1', 'm1', 'y1']).optional(),
  }),
  brave: z.strictObject({
    q: z.string(),
    count: z.string().regex(/^(?:[1-9]|1\d|20)$/),
    freshness: z.enum(['pd', 'pw', 'pm', 'py']).optional(),
    result_filter: z.literal('news').optional(),
  }),
  duckduckgo: z.strictObject({
    q: z.string(),
    format: z.literal('json'),
    no_html: z.literal('1'),
    skip_disambig: z.literal('1'),
  }),
};
export function serviceDestination(op: Operation, raw: string, request: ServiceRequest) {
  const env = getEnvironment();
  if (!(op === 'embedding' ? flows(env).embed : flows(env).search))
    throw new ControlError('disclosure_denied');
  const pin = approved.get(env)?.[op];
  if (!pin) deny();
  const url = new URL(raw);
  const target = new URL(pin.url);
  const headers: Record<string, string> = {};
  const { budget } = scope();
  let body: string | undefined;
  let admit: (() => void) | undefined;
  if (op === 'embedding' || op === 'tavily') {
    if (
      request.method !== 'POST' ||
      !request.body ||
      url.href !== (op === 'embedding' ? pin.url : providers.tavily)
    )
      deny();
    const data = JSON.parse(request.body);
    if (op === 'embedding') {
      const parsed = z
        .strictObject({
          model: z.literal(env.EMBEDDING_MODEL_NAME!),
          input: z.array(z.string()).min(1).max(env.EMBEDDING_BATCH_SIZE),
        })
        .safeParse(data);
      if (!parsed.success) deny();
      const inputs = parsed.data.input;
      const prefix = inputs.slice(0, request.queryCount ?? 0);
      // The slot and every enclosing budget must admit the same POST, retries included.
      admit = () => {
        checkEmbeddingSource();
        inspectOutbound(inputs, logger);
        budget.submitEmbedding(inputs.length, prefix);
      };
    } else {
      const parsed = tavily.safeParse(data);
      if (!parsed.success) deny();
      inspectOutbound([parsed.data.query], logger);
      admit = () => budget.queries(parsed.data.query);
    }
    body = JSON.stringify(data);
    headers.Authorization =
      'Bearer ' + (op === 'embedding' ? env.EMBEDDING_SERVER_API_KEY : env.SEARCH_ENGINE_API_KEY);
    headers['Content-Type'] = 'application/json';
  } else {
    if (
      request.method !== 'GET' ||
      request.body !== undefined ||
      url.origin + url.pathname !== providers[op] ||
      url.username ||
      url.password ||
      url.hash
    )
      deny();
    const params = Object.fromEntries(url.searchParams);
    if (
      url.searchParams.size !== Object.keys(params).length ||
      !queryShapes[op].safeParse(params).success
    )
      deny();
    if (
      op === 'google' &&
      (params.key !== env.SEARCH_ENGINE_API_KEY || params.cx !== env.GOOGLE_SEARCH_ENGINE_ID)
    )
      deny();
    if (op === 'brave') headers['X-Subscription-Token'] = env.SEARCH_ENGINE_API_KEY!;
    headers.Accept = 'application/json';
    // Only the decoded query is supplied by the caller. The operation's
    // authentication fields are independently bound to the deployment.
    inspectOutbound([params.q], logger);
    admit = () => budget.queries(params.q);
    target.search = url.search;
  }
  return {
    url: target,
    admit,
    method: request.method,
    headers,
    body,
    lookup: socketLookup(addresses => {
      if (
        addresses.length !== pin.addresses.length ||
        addresses.some((a, i) => a !== pin.addresses[i])
      )
        deny();
    }),
  };
}
