import { EmbeddingError } from '../../mcp/errors';

export function validateVector(vector: unknown, dimension?: number): asserts vector is number[] {
  if (!Array.isArray(vector) || !vector.every(Number.isFinite) || !vector.some(n => n !== 0))
    throw new EmbeddingError('Invalid embedding format: expected finite non-zero vector', 'http');
  if (dimension !== undefined && vector.length !== dimension)
    throw new EmbeddingError(
      `Embedding dimension mismatch: expected ${dimension}, got ${vector.length}`,
      'http'
    );
}

// Scale before squaring. Even the norm of a finite vector can overflow DOUBLE.
// Round only the unit direction, identically for stored and in-memory operands.
export function unitVector(vector: number[], dimension?: number): number[] {
  validateVector(vector, dimension);
  const scale = vector.reduce((max, n) => Math.max(max, Math.abs(n)), 0);
  const scaled = vector.map(n => n / scale);
  const norm = Math.sqrt(scaled.reduce((sum, n) => sum + n * n, 0));
  return scaled.map(n => Math.fround(n / norm));
}

export function boundedCosine(score: number) {
  if (!Number.isFinite(score)) throw new EmbeddingError('Invalid cosine');
  // A product of rounded square roots can put identical directions one
  // DOUBLE rounding step below 1. Keep the exact threshold of 1 usable.
  return Math.abs(score) >= 1 - Number.EPSILON ? Math.sign(score) : score;
}
