import '../../../fixtures/publicDeployment';
import { extractMetadata } from '../../../../src/core/content/metadata';

const capacity = 16 * 1024 * 1024;
const metadata = extractMetadata('', { url: 'https://example.com' });
let cache: typeof import('../../../../src/core/content/pageTextCache');

beforeEach(async () => {
  jest.resetModules();
  cache = await import('../../../../src/core/content/pageTextCache');
});

function remember(url: string, length = 1) {
  return cache.rememberPageText(
    url,
    {
      textContent: 'x'.repeat(length),
      markdownContent: '',
      sectionPaths: [],
      extractionMethod: 'cheerio',
    },
    metadata
  );
}

test('the 65th page evicts the least recently read page and stays cached', () => {
  for (let i = 0; i < 64; i++) remember(String(i));
  expect(cache.getPageText('0')).toBeDefined();
  remember('64');
  expect(cache.getPageText('1')).toBeUndefined();
  expect(cache.getPageText('0')).toBeDefined();
  expect(cache.getPageText('64')).toBeDefined();
});

test('exceeding the text cap evicts as many LRU pages as needed and keeps the new page', () => {
  remember('hot', capacity / 2);
  remember('cold', capacity / 4);
  remember('cool', capacity / 4);
  expect(cache.getPageText('hot')).toBeDefined();
  remember('new', capacity / 2);
  expect(cache.getPageText('cold')).toBeUndefined();
  expect(cache.getPageText('cool')).toBeUndefined();
  expect(cache.getPageText('hot')).toBeDefined();
  expect(cache.getPageText('new')).toBeDefined();
});

test('an oversized refresh returns uncached text, drops the stale copy and preserves the cap', () => {
  remember('resident', capacity - 1);
  remember('refresh');
  expect(remember('refresh', capacity + 1).text.length).toBe(capacity + 1);
  expect(cache.getPageText('refresh')).toBeUndefined();
  expect(cache.getPageText('resident')).toBeDefined();

  remember('fits');
  expect(cache.getPageText('resident')).toBeDefined();
  remember('overflow');
  expect(cache.getPageText('fits')).toBeUndefined();
  expect(cache.getPageText('resident')).toBeDefined();
  expect(cache.getPageText('overflow')).toBeDefined();
});
