import { extractContent } from '../../../../src/core/content/htmlContentExtractor';
import { extractWithReadability } from '../../../../src/core/content/extractors/readabilityExtractor';
import { extractWithCheerio } from '../../../../src/core/content/extractors/cheerioExtractor';
import { extractWithSpa, renderSpa } from '../../../../src/core/content/extractors/spaExtractor';
import { extractWithRaw } from '../../../../src/core/content/extractors/rawExtractor';
import { BrowserFailureError, toToolError } from '../../../../src/core/errors';
import { ExtractionError } from '../../../../src/mcp/errors';

jest.mock('../../../../src/core/content/extractors/readabilityExtractor');
jest.mock('../../../../src/core/content/extractors/cheerioExtractor');
jest.mock('../../../../src/core/content/extractors/spaExtractor');
jest.mock('../../../../src/core/content/extractors/rawExtractor');

const emptyResult = {
  textContent: '', markdownContent: '', sectionPaths: [], extractionMethod: 'raw' as const,
};

describe('extraction failures', () => {
  beforeEach(() => {
    jest.mocked(extractWithReadability).mockResolvedValue(null);
    jest.mocked(extractWithCheerio).mockResolvedValue(emptyResult);
    jest.mocked(extractWithRaw).mockRejectedValue(new ExtractionError('No text'));
  });

  test('9. Empty extractors fail extraction; browser launch failure maps to browser_failed', async () => {
    jest.mocked(extractWithSpa).mockRejectedValueOnce(new ExtractionError('No text'));
    let emptyCause: unknown;
    try { await extractContent('<html></html>', 'https://example.com'); } catch (error) { emptyCause = error; }
    expect(toToolError(emptyCause).code).toBe('extraction_failed');

    jest.mocked(extractWithSpa).mockRejectedValueOnce(new BrowserFailureError());
    let browserCause: unknown;
    try { await extractContent('<html></html>', 'https://example.com'); } catch (error) { browserCause = error; }
    expect(toToolError(browserCause).code).toBe('browser_failed');
  });

  test('isolated extraction retains the render error when raw fallback is empty', async () => {
    const cause = new ExtractionError('Insufficient rendered text');
    jest.mocked(renderSpa).mockRejectedValueOnce(cause);
    const html = '<html>' + ' '.repeat(300) + '</html>';
    await expect(extractContent(html, 'https://example.com')).rejects.toBe(cause);
  });
});
