import { extractMetadata } from '../../../../../src/core/content/metadata';
import { flattenJsonLd, selectJsonLdEntity } from '../../../../../src/core/content/metadata/jsonld';
import { parseMetadataDate } from '../../../../../src/core/content/metadata/dates';
import type { ExtractionResult } from '../../../../../src/core/content/types/extraction';

const url = 'https://example.com/story';
const now = new Date('2026-12-12T00:00:00Z');
const extraction = (
  markdownContent = 'hello world',
  method: ExtractionResult['extractionMethod'] = 'readability'
): ExtractionResult => ({
  textContent: 'different text content',
  markdownContent,
  sectionPaths: [],
  extractionMethod: method,
});
const read = (html: string, result = extraction()) =>
  extractMetadata(html, { url, now, extraction: result });
const jsonld = (body: string) => `<script type="application/ld+json">${body}</script>`;

describe('structured metadata acceptance', () => {
  test('1 NewsArticle offset date normalises to UTC with JSON-LD source', () => {
    const metadata = read(
      `<title>News</title>${jsonld('{"@type":"NewsArticle","headline":"News","datePublished":"2026-03-04T09:00:00+02:00"}')}`
    );
    expect(metadata.publishedAt).toBe('2026-03-04T07:00:00Z');
    expect(metadata.sources.publishedAt).toBe('json-ld');
    expect(metadata.title).toBe('News');
  });
  test('2 article published meta property or name supplies date', () => {
    const metadata = read('<meta property="article:published_time" content="2026-03-04">');
    expect(metadata.publishedAt).toBe('2026-03-04T00:00:00Z');
    expect(metadata.sources.publishedAt).toBe('meta');
  });
  test('3 article in a graph wins over breadcrumb and website, malformed block skipped', () => {
    const html = `<title>Story</title>${jsonld('{bad')}${jsonld(
      JSON.stringify({
        '@graph': [
          { '@type': 'BreadcrumbList', headline: 'Wrong', datePublished: '2025-01-01' },
          {
            '@type': 'https://schema.org/NewsArticle',
            headline: 'Story',
            author: { name: 'Reporter' },
          },
          { '@type': 'WebSite', name: 'Wrong outlet' },
        ],
      })
    )}`;
    const metadata = read(html);
    expect(metadata.title).toBe('Story');
    expect(metadata.byline).toBe('Reporter');
    expect(metadata.siteName).toBeNull();
  });
  test('4 invalid, ambiguous, or absent publish dates stay null and fall through', () => {
    for (const date of ['yesterday', '11/12/2026']) {
      const metadata = read(jsonld(JSON.stringify({ '@type': 'Article', datePublished: date })));
      expect(metadata.publishedAt).toBeNull();
      expect(metadata.sources.publishedAt).toBeNull();
    }
    expect(read('<title>Empty</title>').publishedAt).toBeNull();
    expect(
      read(
        `${jsonld('{"@type":"Article","datePublished":"yesterday"}')}<meta name="article:published_time" content="2026-03-04">`
      ).sources.publishedAt
    ).toBe('meta');
  });
  test('5 modified only never fills published date', () => {
    const metadata = read(
      `${jsonld('{"@type":"Article","dateModified":"2026-03-05"}')}<meta property="og:updated_time" content="2026-03-06">`
    );
    expect(metadata.modifiedAt).toBe('2026-03-05T00:00:00Z');
    expect(metadata.publishedAt).toBeNull();
  });
  test('6 relative, cross-host and empty canonicals', () => {
    expect(read('<link rel="canonical" href="/right">').canonicalUrl).toBe(
      'https://example.com/right'
    );
    expect(
      read('<link rel="canonical" href="https://other.example/right">').canonicalUrl
    ).toBeNull();
    expect(read('<link rel="canonical" href="">').canonicalUrl).toBeNull();
    expect(
      read('<meta property="og:url" content="https://www.example.com/right">').canonicalUrl
    ).toBe('https://www.example.com/right');
  });
  test('7 html lang claim beats Chinese text, og locale is fallback', () => {
    expect(read('<html lang="en"><body>中文内容</body></html>').lang).toBe('en');
    expect(read('<meta property="og:locale" content="pt_BR">').lang).toBe('pt-BR');
    expect(read('<p>中文内容</p>').lang).toBeNull();
  });
  test('10 same URL and content yield byte identical metadata', () => {
    const html = '<title>Stable</title><p>one two</p>';
    expect(JSON.stringify(read(html))).toBe(JSON.stringify(read(html)));
  });
  test('12 word count uses markdownContent and is stable', () => {
    const result = extraction('one two 中文 three');
    expect(read('<title>Count</title>', result).wordCount).toBe(5);
    expect(read('<title>Count</title>', result).wordCount).toBe(5);
  });
  test('13 QAPage takes question dateCreated and ignores answer datePublished', () => {
    const html = jsonld(
      JSON.stringify({
        '@type': 'QAPage',
        mainEntity: {
          '@type': 'Question',
          dateCreated: '2026-03-04',
          acceptedAnswer: { '@type': 'Answer', datePublished: '2026-04-04' },
        },
      })
    );
    expect(read(html).publishedAt).toBe('2026-03-04T00:00:00Z');
  });
  test('14 raw consent wall exposes only declared document facts and unknown coverage', () => {
    const html =
      '<html lang="en"><head><title>Consent</title><meta name="author" content="Wrong"><meta property="article:published_time" content="2026-03-04"><meta property="og:site_name" content="Wrong"><script type="application/ld+json">{"@type":"Article","headline":"Wrong headline","inLanguage":"de"}</script></head><body>Accept cookies</body></html>';
    expect(read(html, extraction('Accept cookies', 'raw'))).toMatchObject({
      title: 'Consent',
      lang: 'en',
      byline: null,
      publishedAt: null,
      siteName: null,
      truncated: null,
    });
  });
  test('archive with ten unmatched Articles abstains and duplicate ids conflict', () => {
    const entities = Array.from({ length: 10 }, (_, i) => ({
      '@type': 'Article',
      '@id': `https://example.com/${i}`,
      headline: `Story ${i}`,
    }));
    expect(selectJsonLdEntity(entities, null, ['Archive'])).toBeNull();
    expect(selectJsonLdEntity([entities[0], entities[0]], null, [])).toBeNull();
    expect(selectJsonLdEntity([entities[0]], null, ['Different title'])).toBeNull();
  });
  test('offsetless datetime is UTC with inferred source and RFC without zone is rejected', () => {
    const metadata = read(jsonld('{"@type":"Article","datePublished":"2026-03-04T09:00"}'));
    expect(metadata.publishedAt).toBe('2026-03-04T09:00:00Z');
    expect(metadata.sources.publishedAt).toBe('inferred');
    expect(parseMetadataDate('Wed, 04 Mar 2026 09:00:00', now)).toBeNull();
    expect(parseMetadataDate('Tue, 31 Feb 2026 09:00:00 GMT', now)).toBeNull();
    expect(flattenJsonLd(['{bad', '{"@type":"Article"}'])).toHaveLength(1);
  });
});
