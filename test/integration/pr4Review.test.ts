import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { clearEnvironmentCache } from '../../src/config/environment';
import * as http from '../../src/core/content/httpContentFetcher';
import { withCall } from '../../src/core/security/budget';
import { GoogleClient } from '../../src/core/search/googleClient';
import { HttpEmbeddingProvider } from '../../src/core/vector/providers/httpEmbeddingProvider';
import { replaceChunksForUrl } from '../../src/core/vector/store';
import { closeGlobalPool } from '../../src/core/vector/store/pool';
import { handleReadFromPage } from '../../src/handlers/readFromPage';
import { handleWebSearch } from '../../src/handlers/webSearch';
import { createLogger } from '../../src/utils/logger';

const original = process.env;
const logger = createLogger({ write() {} });
const url = 'https://example.test/article0';
const other = 'https://example.test/article1';
const options = {
  document: { etag: 'v1' },
  embeddingConfig: { modelName: 'fixture', dimension: 2 },
};
let data: string;
beforeEach(async () => {
  data = await mkdtemp(join(process.cwd(), '.pr4-'));
  process.env = {
    ...original,
    DATA_DIR: data,
    VECTOR_DB_MODE: 'inline',
    DEPLOYMENT_SCOPE: 'alpha',
    DEPLOYMENT_CLASSIFICATION: 'public',
    INPUT_CLASSIFICATION: 'public',
    DOCUMENT_CLASSIFICATION: 'public',
    ALLOW_RETENTION: 'true',
    ALLOW_EMBEDDING_DISCLOSURE: 'true',
    ALLOW_SEARCH_DISCLOSURE: 'true',
    EMBEDDING_MODEL_NAME: options.embeddingConfig.modelName,
    EMBEDDING_TOKENS_SIZE: '16',
  };
  clearEnvironmentCache();
  jest
    .spyOn(http, 'fetchUrl')
    .mockResolvedValue({ bodyText: '', statusCode: 304, notModified: true });
  jest
    .spyOn(HttpEmbeddingProvider.prototype, 'embed')
    .mockImplementation(async texts => texts.map(() => [1, 0]));
});
afterEach(async () => {
  jest.restoreAllMocks();
  await closeGlobalPool();
  process.env = original;
  clearEnvironmentCache();
  await rm(data, { recursive: true, force: true });
});

test.each(['fresh', '304'])('document order survives partial indexing on %s', async mode => {
  if (mode === 'fresh') {
    process.env.MAX_EMBEDDING_INPUTS = '1';
    clearEnvironmentCache();
    jest.mocked(http.fetchUrl).mockResolvedValue({
      statusCode: 200,
      etag: 'v1',
      bodyText:
        '<article><p>First marigold specimen from the garden.</p><p>Second marigold specimen from the garden.</p><p>Last marigold specimen from the garden.</p></article>',
    });
  } else {
    await replaceChunksForUrl(
      url,
      [
        { id: 'one', text: 'marigold', tokens: 2, embedding: [1, 0] },
        { id: 'two', text: 'saffron', tokens: 2, embedding: null },
      ],
      options
    );
  }
  const response = await handleReadFromPage({ url }, logger);
  const body = JSON.parse(response.content[0].text);
  expect(body).toEqual(response.structuredContent);
  expect(body.error).toBeUndefined();
  expect(body.payload.queries[0].results).toHaveLength(mode === 'fresh' ? 3 : 2);
});

for (const query of [
  ['saffron', 'orchid'],
  ['orchid', 'saffron'],
]) {
  test.each([1000, 2000])(
    'partial retry keeps both owners, ' + query.join(', ') + ', %i tokens',
    async resultTokens => {
      await replaceChunksForUrl(
        url,
        [
          { id: 'b', text: 'x'.repeat(2000), tokens: 500, embedding: [1, 0] },
          { id: 'a', text: 'saffron', tokens: 2, embedding: null },
        ],
        options
      );
      await replaceChunksForUrl(
        other,
        [{ id: 'c', text: 'y'.repeat(400), tokens: 100, embedding: [1, 0] }],
        options
      );
      jest.spyOn(GoogleClient.prototype, 'search').mockResolvedValue({
        queries: ['saffron', 'orchid'].map((term, i) => ({
          query: term,
          result: {
            provider: 'google' as const,
            items: [
              {
                title: 'T',
                snippet: 'S',
                link: i ? other : url,
                formattedUrl: '',
                displayLink: '',
              },
            ],
          },
        })),
      });
      const output = await withCall(
        () => handleWebSearch({ query, minimal: true }, logger),
        undefined,
        { resultTokens }
      );
      const body = JSON.parse(output.content[0].text);
      expect(body).toEqual(output.structuredContent);
      expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(4 * resultTokens);
      const hits = (term: string) =>
        body.payload.queries[query.indexOf(term)].result.items[0]?.inPageMatchingReferences
          ?.relevantChunks;
      expect([hits('saffron')?.[0]?.text, hits('orchid')?.[0]?.text?.length]).toEqual([
        'saffron',
        resultTokens === 1000 ? 292 : 400,
      ]);
    }
  );
}
