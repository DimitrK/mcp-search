import { textBytes } from './textBytes';
import { getEnvironment } from '../../config/environment';
import { flows } from '../security/policy';
import { checkDeadline } from '../security/budget';
import type { ExtractionResult } from './types/extraction';
import type { HeadingInfo } from './extractors/markdownConverter';
import type { PageMetadata } from './metadata';

// The vector index stores rendered, overlapping chunks. Only an extraction
// snapshot preserves the original offsets needed for literal page searches.
export interface PageText {
  text: string;
  headings: HeadingInfo[];
  metadata: PageMetadata;
  raw: boolean;
  note?: string;
  // Only immutable snapshots carry precomputed response costs.
  responseBytes?: { title: number; metadata: number };
}

type Snapshot = PageText & { bytes: number };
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

export function getPageText(url: string): Snapshot | undefined {
  if (!permitted()) return;
  const page = pages.get(url);
  if (page) {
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
  const page = {
    text: extraction.textContent,
    headings: extraction.textHeadings ?? [],
    metadata,
    raw: extraction.extractionMethod === 'raw',
    note: extraction.note,
  };
  if (!permitted()) return page;
  cachedBytes -= pages.get(url)?.bytes ?? 0;
  pages.delete(url);
  const bytes = textBytes(page);
  if (bytes > maxBytes) return page;
  const snapshot = structuredClone({
    ...page,
    bytes,
    responseBytes: { title: textBytes(metadata.title), metadata: textBytes(metadata) },
  });
  Object.freeze(snapshot.responseBytes);
  for (const heading of snapshot.headings) Object.freeze(heading);
  Object.freeze(snapshot.headings);
  Object.freeze(snapshot.metadata.sources);
  Object.freeze(snapshot.metadata);
  pages.set(url, Object.freeze(snapshot));
  cachedBytes += bytes;
  while (pages.size > maxPages || cachedBytes > maxBytes) {
    const [oldest, evicted] = pages.entries().next().value!;
    cachedBytes -= evicted.bytes;
    pages.delete(oldest);
  }
  return page;
}
