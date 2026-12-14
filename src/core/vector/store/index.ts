export { initDuckDb } from './connection';
export { runSchema } from './schema';
export { ensureEmbeddingConfig, clearEmbeddingConfig } from './meta';
export {
  upsertDocument,
  getDocument,
  getDocumentProvenance,
  quarantineDocument,
  deleteDocument,
  type DocumentRow,
} from './documents';
export {
  upsertChunks,
  replaceChunksForUrl,
  similaritySearch,
  getAllChunksByUrl,
  deleteChunkById,
  deleteChunksByUrl,
  type ChunkRow,
  type SimilarChunkRow,
} from './chunks';
