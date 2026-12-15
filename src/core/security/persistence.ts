import { inspectOutbound } from './outbound/inspector';
import { logger } from '../../utils/logger';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { getDataDirectory, getEnvironment } from '../../config/environment';
import { sha256Hex } from '../../utils/contentHash';
import { isHttpUrl, normalizeUrl } from '../../utils/urlValidator';
import { ControlError } from '../errors';
import { checkDeadline } from './budget';

function denied(): never {
  throw new ControlError('disclosure_denied');
}

// The ownership marker and quarantine outlive every model-specific database.
// Exclusive creation prevents two first writers from claiming the directory.
// An interrupted or unreadable marker fails closed.
export function assertDirectoryScope(claim = true) {
  checkDeadline();
  const root = getDataDirectory();
  const path = join(root, '.deployment-scope');
  const scope = getEnvironment().DEPLOYMENT_SCOPE;
  try {
    let fd: number;
    let creating = false;
    try {
      fd = openSync(path, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') denied();
      if (!claim) return;
      mkdirSync(root, { recursive: true });
      try {
        fd = openSync(path, 'wx+', 0o600);
        creating = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') denied();
        // Verify the winning claim on the same descriptor used to read it.
        fd = openSync(path, 'r');
      }
    }
    try {
      // A positional write leaves the descriptor at byte zero for verification.
      if (creating) writeSync(fd, scope, 0);
      const marker = fstatSync(fd);
      if (!marker.isFile() || marker.size !== Buffer.byteLength(scope)) denied();
      if (readFileSync(fd, 'utf8') !== scope) denied();
    } finally {
      closeSync(fd);
    }
  } catch {
    denied();
  }
}

function quarantinePath(url: string) {
  const identity = isHttpUrl(url) ? normalizeUrl(url) : url;
  return join(getDataDirectory(), '.quarantine', sha256Hex(identity));
}

export function isQuarantined(url: string) {
  assertDirectoryScope(false);
  try {
    return !!statSync(quarantinePath(url), { throwIfNoEntry: false });
  } catch {
    return denied();
  }
}

export function markQuarantined(url: string) {
  assertDirectoryScope();
  // A directory entry is the entire decision. There is no interval in which
  // a partially written marker could be interpreted as permission.
  mkdirSync(quarantinePath(url), { recursive: true, mode: 0o700 });
}

export function checkDocument(url: string) {
  const env = getEnvironment();
  if (
    [env.DEPLOYMENT_CLASSIFICATION, env.INPUT_CLASSIFICATION, env.DOCUMENT_CLASSIFICATION].includes(
      'confidential'
    ) ||
    isQuarantined(url)
  )
    denied();
}

// Keep the URL out of the provider payload while checking every HTTP batch
// and retry at actual submission, including mixed query/document requests.
const embeddingSource = new AsyncLocalStorage<string>();
export function withEmbeddingSource<T>(url: string, inputs: readonly string[], submit: () => T) {
  checkDocument(url);
  // Inspect the entire selected payload before a provider can split it into
  // batches. Retained and transient documents share this boundary.
  inspectOutbound(inputs, logger);
  return embeddingSource.run(url, submit);
}
export function checkEmbeddingSource() {
  const url = embeddingSource.getStore();
  if (url) checkDocument(url);
}
