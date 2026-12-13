import { EmbeddingError } from '../../mcp/errors';

// The index stores FLOAT components. Reject overflow and vectors that become
// zero after conversion as well as invalid JSON or provider values.
export function validateVector(vector: unknown, dimension?: number): asserts vector is number[] {
  if (
    !Array.isArray(vector) ||
    !vector.every(n => Number.isFinite(n) && Number.isFinite(Math.fround(n))) ||
    !vector.some(n => Math.fround(n) !== 0)
  )
    throw new EmbeddingError('Invalid embedding format: expected finite non-zero vector', 'http');
  if (dimension !== undefined && vector.length !== dimension)
    throw new EmbeddingError(
      `Embedding dimension mismatch: expected ${dimension}, got ${vector.length}`,
      'http'
    );
}
