import * as store from '../../src/core/vector/store';
import { closeGlobalPool } from '../../src/core/vector/store/pool';
import { EmbeddingIntegrationService } from '../../src/core/vector/embeddingIntegrationService';

const url = process.argv[2];
const doc = await store.getDocument(url);
const rows = await store.getAllChunksByUrl(url);
const state = await store.getDocumentProvenance(url);
let attempted = 0;
let denial;
if (state?.quarantined) {
  const service = new EmbeddingIntegrationService({
    embed: async () => {
      attempted++;
      return [[1, 0]];
    },
    getModelName: () => 'fixture',
    getDimension: () => 2,
    close: async () => {},
  });
  try {
    await service.storeWithEmbeddings(url, [
      { id: 'fresh', text: 'replacement', sectionPath: [], tokens: 1, overlapTokens: 0 },
    ]);
  } catch (error) {
    if (error instanceof Error) denial = error.message;
  }
}
await closeGlobalPool();
console.log(JSON.stringify({ pid: process.pid, doc, rows, state, attempted, denial }));
