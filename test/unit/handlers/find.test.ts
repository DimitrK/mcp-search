import '../../fixtures/publicDeployment';
import { semanticChunker } from '../../../src/core/content/chunker';
import { handleReadFromPage } from '../../../src/handlers/readFromPage';
import { createChildLogger } from '../../../src/utils/logger';
import { fetchUrl } from '../../../src/core/content/httpContentFetcher';
import { extractWithReadability } from '../../../src/core/content/extractors/readabilityExtractor';
import { extractWithCheerio } from '../../../src/core/content/extractors/cheerioExtractor';
import { getDocument } from '../../../src/core/vector/store/documents';
import { getAllChunksByUrl } from '../../../src/core/vector/store/chunks';
import { SimilaritySearchManager } from '../../../src/core/similarity/similaritySearchManager';

jest.mock('../../../src/core/content/httpContentFetcher', () => ({ fetchUrl: jest.fn() }));
jest.mock('../../../src/core/content/extractors/readabilityExtractor', () => ({
  extractWithReadability: jest.fn(),
}));
jest.mock('../../../src/core/vector/store/documents', () => ({ getDocument: jest.fn() }));
jest.mock('../../../src/core/vector/store/chunks', () => ({ getAllChunksByUrl: jest.fn() }));
jest.mock('../../../src/core/similarity/similaritySearchManager', () => ({
  SimilaritySearchManager: { create: jest.fn() },
}));

const { extractContent: extract } = jest.requireActual<
  typeof import('../../../src/core/content/htmlContentExtractor')
>('../../../src/core/content/htmlContentExtractor');
const logger = createChildLogger('find');
let url: string;
let pageNumber = 0;

function page(text: string) {
  jest.mocked(extractWithReadability).mockResolvedValue({
    textContent: text,
    markdownContent: text,
    sectionPaths: [],
    extractionMethod: 'cheerio',
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  url = 'https://example.com/page-' + ++pageNumber;
  jest.mocked(fetchUrl).mockResolvedValue({ statusCode: 200, bodyText: '<title>Page</title>' });
});

async function read(args: Record<string, unknown>) {
  return (await handleReadFromPage({ url, ...args }, logger)).content[0].text;
}

async function find(pattern: string, options = {}) {
  return JSON.parse(await read({ find: { pattern, ...options } })).payload;
}

test('finds literal text in document order without indexing or embedding warnings', async () => {
  page('A.b axb a.b');
  const result = await find('a.b');
  expect(result.matches).toEqual([
    { sourceId: 's1', text: 'A.b', offset: 0, context: 'A.b axb a.b', sectionPath: [] },
    { sourceId: 's1', text: 'a.b', offset: 8, context: 'A.b axb a.b', sectionPath: [] },
  ]);
  expect(result).not.toHaveProperty('warnings');
  expect(result).not.toHaveProperty('note');
  expect(SimilaritySearchManager.create).not.toHaveBeenCalled();
  expect(getDocument).not.toHaveBeenCalled();
  expect(getAllChunksByUrl).not.toHaveBeenCalled();
});

test('case sensitivity preserves spelling, accents and original UTF-16 offsets', async () => {
  page('İ😀CAFÉ café');
  expect((await find('café')).matches).toMatchObject([
    { text: 'CAFÉ', offset: 3 },
    { text: 'café', offset: 8 },
  ]);
  expect((await find('café', { caseSensitive: true })).matches).toMatchObject([
    { text: 'café', offset: 8 },
  ]);
  expect((await find('😀')).matches).toMatchObject([{ text: '😀', offset: 1 }]);
});

test('literal folding preserves offsets across Kelvin signs, expansions and astral letters', async () => {
  page('İK k 𐐀𐐨');
  expect((await find('k')).matches).toMatchObject([
    { text: 'K', offset: 1 },
    { text: 'k', offset: 3 },
  ]);
  expect((await find('𐐨')).matches).toMatchObject([
    { text: '𐐀', offset: 5 },
    { text: '𐐨', offset: 7 },
  ]);
  expect((await find('i')).matches).toEqual([]);
});

test('whole words exclude Unicode letters, marks, digits and underscores on either side', async () => {
  page('égo goé _go go2 go\u0301 (Go) go');
  expect((await find('go', { wholeWord: true })).matches).toMatchObject([
    { text: 'Go', offset: 21 },
    { text: 'go', offset: 25 },
  ]);
});

test('whole words allow emoji and exclude supplementary letters on either side', async () => {
  // U+10400 is a Deseret letter. Both it and the emoji occupy two UTF-16 units.
  page('😀go go😀 𐐀go go𐐀');
  expect((await find('go', { wholeWord: true })).matches).toMatchObject([
    { offset: 2 },
    { offset: 5 },
  ]);
});

test('merges chains of overlaps but counts adjacent matches separately', async () => {
  page('abababa abaaba');
  const result = await find('aba');
  expect(result.matches).toMatchObject([
    { text: 'abababa', offset: 0 },
    { text: 'aba', offset: 8 },
    { text: 'aba', offset: 11 },
  ]);
  expect(result.totalMatches).toBe(3);
  expect(result.truncated).toBe(false);
});

test('trims partial words inside the window and clips both page edges', async () => {
  page('hit one lengthy two hit');
  expect((await find('hit', { contextChars: 6 })).matches).toMatchObject([
    { offset: 0, context: 'hit one' },
    { offset: 20, context: 'two hit' },
  ]);
});

test('clips surrogate pairs inward at both context edges', async () => {
  page('z😀hit🐝z');
  expect((await find('hit', { contextChars: 1 })).matches[0].context).toBe('hit');
  expect((await find('hit', { contextChars: 2 })).matches[0].context).toBe('😀hit🐝');
});

test('a miss succeeds with a note and no results', async () => {
  page('plain text');
  expect(await find('absent')).toMatchObject({
    matches: [],
    totalMatches: 0,
    truncated: false,
    note: expect.stringMatching(/no matches/i),
  });
});

test('limits only returned windows, counting all merged matches in document order', async () => {
  page('aaaa aa aaa aa');
  expect(await find('aa', { maxResults: 2, contextChars: 0 })).toMatchObject({
    matches: [
      { text: 'aaaa', offset: 0, context: 'aaaa' },
      { text: 'aa', offset: 5, context: 'aa' },
    ],
    truncated: true,
    totalMatches: 4,
  });
});

test('counts dense hits and handles long near-misses on two MiB without unbounded results', async () => {
  page('a'.repeat(2 ** 21));
  const { payload: result, delivery } = JSON.parse(await read({ find: { pattern: 'a' } }));
  expect(delivery.reason).toBe('continuation_unavailable');
  expect(result.totalMatches).toBe(2 ** 21);
  expect(result.truncated).toBe(true);
  expect(result.matches.length).toBeGreaterThan(0);
  expect(result.matches.length).toBeLessThanOrEqual(20);
  expect(result.matches[0].context.length).toBeLessThanOrEqual(121);
  expect((await find('a'.repeat(1023) + 'b')).matches).toEqual([]);
});

test('reuses full text without HTTP and emits identical bytes even on fresh extraction', async () => {
  page('cache this');
  const args = { find: { pattern: 'cache' } };
  const first = await read(args);
  expect(await read(args)).toBe(first);
  expect(fetchUrl).toHaveBeenCalledTimes(1);
  expect(await read({ ...args, forceRefresh: true })).toBe(first);
  expect(fetchUrl).toHaveBeenCalledTimes(2);
  expect(getDocument).not.toHaveBeenCalled();
  expect(getAllChunksByUrl).not.toHaveBeenCalled();
  expect(SimilaritySearchManager.create).not.toHaveBeenCalled();
});

test('ordinary reads populate the cache and forced finds replace it', async () => {
  page('first snapshot');
  await read({});
  jest.clearAllMocks();
  const cached = JSON.parse(
    await read({ find: { pattern: 'snapshot' }, includeMetadata: false })
  ).payload;
  expect(fetchUrl).not.toHaveBeenCalled();
  expect(cached).not.toHaveProperty('metadata');
  expect(cached.matches[0].offset).toBe(6);
  page('new snapshot');
  await read({ find: { pattern: 'new' }, forceRefresh: true });
  expect((await find('snapshot')).matches[0].offset).toBe(4);
  expect(fetchUrl).toHaveBeenCalledTimes(1);
  expect(getDocument).not.toHaveBeenCalled();
  expect(SimilaritySearchManager.create).not.toHaveBeenCalled();
});

test('uses the starting section for cross-chunk matches and distinguishes repeated heading text', async () => {
  const html = `<main><h1>Guide</h1>
    <p>Later is a heading below. needle in the first paragraph. More text to ensure static extraction. across</p>
    <h2>Later</h2> <p>needle in the next section.</p></main>`;
  const extraction = await extract(html, url);
  const chunks = semanticChunker.chunk(extraction);
  expect(chunks).toHaveLength(2);
  expect(chunks.every(chunk => !chunk.text.includes('across Later'))).toBe(true);
  jest.mocked(extractWithReadability).mockResolvedValue(extraction);
  const result = await find('across Later');
  expect(result.matches).toMatchObject([{ text: 'across Later', sectionPath: ['Guide'] }]);
  const { offset, text } = result.matches[0];
  expect(extraction.textContent.slice(offset, offset + text.length)).toBe(text);
  expect((await find('needle')).matches).toMatchObject([
    { sectionPath: ['Guide'] },
    { sectionPath: ['Guide', 'Later'] },
  ]);
  expect(fetchUrl).toHaveBeenCalledTimes(1);
});

test('uses the section at the match start immediately before, on and after a heading', async () => {
  const html = `<main><h1>Guide</h1><h2></h2>
    <p>hit</p><h2>Hit list</h2><p>hit</p>
    <h2>Details</h2><p>hit</p></main>`;
  jest.mocked(extractWithReadability).mockResolvedValue(await extractWithCheerio(html, { url }));
  expect((await find('hit')).matches).toMatchObject([
    { sectionPath: ['Guide'] },
    { sectionPath: ['Guide', 'Hit list'] },
    { sectionPath: ['Guide', 'Hit list'] },
    { sectionPath: ['Guide', 'Details'] },
  ]);
});

test('a blockquote heading leaves matches in the current section until the next real heading', async () => {
  const html = `<main><h1>Guide</h1><h2>First</h2>
    <blockquote><h2>Quoted</h2><p>hit</p></blockquote>
    <p>hit</p><h2>Next</h2><p>hit</p></main>`;
  const extraction = await extractWithCheerio(html, { url });
  jest.mocked(extractWithReadability).mockResolvedValue(extraction);
  expect((await find('hit')).matches).toMatchObject([
    { sectionPath: ['Guide', 'First'] },
    { sectionPath: ['Guide', 'First'] },
    { sectionPath: ['Guide', 'Next'] },
  ]);
  expect(extraction.textHeadings).toEqual([
    { level: 1, text: 'Guide', position: 0 },
    { level: 2, text: 'First', position: 6 },
    { level: 2, text: 'Next', position: extraction.textContent.indexOf('Next') },
  ]);
  expect(extraction.markdownContent).toContain('> ## Quoted');
});

test('a heading rendered as plain text in pre does not claim a later heading with the same title', async () => {
  const html = `<main><pre><h2>Results</h2></pre> <p>hit</p> <h2>Results</h2> <p>hit</p></main>`;
  const extraction = await extractWithCheerio(html, { url });
  jest.mocked(extractWithReadability).mockResolvedValue(extraction);
  expect(extraction.textHeadings).toEqual([
    { level: 2, text: 'Results', position: 'Results hit '.length },
  ]);
  expect((await find('hit')).matches).toMatchObject([
    { sectionPath: [] },
    { sectionPath: ['Results'] },
  ]);
});

test('a second h2 closes the first and its children even without an h1', async () => {
  const html = `<main><h2>First</h2><h3>Child</h3><p>hit</p>
    <h2>Second</h2><p>hit</p></main>`;
  jest.mocked(extractWithReadability).mockResolvedValue(await extractWithCheerio(html, { url }));
  expect((await find('hit')).matches).toMatchObject([
    { sectionPath: ['First', 'Child'] },
    { sectionPath: ['Second'] },
  ]);
});

test('heading-like code does not change the path of a later real section', async () => {
  const html = `<main><h1>Manual</h1>
    <pre><code>## Example comment
    echo "sample"</code></pre>
    <h2>Results</h2>
    <p>Inspect the output printed by the command above to confirm that the sample succeeds.</p>
    </main>`;
  jest.mocked(extractWithReadability).mockResolvedValue(await extract(html, url));
  expect((await find('Inspect')).matches).toMatchObject([{ sectionPath: ['Manual', 'Results'] }]);
});

test('two fenced code blocks leave the real heading between them in the find path', async () => {
  const html = `<main><h1>Manual</h1>
    <pre><code>## First example
print("\`\`\`")</code></pre>
    <p>needle before</p>
    <h2>Results</h2><p>needle inside</p>
    <pre><code>## Second example</code></pre>
    <p>needle after</p></main>`;
  const extraction = await extractWithCheerio(html, { url });
  jest.mocked(extractWithReadability).mockResolvedValue(extraction);
  expect((await find('needle')).matches).toMatchObject([
    { sectionPath: ['Manual'] },
    { sectionPath: ['Manual', 'Results'] },
    { sectionPath: ['Manual', 'Results'] },
  ]);
  expect(extraction.textHeadings).toEqual([
    { level: 1, text: 'Manual', position: 0 },
    { level: 2, text: 'Results', position: extraction.textContent.indexOf('Results') },
  ]);
});
