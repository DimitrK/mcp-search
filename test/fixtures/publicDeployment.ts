// Explicit trusted scope for tests exercising authorized indexing and cache reuse.
Object.assign(process.env, {
  DEPLOYMENT_CLASSIFICATION: 'public',
  INPUT_CLASSIFICATION: 'public',
  DOCUMENT_CLASSIFICATION: 'public',
  ALLOW_RETENTION: 'true',
  ALLOW_EMBEDDING_DISCLOSURE: 'true',
  ALLOW_SEARCH_DISCLOSURE: 'true',
});
