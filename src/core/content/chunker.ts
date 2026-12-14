import type { Provenance } from '../security/provenance';
import { checkDeadline, requireLimit } from '../security/budget';
import type { ExtractionResult } from './types/extraction';
import { stableChunkId } from '../../utils/contentHash';

export interface ContentChunk {
  provenance?: Provenance;
  id: string;
  text: string;
  tokens: number;
  sectionPath: string[];
  overlapTokens: number;
}

export interface ChunkingOptions {
  maxChunks?: number;
  maxTokens?: number;
  overlapPercentage?: number;
}

interface ContentBlock {
  text: string;
  sectionPath: string[];
  type: 'heading' | 'paragraph' | 'code' | 'list' | 'table' | 'blockquote' | 'other';
  position: number;
  canSplit: boolean; // Whether this block can be split across chunks
  renderedMaxTokens: number;
  preserveWhitespace?: boolean;
  paragraph?: {
    separator?: string;
    headingLineEnding: string;
  };
}

class SemanticChunker {
  private readonly DEFAULT_MAX_TOKENS = 512;
  private readonly DEFAULT_OVERLAP_PERCENTAGE = 15;
  private readonly CHARS_PER_TOKEN = 4;

  private readonly CHARS_PER_TOKEN_RATIO: Record<string, number> = {
    code: 2.5, // Code is token-dense (symbols, short identifiers)
    table: 3.0, // Tables have structure characters and delimiters
    list: 3.5, // Lists have bullets/numbers and formatting
    paragraph: 4.0, // Standard prose (default)
    blockquote: 4.0, // Quotes are prose-like
    heading: 4.5, // Headings tend to be concise phrases
    other: 4.0, // Default fallback
  };

  /**
   * Chunk extraction result into semantic blocks
   */
  chunk(
    extractionResult: ExtractionResult,
    options: ChunkingOptions = {},
    url = 'unknown'
  ): ContentChunk[] {
    const maxTokens = options.maxTokens ?? this.getMaxTokensFromEnv();
    const overlapPercentage = options.overlapPercentage ?? this.DEFAULT_OVERLAP_PERCENTAGE;

    // Handle empty content
    if (!extractionResult.markdownContent?.trim()) {
      return [];
    }

    // Adjust max tokens for chunking to account for overlap that will be added
    const expectedOverlapTokens = Math.ceil(maxTokens * (overlapPercentage / 100));
    const chunkingMaxTokens = Math.max(
      maxTokens - expectedOverlapTokens,
      Math.ceil(maxTokens * 0.7)
    );

    const blocks = this.parseIntoBlocks(extractionResult, chunkingMaxTokens, maxTokens);

    // Group blocks into chunks respecting token limits and semantic boundaries
    const rawChunks = this.groupBlocksIntoChunks(blocks, chunkingMaxTokens, options.maxChunks);

    // Add overlap between consecutive chunks
    const chunksWithOverlap = this.addOverlapBetweenChunks(rawChunks, overlapPercentage);

    // Generate stable IDs and final chunk objects
    return chunksWithOverlap.map((chunk, index) => {
      const { text, overlapTokens } = this.limitOverlap(chunk, rawChunks[index].text, maxTokens);
      const { sectionPath } = chunk;

      return {
        ...(extractionResult.provenance && { provenance: extractionResult.provenance }),
        id: this.generateChunkId(url, sectionPath, text),
        text,
        tokens: this.estimateTokens(text),
        sectionPath,
        overlapTokens,
      };
    });
  }

  /**
   * Parse markdown and semantic info into structured content blocks
   */
  private parseIntoBlocks(
    extractionResult: ExtractionResult,
    chunkingMaxTokens = this.DEFAULT_MAX_TOKENS,
    maxTokens = chunkingMaxTokens
  ): ContentBlock[] {
    const { markdownContent, semanticInfo } = extractionResult;

    if (!semanticInfo) {
      // Fallback: treat entire content as single block
      return [
        {
          text: markdownContent,
          sectionPath: [],
          type: 'other',
          position: 0,
          canSplit: true,
          renderedMaxTokens: maxTokens,
        },
      ];
    }

    const blocks: Omit<ContentBlock, 'renderedMaxTokens'>[] = [];
    const lines = markdownContent.split('\n');
    let currentPosition = 0;
    let currentSectionPath: string[] = [];
    let headingLineEnding = '\n';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const crlf = i < lines.length - 1 && line.endsWith('\r');
      const lineText = crlf ? line.slice(0, -1) : line;
      const linePosition = currentPosition;
      currentPosition += line.length + 1; // +1 for newline

      // Skip empty lines
      if (!line.trim()) {
        continue;
      }

      // Check if this line starts a heading
      const headingMatch = lineText.match(/^(#{1,6})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const text = headingMatch[2].trim();

        // Update section path based on heading hierarchy
        currentSectionPath = this.updateSectionPath(currentSectionPath, level, text);
        headingLineEnding = crlf ? '\r\n' : '\n';

        // Don't add heading as separate block - it's part of section context
        continue;
      }

      // Check for code blocks
      const codeBlockStart = line.trimEnd().match(/^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/);
      const fence = codeBlockStart?.[1] ?? codeBlockStart?.[2];
      if (fence) {
        const codeBlockEnd = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`);
        const codeLines = [line];

        for (i++; i < lines.length; i++) {
          codeLines.push(lines[i]);
          currentPosition += lines[i].length + 1;
          if (codeBlockEnd.test(lines[i])) break;
        }

        // Let an unterminated fence split across chunks.
        const closed = i < lines.length;
        blocks.push({
          text: codeLines.join('\n'),
          sectionPath: [...currentSectionPath],
          type: closed ? 'code' : 'paragraph',
          position: linePosition,
          canSplit: !closed,
        });
        continue;
      }

      // Check for list items
      if (line.match(/^[-*]\s+/) || line.match(/^\d+\.\s+/)) {
        const listLines = [line];
        let j = i + 1;

        // Collect consecutive list items
        while (j < lines.length) {
          const nextLine = lines[j];
          if (nextLine.match(/^[-*]\s+/) || nextLine.match(/^\d+\.\s+/)) {
            listLines.push(nextLine);
            currentPosition += nextLine.length + 1;
            j++;
          } else if (!nextLine.trim()) {
            currentPosition += nextLine.length + 1;
            j++; // Skip empty line within list
          } else {
            break;
          }
        }

        i = j - 1; // Update outer loop position

        blocks.push({
          text: listLines.join('\n'),
          sectionPath: [...currentSectionPath],
          type: 'list',
          position: linePosition,
          canSplit: false, // Keep lists intact when possible
        });
        continue;
      }

      // Check for tables
      const singleColumnTable =
        this.isSingleColumnRow(line) && /^\|\s*:?-+:?\s*\|$/.test(lines[i + 1]?.trim() ?? '');
      if (this.isTableRow(line) || singleColumnTable) {
        const tableLines = [line];
        let j = i + 1;

        // Collect consecutive table rows
        while (
          j < lines.length &&
          (this.isTableRow(lines[j]) || (singleColumnTable && this.isSingleColumnRow(lines[j])))
        ) {
          tableLines.push(lines[j]);
          currentPosition += lines[j].length + 1;
          j++;
        }

        i = j - 1; // Update outer loop position

        blocks.push({
          text: tableLines.join('\n'),
          sectionPath: [...currentSectionPath],
          type: 'table',
          position: linePosition,
          canSplit: false, // Keep tables intact
        });
        continue;
      }

      // Check for blockquotes
      if (line.trim().startsWith('>')) {
        const blockquoteLines = [line];
        let j = i + 1;

        // Collect consecutive blockquote lines
        while (j < lines.length) {
          const nextLine = lines[j];
          if (nextLine.trim().startsWith('>')) {
            blockquoteLines.push(nextLine);
            currentPosition += nextLine.length + 1;
            j++;
          } else if (!nextLine.trim()) {
            currentPosition += nextLine.length + 1;
            j++; // Skip empty line within blockquote
          } else {
            break;
          }
        }

        i = j - 1; // Update outer loop position

        blocks.push({
          text: blockquoteLines.join('\n'),
          sectionPath: [...currentSectionPath],
          type: 'blockquote',
          position: linePosition,
          canSplit: false, // Keep blockquotes intact for context
        });
        continue;
      }

      const previous = blocks.at(-1);
      const gap = previous?.paragraph
        ? markdownContent.slice(previous.position + previous.text.length, linePosition)
        : '';
      if (previous?.paragraph && (gap === '\n' || gap === '\r\n')) {
        previous.text += gap + lineText;
        previous.preserveWhitespace = true;
        continue;
      }

      blocks.push({
        text: lineText,
        sectionPath: [...currentSectionPath],
        type: 'paragraph',
        position: linePosition,
        canSplit: true,
        paragraph: {
          separator: gap.includes('\r\n') && !gap.trim() ? gap : undefined,
          headingLineEnding,
        },
      });
    }

    return blocks.flatMap(parsedBlock => {
      const block = { ...parsedBlock, renderedMaxTokens: maxTokens };
      if (!block.paragraph) return [block];

      const prefixLength = this.sectionPrefix(block).length;
      const maxChars = Math.min(
        Math.floor(chunkingMaxTokens) * this.CHARS_PER_TOKEN -
          (block.preserveWhitespace ? prefixLength : 0),
        Math.floor(maxTokens) * this.CHARS_PER_TOKEN - prefixLength
      );
      const text = block.preserveWhitespace ? block.text : block.text.trim();
      return text.length > maxChars ? this.splitParagraph(block, maxChars) : [block];
    });
  }

  private isTableRow(line: string): boolean {
    // Require outer pipes and at least one unescaped cell separator inside.
    return /^\|(?:\\.|[^\\|])*\|(?:\\.|[^\\])*\|$/.test(line.trim());
  }

  private isSingleColumnRow(line: string): boolean {
    return /^\|(?:\\.|[^\\|])*\|$/.test(line.trim());
  }

  /**
   * Update section path based on heading hierarchy
   */
  private updateSectionPath(currentPath: string[], level: number, headingText: string): string[] {
    // Trim path to match heading level (h1 = level 1, h2 = level 2, etc.)
    const newPath = currentPath.slice(0, level - 1);
    newPath.push(headingText);
    return newPath;
  }

  /**
   * Group content blocks into chunks respecting token limits and semantic boundaries
   */
  private groupBlocksIntoChunks(
    blocks: ContentBlock[],
    maxTokens: number,
    maxChunks = Infinity
  ): Array<{
    text: string;
    sectionPath: string[];
    overlapTokens: number;
  }> {
    const chunks: Array<{ text: string; sectionPath: string[]; overlapTokens: number }> = [];
    let currentChunk: { blocks: ContentBlock[]; tokens: number; startingSectionPath: string[] } = {
      blocks: [],
      tokens: 0,
      startingSectionPath: [],
    };

    for (const block of blocks) {
      const blockTokens = this.estimateTokens(block.text, block.type);

      // Check if we should start a new chunk due to:
      // 1. Token limit exceeded
      // 2. Heading level change (semantic boundary)
      const shouldStartNewChunk = this.shouldStartNewChunk(
        currentChunk,
        block,
        blockTokens,
        maxTokens
      );

      if (shouldStartNewChunk && currentChunk.blocks.length > 0) {
        // Finalize current chunk
        checkDeadline();
        requireLimit(chunks.length < maxChunks);
        chunks.push(this.finalizeChunk(currentChunk));
        currentChunk = { blocks: [], tokens: 0, startingSectionPath: [...block.sectionPath] };
      } else if (currentChunk.blocks.length === 0) {
        // First block in chunk - set starting section path
        currentChunk.startingSectionPath = [...block.sectionPath];
      }

      // If single block exceeds maxTokens and can be split, split it
      if (blockTokens > maxTokens && block.canSplit) {
        const splitBlocks = this.splitLargeBlock(block, maxTokens);

        for (const splitBlock of splitBlocks) {
          const splitTokens = this.estimateTokens(splitBlock.text, splitBlock.type);

          // Each split piece starts a new chunk to preserve the sentence boundary.
          if (currentChunk.blocks.length > 0) {
            checkDeadline();
            requireLimit(chunks.length < maxChunks);
            chunks.push(this.finalizeChunk(currentChunk));
            currentChunk = {
              blocks: [],
              tokens: 0,
              startingSectionPath: [...splitBlock.sectionPath],
            };
          }

          currentChunk.blocks.push(splitBlock);
          currentChunk.tokens += splitTokens;
        }
      } else {
        // Add block as-is (even if it exceeds maxTokens for unsplittable blocks)
        currentChunk.blocks.push(block);
        currentChunk.tokens += blockTokens;
      }
    }

    // Don't forget the final chunk
    if (currentChunk.blocks.length > 0) {
      checkDeadline();
      requireLimit(chunks.length < maxChunks);
      chunks.push(this.finalizeChunk(currentChunk));
    }

    return chunks;
  }

  /**
   * Determine if we should start a new chunk
   */
  private shouldStartNewChunk(
    currentChunk: { blocks: ContentBlock[]; tokens: number; startingSectionPath: string[] },
    block: ContentBlock,
    blockTokens: number,
    maxTokens: number
  ): boolean {
    // No current chunk - don't start new
    if (currentChunk.blocks.length === 0) {
      return false;
    }

    // Keep the boundaries produced by the paragraph splitter.
    if (block.paragraph && !block.canSplit) {
      return true;
    }

    // Token limit would be exceeded
    if (currentChunk.tokens + blockTokens > maxTokens) {
      return true;
    }

    const usesSourceWhitespace =
      block.preserveWhitespace ||
      block.paragraph?.separator ||
      currentChunk.blocks.some(b => b.preserveWhitespace || b.paragraph?.separator);
    const first = currentChunk.blocks[0];
    const formattingTokens = Math.ceil(
      (this.sectionPrefix(first).length + 2 * currentChunk.blocks.length) / this.CHARS_PER_TOKEN
    );
    // Keep legacy packing for ordinary blocks whose rendered text fits the full budget.
    if (
      (usesSourceWhitespace ||
        currentChunk.tokens + blockTokens + formattingTokens > block.renderedMaxTokens) &&
      this.estimateTokens(this.renderChunk([...currentChunk.blocks, block])) >
        block.renderedMaxTokens
    ) {
      return true;
    }

    // renderChunk uses the first block's heading and path for the entire chunk.
    return !this.pathsMatch(currentChunk.startingSectionPath, block.sectionPath);
  }

  /**
   * Check if two section paths represent the same section
   */
  private pathsMatch(path1: string[], path2: string[]): boolean {
    // Paths match only if they are exactly the same length and content
    if (path1.length !== path2.length) {
      return false;
    }

    for (let i = 0; i < path1.length; i++) {
      if (path1[i] !== path2[i]) {
        return false;
      }
    }
    return true;
  }

  /**
   * Convert chunk data to final text form
   */
  private finalizeChunk(chunkData: {
    blocks: ContentBlock[];
    tokens: number;
    startingSectionPath: string[];
  }): {
    text: string;
    sectionPath: string[];
    overlapTokens: number;
  } {
    return {
      text: this.renderChunk(chunkData.blocks),
      sectionPath: [...chunkData.startingSectionPath],
      overlapTokens: 0, // Will be set later when adding overlap
    };
  }

  private sectionPrefix(block: ContentBlock): string {
    if (block.sectionPath.length === 0) return '';

    const lineEnding = block.paragraph?.headingLineEnding ?? '\n';
    return `# ${block.sectionPath.join(' > ')}${lineEnding}${lineEnding}`;
  }

  private renderChunk(blocks: ContentBlock[]): string {
    const first = blocks[0];
    const last = blocks[blocks.length - 1];
    let body = blocks
      .map((block, index) => {
        if (index === 0) return block.text;

        const previous = blocks[index - 1];
        if (previous.paragraph && block.paragraph) {
          if (previous.position + previous.text.length === block.position) return block.text;
          if (block.paragraph.separator) return block.paragraph.separator + block.text;
        }
        return `\n\n${block.text}`;
      })
      .join('');

    if (!first.preserveWhitespace) body = body.trimStart();
    if (!last.preserveWhitespace) body = body.trimEnd();
    return this.sectionPrefix(first) + body;
  }

  private splitParagraph(block: ContentBlock, maxChars: number): ContentBlock[] {
    maxChars = Math.max(1, maxChars);
    const hardChars =
      Math.floor(block.renderedMaxTokens) * this.CHARS_PER_TOKEN - this.sectionPrefix(block).length;
    const sentences = this.smartSentenceSplit(block.text);
    // If the sentence splitter sees only one span, the original line breaks are still usable.
    const spans =
      sentences.length > 1 && sentences.join('') === block.text
        ? sentences.flatMap(sentence =>
            sentence.length > maxChars
              ? sentence.split(/(?<=[.!?][^\S\r\n]*)(?=\r\n|(?<!\r)\n)/)
              : [sentence]
          )
        : block.text.split(/(?=\r\n|(?<!\r)\n)/);

    // Outer padding has no neighbour. Only when it alone would form a chunk,
    // split the padded span with content on both sides, preferring a word break.
    for (const index of new Set([spans.length - 1, 0])) {
      const span = spans[index];
      const first = index === 0;
      const last = index === spans.length - 1;
      const from = first ? 0 : span.length - span.trimStart().length;
      const to = last ? span.length : span.trimEnd().length;
      if (to - from <= hardChars || span.trim().length > hardChars) continue;

      const min = Math.max(to - hardChars, span.search(/\S/) + 1);
      const max = Math.min(from + hardChars, span.trimEnd().length - 1);
      if (min > max) continue;
      const word = span.slice(0, max).search(/(?<=\S)\s+\S*$/);
      let cut = word >= min ? word : Math.floor((min + max) / 2);
      if ((span.codePointAt(cut - 1) ?? 0) > 0xffff) {
        if (min === max) continue;
        cut += cut < max ? 1 : -1;
      }
      spans.splice(index, 1, span.slice(0, cut), span.slice(cut));
    }

    const fragments: ContentBlock[] = [];
    let start = 0;
    let end = 0;

    const emit = (boundary: number) => {
      fragments.push({
        ...block,
        text: block.text.slice(start, boundary),
        position: block.position + start,
        canSplit: false,
        preserveWhitespace: true,
      });
      start = boundary;
    };

    for (const span of spans) {
      const spanEnd = end + span.length;
      if (end > start && spanEnd - start > maxChars) {
        // A line-break split can leave spaces before the newline on the left.
        const leftEnd =
          end - start > hardChars ? start + block.text.slice(start, end).trimEnd().length : end;
        const contentStart = spanEnd - span.trimStart().length;
        const contentEnd = end + span.trimEnd().length;
        if ((span.length > maxChars || leftEnd < end) && contentEnd - contentStart <= hardChars) {
          // Spend overlap headroom on the separator before giving up any source text.
          emit(Math.max(leftEnd, Math.min(contentStart, start + hardChars)));
          // At two tokens, "Help me. Run now!" fills both eight-character bodies.
          // Skip only the separator characters that still fit on neither side of the boundary.
          const requiredEnd = spanEnd === block.text.length ? spanEnd : contentEnd;
          start = Math.max(start, Math.min(contentStart, requiredEnd - hardChars));
        } else {
          emit(end);
        }
      }
      end = spanEnd;
    }
    if (end > start) emit(end);
    return fragments;
  }

  private limitOverlap(
    chunk: { text: string; overlapTokens: number },
    body: string,
    maxTokens: number
  ): { text: string; overlapTokens: number } {
    if (chunk.overlapTokens === 0 || this.estimateTokens(chunk.text) <= maxTokens) {
      return chunk;
    }

    const separator = '\n\n';
    const capacity = Math.floor(maxTokens) * this.CHARS_PER_TOKEN - body.length - separator.length;
    if (capacity <= 0) return { text: body, overlapTokens: 0 };

    const overlap = chunk.text.slice(0, chunk.text.length - body.length - separator.length);
    const start = overlap.length - capacity;
    let suffix = overlap.slice(start);
    if (/\S/.test(overlap[start - 1])) suffix = suffix.replace(/^\S+/, '');
    suffix = suffix.trimStart();
    return suffix
      ? { text: suffix + separator + body, overlapTokens: this.estimateTokens(suffix) }
      : { text: body, overlapTokens: 0 };
  }

  /**
   * Split a large block that exceeds token limits
   */
  private splitLargeBlock(block: ContentBlock, maxTokens: number): ContentBlock[] {
    const sentences = this.smartSentenceSplit(block.text);
    const splitBlocks: ContentBlock[] = [];
    let currentText = '';

    for (const sentence of sentences) {
      const nextText = (currentText + sentence).trim();
      const nextTokens = this.estimateTokens(nextText, block.type);

      if (nextTokens > maxTokens && currentText) {
        // Finalize current split
        splitBlocks.push({
          ...block,
          text: currentText,
        });
        currentText = sentence.trim();
      } else {
        currentText = nextText;
      }
    }

    // Add final split
    if (currentText) {
      splitBlocks.push({
        ...block,
        text: currentText,
      });
    }

    return splitBlocks.length > 0 ? splitBlocks : [block];
  }

  /**
   * Add overlap between consecutive chunks
   */
  private addOverlapBetweenChunks(
    chunks: Array<{ text: string; sectionPath: string[]; overlapTokens: number }>,
    overlapPercentage: number
  ): Array<{ text: string; sectionPath: string[]; overlapTokens: number }> {
    if (chunks.length <= 1 || overlapPercentage === 0) {
      return chunks;
    }

    const result = [chunks[0]]; // First chunk has no overlap

    for (let i = 1; i < chunks.length; i++) {
      const currentChunk = chunks[i];
      const previousChunk = chunks[i - 1];

      // Only add overlap if sections are related (same top-level or parent-child)
      if (!this.sectionsRelated(previousChunk.sectionPath, currentChunk.sectionPath)) {
        // Different sections - no overlap
        result.push(currentChunk);
        continue;
      }

      const currentTokens = this.estimateTokens(currentChunk.text);
      const overlapTokensTarget = Math.ceil(currentTokens * (overlapPercentage / 100));

      // Extract overlap content from end of previous chunk
      const overlapText = this.extractOverlapText(previousChunk.text, overlapTokensTarget);
      const actualOverlapTokens = this.estimateTokens(overlapText);

      // Prepend overlap to current chunk
      const textWithOverlap = overlapText
        ? `${overlapText}\n\n${currentChunk.text}`
        : currentChunk.text;

      result.push({
        ...currentChunk,
        text: textWithOverlap,
        overlapTokens: actualOverlapTokens,
      });
    }

    return result;
  }

  /**
   * Check if two section paths are related (same top-level section)
   */
  private sectionsRelated(path1: string[], path2: string[]): boolean {
    // Both must have at least one section level
    if (path1.length === 0 || path2.length === 0) {
      return false;
    }

    // Same top-level section means related
    return path1[0] === path2[0];
  }

  /**
   * Extract overlap text from the end of a chunk, preferring sentence boundaries
   */
  private extractOverlapText(text: string, targetTokens: number): string {
    if (targetTokens === 0) {
      return '';
    }

    // Try sentence-based overlap first (cleaner boundaries)
    const sentences = this.smartSentenceSplit(text);
    if (sentences.length > 0) {
      const targetChars = targetTokens * this.CHARS_PER_TOKEN;
      let overlapText = '';

      // Work backwards from the end, adding complete sentences
      for (let i = sentences.length - 1; i >= 0; i--) {
        const sentence = sentences[i].trim();
        const candidate = overlapText ? `${sentence} ${overlapText}` : sentence;

        // If adding this sentence would exceed target significantly, try word-level
        if (candidate.length > targetChars * 1.3) {
          break;
        }

        overlapText = candidate;

        const currentTokens = this.estimateTokens(overlapText);
        if (currentTokens >= targetTokens) {
          return overlapText;
        }
      }

      // If sentence-based overlap is reasonable, return it
      if (overlapText) {
        return overlapText;
      }
    }

    // Fallback to word-based overlap for edge cases
    const words = text.split(/\s+/).filter(word => word.trim());
    if (words.length === 0) {
      return '';
    }

    const targetChars = targetTokens * this.CHARS_PER_TOKEN;
    let overlapText = '';
    let currentLength = 0;

    // Work backwards from the end to build overlap, trying to match target tokens exactly
    for (let i = words.length - 1; i >= 0; i--) {
      const word = words[i];
      const wordWithSpace = word + (overlapText ? ' ' : '');
      const newLength = currentLength + wordWithSpace.length;

      // If adding this word would exceed target significantly, stop here
      if (newLength > targetChars * 1.2) {
        break;
      }

      overlapText = word + (overlapText ? ' ' + overlapText : '');
      currentLength = newLength;

      // If we're close to the target, consider stopping
      const currentTokens = Math.ceil(currentLength / this.CHARS_PER_TOKEN);
      if (currentTokens >= targetTokens) {
        break;
      }
    }

    return overlapText.trim();
  }

  /**
   * Generate stable SHA-256 based chunk ID per specification
   */
  private generateChunkId(url: string, sectionPath: string[], text: string): string {
    return stableChunkId(url, sectionPath, text);
  }

  private estimateTokens(
    text: string,
    blockType?: 'code' | 'table' | 'list' | 'paragraph' | 'blockquote' | 'heading' | 'other'
  ): number {
    const ratio = blockType ? this.CHARS_PER_TOKEN_RATIO[blockType] : this.CHARS_PER_TOKEN;
    return Math.ceil(text.length / ratio);
  }

  /**
   * Smart sentence splitting that avoids common abbreviations
   */
  private smartSentenceSplit(text: string): string[] {
    // Common abbreviations that shouldn't trigger sentence breaks
    const abbreviations =
      /(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|Ph\.D|M\.D|B\.A|M\.A|U\.S|U\.K|etc|vs|i\.e|e\.g|cf|al)\./gi;

    // Replace abbreviations with placeholder to avoid false splits
    const placeholder = '<!ABBREV!>';
    const abbreviationMap: string[] = [];
    const tempText = text.replace(abbreviations, match => {
      abbreviationMap.push(match);
      return placeholder;
    });

    // Split after the terminator, leaving the following whitespace with the next sentence.
    const sentences = tempText.split(/(?<=[.!?])(?=\s+[A-Z])/);

    // Restore abbreviations in one pass so repeated text remains linear.
    let nextAbbreviation = 0;
    return sentences
      .map(sentence =>
        sentence.replaceAll(placeholder, () => abbreviationMap[nextAbbreviation++] ?? placeholder)
      )
      .filter(sentence => sentence.trim().length > 0);
  }

  /**
   * Get max tokens from environment variable or use default
   */
  private getMaxTokensFromEnv(): number {
    const envValue = process.env.EMBEDDING_TOKENS_SIZE;
    if (envValue) {
      const parsed = parseInt(envValue, 10);
      if (!isNaN(parsed) && parsed > 0) {
        return parsed;
      }
    }
    return this.DEFAULT_MAX_TOKENS;
  }
}

// Export singleton instance
export const semanticChunker = new SemanticChunker();
