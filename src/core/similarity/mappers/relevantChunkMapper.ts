import { ConsolidatedChunk } from '../types';
import type { SemanticChunk } from '../retrieval';

export class RelevantChunkMapper {
  static mapChunksToRelevant(chunks: ConsolidatedChunk[]): SemanticChunk[] {
    return chunks.map(chunk => ({
      id: chunk.id,
      sourceChunkIds: chunk.sourceChunkIds,
      text: chunk.text,
      score: chunk.score,
      scoreKind: chunk.scoreKind,
      sourceScores: chunk.sourceScores,
      sectionPath: chunk.section_path ? chunk.section_path.split('|') : undefined,
    }));
  }
}
