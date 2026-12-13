import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { extractContent, JS_HEAVY_HOSTS } from '../../../../src/core/content/htmlContentExtractor';
import { extractWithReadability } from '../../../../src/core/content/extractors/readabilityExtractor';
import { extractWithCheerio } from '../../../../src/core/content/extractors/cheerioExtractor';
import { extractWithSpa } from '../../../../src/core/content/extractors/spaExtractor';
import { extractWithRaw } from '../../../../src/core/content/extractors/rawExtractor';

// Keep the routing doubles in this Jest realm. Worker dispatch has separate real-worker tests.
jest.mock('../../../../src/core/content/inlineExtraction', () => ({
  canExtractInline: () => true,
}));

jest.mock('../../../../src/core/content/extractors/readabilityExtractor', () => ({
  extractWithReadability: jest.fn(async () => null),
}));
jest.mock('../../../../src/core/content/extractors/cheerioExtractor', () => ({
  extractWithCheerio: jest.fn(async () => ({
    textContent: 'Static content '.repeat(20),
    markdownContent: 'Static content',
    sectionPaths: [],
    extractionMethod: 'cheerio',
  })),
}));
jest.mock('../../../../src/core/content/extractors/spaExtractor', () => {
  const actual = jest.requireActual<
    typeof import('../../../../src/core/content/extractors/spaExtractor')
  >('../../../../src/core/content/extractors/spaExtractor');
  return {
    ...actual,
    extractWithSpa: jest.fn(async () => ({
      textContent: 'Browser article '.repeat(50),
      markdownContent: 'Browser article',
      sectionPaths: ['Browser article'],
      extractionMethod: 'browser',
    })),
  };
});
jest.mock('../../../../src/core/content/extractors/rawExtractor', () => ({
  extractWithRaw: jest.fn(async () => ({
    textContent: 'Loading',
    markdownContent: 'Loading',
    sectionPaths: [],
    extractionMethod: 'raw',
  })),
}));

describe('JavaScript-heavy host routing', () => {
  const thinHtml =
    '<html><head><script>' + 'x'.repeat(8000) + '</script></head><body>Loading</body></html>';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test.each(JS_HEAVY_HOSTS)('sends thin HTML from %s straight to the browser', async host => {
    const result = await extractContent(thinHtml, `https://www.${host}/post`);
    expect(result.extractionMethod).toBe('browser');
    expect(extractWithSpa).toHaveBeenCalledTimes(1);
    expect(extractWithReadability).not.toHaveBeenCalled();
    expect(extractWithCheerio).not.toHaveBeenCalled();
  });

  test.each(['example.com', 'fake-reddit.com', 'reddit.com.evil.test'])(
    'keeps the normal pipeline for %s',
    async host => {
      const result = await extractContent(thinHtml, `https://${host}/post`);
      expect(result.extractionMethod).toBe('cheerio');
      expect(extractWithReadability).toHaveBeenCalledTimes(1);
      expect(extractWithCheerio).toHaveBeenCalledTimes(1);
      expect(extractWithSpa).not.toHaveBeenCalled();
    }
  );

  test('keeps the normal pipeline for a text-rich listed host', async () => {
    const html = `<html><body><article>${'Article content '.repeat(100)}</article></body></html>`;
    const result = await extractContent(html, 'https://reddit.com/post');
    expect(result.extractionMethod).toBe('cheerio');
    expect(extractWithReadability).toHaveBeenCalledTimes(1);
    expect(extractWithSpa).not.toHaveBeenCalled();
  });

  test('falls back to raw extraction when the browser fails', async () => {
    jest.mocked(extractWithSpa).mockRejectedValueOnce(new Error('Browser blocked'));
    const result = await extractContent(thinHtml, 'https://reddit.com/post');
    expect(result.extractionMethod).toBe('raw');
    expect(extractWithRaw).toHaveBeenCalledTimes(1);
    expect(extractWithReadability).not.toHaveBeenCalled();
  });
});
