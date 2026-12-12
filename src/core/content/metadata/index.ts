import type { ExtractionResult } from '../types/extraction';
import { load } from 'cheerio';
import { parseMetadataDate } from './dates';
import {
  harvestMetadata,
  stringValue,
  validCanonical,
  validLang,
  type Candidate,
  type Source,
} from './harvest';

type Field =
  | 'title'
  | 'siteName'
  | 'byline'
  | 'publishedAt'
  | 'modifiedAt'
  | 'lang'
  | 'canonicalUrl';
export type MetadataSources = Record<Field, Source>;
export interface PageMetadata {
  title: string | null;
  siteName: string | null;
  byline: string | null;
  publishedAt: string | null;
  modifiedAt: string | null;
  lang: string | null;
  canonicalUrl: string | null;
  wordCount: number | null;
  truncated: boolean | null;
  sources: MetadataSources;
}
export interface MetadataOptions {
  url: string;
  now?: Date;
  extraction?: ExtractionResult;
}

function countWords(markdown: string): number {
  const matches = markdown.match(
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
  );
  return matches?.length ?? 0;
}

export function extractMetadata(html: string, options: MetadataOptions): PageMetadata {
  const harvested = harvestMetadata(html, options.url);
  const now = options.now ?? new Date();
  const sources = {} as MetadataSources;
  const pick = (
    field: Field,
    candidates: Candidate[],
    validate: (value: unknown) => string | null
  ): string | null => {
    for (const candidate of candidates) {
      const value = validate(candidate.value);
      if (value !== null) {
        sources[field] = candidate.source;
        return value;
      }
    }
    sources[field] = null;
    return null;
  };
  const date = (field: 'publishedAt' | 'modifiedAt'): string | null => {
    for (const candidate of harvested[field]) {
      const parsed = parseMetadataDate(candidate.value, now);
      if (parsed) {
        sources[field] = parsed.inferred ? 'inferred' : candidate.source;
        return parsed.value;
      }
    }
    sources[field] = null;
    return null;
  };
  const extraction = options.extraction;
  const raw = extraction?.extractionMethod === 'raw';
  const rawDocument = raw ? load(html) : null;
  const title = rawDocument
    ? pick(
        'title',
        [{ value: rawDocument('title').first().text(), source: 'inferred' }],
        stringValue
      )
    : pick('title', harvested.title, stringValue);
  const siteName = raw ? null : pick('siteName', harvested.siteName, stringValue);
  const byline = raw
    ? null
    : pick(
        'byline',
        [...harvested.byline, { value: extraction?.byline, source: 'inferred' }],
        stringValue
      );
  const publishedAt = raw ? null : date('publishedAt');
  const modifiedAt = raw ? null : date('modifiedAt');
  if (raw) {
    sources.siteName = null;
    sources.byline = null;
    sources.publishedAt = null;
    sources.modifiedAt = null;
  }
  const lang = rawDocument
    ? pick(
        'lang',
        [{ value: rawDocument('html').first().attr('lang'), source: 'inferred' }],
        validLang
      )
    : pick('lang', harvested.lang, validLang);
  const canonicalUrl = pick('canonicalUrl', harvested.canonicalUrl, value =>
    validCanonical(value, options.url)
  );
  return {
    title,
    siteName,
    byline,
    publishedAt,
    modifiedAt,
    lang,
    canonicalUrl,
    wordCount: extraction ? countWords(extraction.markdownContent) : null,
    truncated: extraction
      ? raw || (extraction.extractionMethod === 'browser' && !extraction.browserSettled)
        ? null
        : false
      : null,
    sources,
  };
}
