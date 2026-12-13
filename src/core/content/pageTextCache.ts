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
}

const pages = new Map<string, PageText>();
const maxPages = 64;
const maxChars = 16 * 1024 * 1024;
let cachedChars = 0;

export function getPageText(url: string): PageText | undefined {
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
  cachedChars -= pages.get(url)?.text.length ?? 0;
  pages.delete(url);
  if (page.text.length > maxChars) return page;
  pages.set(url, page);
  cachedChars += page.text.length;
  while (pages.size > maxPages || cachedChars > maxChars) {
    const [oldest, evicted] = pages.entries().next().value!;
    cachedChars -= evicted.text.length;
    pages.delete(oldest);
  }
  return page;
}
