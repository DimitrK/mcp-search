import { Budget, currentSignal, scope } from '../security/budget';
import type { ContentChunk } from './chunker';

type Row = { text: string; section_path?: string; embedding: number[] | null };

// A paid chunk can advance once from extraction to embedding to storage.
// Bind the debit to the object and budget, never to a caller-supplied flag.
const paid = new WeakMap<object, { budget: Budget; bytes: number }>();

function charge(budget: Budget, source: object, text: string, path: string, next?: object) {
  const bytes = Buffer.byteLength(text) + Buffer.byteLength(path);
  const prior = paid.get(source);
  paid.delete(source);
  if (prior?.budget !== budget) {
    budget.charge('chunks');
    budget.charge('textBytes', bytes);
  } else if (bytes > prior.bytes) {
    budget.charge('textBytes', bytes - prior.bytes);
  }
  if (next) paid.set(next, { budget, bytes });
}

export function chargePreparedChunks(chunks: ContentChunk[]) {
  const { budget } = scope();
  for (const chunk of chunks)
    charge(budget, chunk, chunk.text, chunk.sectionPath.join(' > '), chunk);
}

export function prepareEmbeddingRows(chunks: ContentChunk[]) {
  const { budget } = scope();
  return chunks.map(chunk => {
    const row = {
      ...(chunk.provenance && { provenance: chunk.provenance }),
      id: chunk.id,
      text: chunk.text,
      tokens: chunk.tokens,
      section_path: chunk.sectionPath.length ? chunk.sectionPath.join(' > ') : undefined,
      embedding: null as number[] | null,
    };
    charge(budget, chunk, row.text, row.section_path ?? '', row);
    return row;
  });
}

// The HTTP provider already reserves its result, including JSON framing.
// Direct row writers and other providers still owe that reservation.
const vectors = new WeakMap<number[], { budget: Budget; bytes: number }>();

function vectorBytes(vector: number[], first: boolean) {
  return Buffer.byteLength(JSON.stringify(vector)) + (first ? 2 : 1);
}

export function chargeEmbeddingBatch(batch: number[][], first: boolean) {
  const { budget } = scope();
  // An unaffordable batch must leave the preceding hit's output bytes intact.
  const sizes = batch.map((vector, i) => vectorBytes(vector, first && i === 0));
  budget.charge(
    'textBytes',
    sizes.reduce((sum, bytes) => sum + bytes, 0)
  );
  batch.forEach((vector, i) => vectors.set(vector, { budget, bytes: sizes[i] }));
}

export function chargeStoredVector(vector: number[], first: boolean, budget = scope().budget) {
  const prior = vectors.get(vector);
  vectors.delete(vector);
  const bytes = vectorBytes(vector, first);
  budget.charge('textBytes', Math.max(0, bytes - (prior?.budget === budget ? prior.bytes : 0)));
}

export function chargeStoredChunks(rows: Row[]) {
  const budget = currentSignal() ? scope().budget : new Budget();
  for (const row of rows) {
    charge(budget, row, row.text, row.section_path ?? '');
    if (row.embedding !== null) chargeStoredVector(row.embedding, row === rows[0], budget);
  }
}
