import type { EmbeddingProvider } from './embeddingProvider';

// Providers without incremental delivery return a single batch.
export async function embedBatches(
  provider: EmbeddingProvider,
  texts: string[],
  consume: (batch: number[][], offset: number) => Promise<void>,
  queryCount = 0
): Promise<void> {
  if (provider.batchSize && texts.length > provider.batchSize) {
    const vectors = await provider.embed(texts, queryCount, undefined, consume);
    if (vectors.length) await consume(vectors, 0);
    return;
  }
  const vectors = queryCount
    ? await provider.embed(texts, queryCount)
    : await provider.embed(texts);
  await consume(vectors, 0);
}
