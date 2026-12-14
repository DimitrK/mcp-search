import { ControlError } from '../errors';
import { textBytes } from './textBytes';
import { getEnvironment } from '../../config/environment';
import { assertDirectoryScope, checkDocument, isQuarantined } from '../security/persistence';
import { decide, type Provenance, withProvenance } from '../security/provenance';
import { sha256Hex } from '../../utils/contentHash';
import {
  flows,
  indexCommitPending,
  onRecordInvalidated,
  reconcileDocument,
} from '../security/policy';
import { checkDeadline } from '../security/budget';
import type { ExtractionResult } from './types/extraction';
import type { HeadingInfo } from './extractors/markdownConverter';
import type { PageMetadata } from './metadata';

// The vector index stores rendered, overlapping chunks. Only an extraction
// snapshot preserves the original offsets needed for literal page searches.
export interface PageText {
  provenance?: Provenance;
  text: string;
  headings: HeadingInfo[];
  metadata: PageMetadata;
  raw: boolean;
  note?: string;
  // Only immutable snapshots carry precomputed response costs.
  responseBytes?: { title: number; metadata: number };
}

type Snapshot = PageText & { bytes: number; provenance: Provenance; fallback: boolean };
const pages = new Map<string, Snapshot>();
let deployment: ReturnType<typeof getEnvironment> | undefined;
function permitted() {
  checkDeadline();
  const env = getEnvironment();
  if (deployment !== env) {
    pages.clear();
    cachedBytes = 0;
    deployment = env;
  }
  return flows(env).retain;
}
const maxPages = 64;
const maxBytes = 16 * 1024 * 1024;
let cachedBytes = 0;

function forgetPageText(url: string) {
  const page = pages.get(url);
  if (!page) return;
  cachedBytes -= page.bytes;
  pages.delete(url);
}
onRecordInvalidated(forgetPageText);

// A 304 validates the committed index, never a later extraction whose
// embedding or write failed. The next find must fetch its own offsets.
export function discardFallbackPageText(url: string) {
  if (pages.get(url)?.fallback) forgetPageText(url);
}

export function getPageText(url: string): Snapshot | undefined {
  if (!permitted() || indexCommitPending(url)) return;
  const page = pages.get(url);
  if (page) {
    if (isQuarantined(url) || !decide(page.provenance.contentHash, page.provenance).retain) {
      forgetPageText(url);
      return;
    }
    pages.delete(url);
    pages.set(url, page);
  }
  return page;
}

export function rememberPageText(
  url: string,
  extraction: ExtractionResult,
  metadata: PageMetadata
): PageText {
  const { page, publish } = preparePageText(url, extraction, metadata);
  publish();
  return page;
}

export function preparePageText(url: string, extraction: ExtractionResult, metadata: PageMetadata) {
  const owner = getEnvironment();
  const page = {
    text: extraction.textContent,
    headings: extraction.textHeadings ?? [],
    metadata,
    raw: extraction.extractionMethod === 'raw',
    note: extraction.note,
  };
  checkDocument(url);
  const provenance = decide(sha256Hex(page.text), extraction.provenance);
  if (provenance.quarantined || provenance.classification === 'confidential') {
    forgetPageText(url);
    throw new ControlError('disclosure_denied');
  }
  return {
    page: withProvenance(page, provenance),
    publish: (fallback = false) => {
      if (getEnvironment() === owner) publishPageText(url, page, provenance, fallback);
    },
  };
}

function publishPageText(url: string, page: PageText, provenance: Provenance, fallback: boolean) {
  checkDocument(url);
  if (!permitted()) return;
  assertDirectoryScope();
  if (fallback) forgetPageText(url);
  else reconcileDocument(url, provenance.contentHash);
  if (!provenance.retain) return;
  const bytes = textBytes(page);
  if (bytes > maxBytes) return;
  const snapshot = structuredClone({
    ...page,
    bytes,
    responseBytes: { title: textBytes(page.metadata.title), metadata: textBytes(page.metadata) },
  });
  const record = { ...snapshot, provenance, fallback };
  Object.freeze(snapshot.responseBytes);
  for (const heading of snapshot.headings) Object.freeze(heading);
  Object.freeze(snapshot.headings);
  Object.freeze(snapshot.metadata.sources);
  Object.freeze(snapshot.metadata);
  pages.set(url, Object.freeze(record));
  cachedBytes += bytes;
  while (pages.size > maxPages || cachedBytes > maxBytes) {
    const [oldest, evicted] = pages.entries().next().value!;
    cachedBytes -= evicted.bytes;
    pages.delete(oldest);
  }
}
