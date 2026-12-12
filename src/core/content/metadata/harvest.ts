import { load } from 'cheerio';
import { flattenJsonLd, selectJsonLdEntity, type JsonLdEntity } from './jsonld';

export type Source = 'json-ld' | 'meta' | 'inferred' | null;
export interface Candidate {
  value: unknown;
  source: Exclude<Source, null>;
}
export type Harvested = Record<
  'title' | 'siteName' | 'byline' | 'publishedAt' | 'modifiedAt' | 'lang' | 'canonicalUrl',
  Candidate[]
>;

export function cap(value: string, limit = 1000): string {
  return Array.from(value.trim()).slice(0, limit).join('');
}
export function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? cap(value) : null;
}
export function validLang(value: unknown): string | null {
  if (Array.isArray(value)) return validLang(value[0]);
  if (value && typeof value === 'object') {
    const item = value as Record<string, unknown>;
    return validLang(item['@id'] ?? item.name);
  }
  return typeof value === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(value.trim())
    ? cap(value)
    : null;
}
export function validCanonical(value: unknown, requestUrl: string): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const target = new URL(value.trim(), requestUrl),
      request = new URL(requestUrl);
    const host = (url: URL): string => url.hostname.toLowerCase().replace(/^www\./, '');
    return ['http:', 'https:'].includes(target.protocol) && host(target) === host(request)
      ? cap(target.href, 2048)
      : null;
  } catch {
    return null;
  }
}
function name(value: unknown): string | null {
  if (typeof value === 'string') return stringValue(value);
  if (value && typeof value === 'object' && !Array.isArray(value))
    return stringValue((value as Record<string, unknown>).name);
  return null;
}
function author(value: unknown): string | null {
  const items = Array.isArray(value) ? value : [value];
  const names = items
    .map(item =>
      typeof item === 'string'
        ? item.trim()
        : item &&
            typeof item === 'object' &&
            !Array.isArray(item) &&
            typeof (item as Record<string, unknown>).name === 'string'
          ? ((item as Record<string, unknown>).name as string).trim()
          : null
    )
    .filter((item): item is string => Boolean(item));
  return names.length ? cap(names.join(', ')) : null;
}
function questionDate(entity: JsonLdEntity): unknown {
  const type = entity['@type'];
  const types = Array.isArray(type) ? type : [type];
  const qa = types.some(
    item => typeof item === 'string' && item.split(/[/#]/).pop()?.toLowerCase() === 'qapage'
  );
  if (!qa) return entity.datePublished;
  const main = entity.mainEntity;
  const question = Array.isArray(main) ? main[0] : main;
  return question && typeof question === 'object'
    ? (question as Record<string, unknown>).dateCreated
    : null;
}

export function harvestMetadata(html: string, url: string): Harvested {
  const $ = load(html);
  const result: Harvested = {
    title: [],
    siteName: [],
    byline: [],
    publishedAt: [],
    modifiedAt: [],
    lang: [],
    canonicalUrl: [],
  };
  const add = (field: keyof Harvested, value: unknown, source: Exclude<Source, null>): void => {
    if (value !== null && value !== undefined) result[field].push({ value, source });
  };
  const meta = (key: string): string | null => {
    const element = $('[property], [name]')
      .filter((_, el) =>
        [$(el).attr('property'), $(el).attr('name')].some(
          attr => attr?.toLowerCase() === key.toLowerCase()
        )
      )
      .first();
    return (
      element.attr('content') ??
      element.attr('datetime') ??
      (element.is('meta') ? null : element.text())
    );
  };
  const itemprop = (key: string): string | null => {
    const element = $('[itemprop]')
      .filter((_, el) => ($(el).attr('itemprop') ?? '').toLowerCase() === key.toLowerCase())
      .first();
    return (
      element.attr('datetime') ??
      element.attr('content') ??
      (element.length ? element.text() : null)
    );
  };
  const canonicalHref = $('link[rel]')
    .filter((_, el) => ($(el).attr('rel') ?? '').toLowerCase().split(/\s+/).includes('canonical'))
    .first()
    .attr('href');
  const canonical = validCanonical(canonicalHref, url);
  const ogUrl = validCanonical(meta('og:url'), url);
  const titles = [meta('og:title'), $('title').first().text()].filter((item): item is string =>
    Boolean(item?.trim())
  );
  const blocks = $('script[type]')
    .filter(
      (_, el) =>
        ($(el).attr('type') ?? '').toLowerCase().split(';')[0].trim() === 'application/ld+json'
    )
    .map((_, el) => $(el).html() ?? '')
    .get();
  const entity = selectJsonLdEntity(flattenJsonLd(blocks), canonical ?? ogUrl, titles);

  if (entity) {
    add('title', entity.headline, 'json-ld');
    add('siteName', name(entity.publisher), 'json-ld');
    add('byline', author(entity.author), 'json-ld');
    add('publishedAt', questionDate(entity), 'json-ld');
    add('modifiedAt', entity.dateModified, 'json-ld');
    add('lang', entity.inLanguage, 'json-ld');
  }
  // Insert higher priority OpenGraph candidates before JSON-LD publisher.
  result.siteName.unshift({ value: meta('og:site_name'), source: 'meta' });
  add('title', meta('og:title'), 'meta');
  add('title', $('title').first().text(), 'inferred');
  add('title', $('h1').first().text(), 'inferred');
  add('byline', meta('author'), 'meta');
  add('publishedAt', meta('article:published_time'), 'meta');
  add('publishedAt', meta('parsely-pub-date'), 'meta');
  add('publishedAt', itemprop('datePublished'), 'inferred');
  add('modifiedAt', meta('article:modified_time'), 'meta');
  add('modifiedAt', meta('og:updated_time'), 'meta');
  add('modifiedAt', itemprop('dateModified'), 'inferred');
  add('lang', $('html').first().attr('lang'), 'inferred');
  add('lang', meta('og:locale')?.replace(/_/g, '-'), 'meta');
  add('canonicalUrl', canonical, 'meta');
  add('canonicalUrl', ogUrl, 'meta');
  return result;
}
