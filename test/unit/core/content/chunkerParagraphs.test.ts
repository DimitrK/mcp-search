import { semanticChunker } from '../../../../src/core/content/chunker';
import type { ExtractionResult } from '../../../../src/core/content/types/extraction';

function extractionResult(markdownContent: string): ExtractionResult {
  return {
    markdownContent,
    textContent: markdownContent,
    sectionPaths: [],
    extractionMethod: 'cheerio',
    semanticInfo: {
      headings: [],
      codeBlocks: [],
      lists: [],
      wordCount: markdownContent.split(/\s+/).length,
      characterCount: markdownContent.length,
    },
  };
}

function expectFragments(markdown: string, budget: number, texts: string[], offset = 0): void {
  const blocks = semanticChunker['parseIntoBlocks'](extractionResult(markdown), budget);
  expect(blocks).toHaveLength(texts.length);
  for (const [index, text] of texts.entries()) {
    expect(blocks[index]).toMatchObject({ text, position: offset, canSplit: false });
    expect(markdown.slice(offset, offset + text.length)).toBe(text);
    offset += text.length;
  }
  expect(offset).toBe(markdown.length);
}

describe('SemanticChunker paragraph joining', () => {
  it('moves a sentence separator to the fragment with room for it', () => {
    const markdown = 'Yes. They slept well.';
    const chunks = semanticChunker.chunk(extractionResult(markdown), {
      maxTokens: 4,
      overlapPercentage: 0,
    });

    expect(chunks.map(chunk => chunk.text)).toEqual(['Yes. ', 'They slept well.']);
    expect(chunks.map(chunk => chunk.tokens)).toEqual([2, 4]);
    expect(chunks.map(chunk => chunk.text).join('')).toBe(markdown);
    expectFragments(markdown, 4, ['Yes. ', 'They slept well.']);
  });

  it('falls back to source line breaks when lowercase sentence starts prevent splitting', () => {
    const line = 'iOS clients can retrieve the current setting from this endpoint.';
    const lines = Array<string>(40).fill(line);
    const markdown = lines.join('\n');
    const chunks = semanticChunker.chunk(extractionResult(markdown), { maxTokens: 512 });
    const texts = [lines.slice(0, 26).join('\n'), `\n${lines.slice(26).join('\n')}`];

    expect(chunks.map(chunk => chunk.text)).toEqual(texts);
    expect(chunks.map(chunk => chunk.tokens)).toEqual([423, 228]);
    expect(chunks.map(chunk => chunk.text).join('')).toBe(markdown);
    expectFragments(markdown, 512 - Math.ceil(512 * 0.15), texts);
  });

  it('caps default overlap after accounting for the heading and separator', () => {
    const heading = '# Review\n\n';
    const sentence =
      'The review team checked every entry before publishing the latest internal report.';
    const lines = Array<string>(42).fill(sentence);
    const markdown = heading + lines.join('\n');
    const chunks = semanticChunker.chunk(extractionResult(markdown), { maxTokens: 512 });
    const overlap = [
      'checked every entry before publishing the latest internal report.',
      ...lines.slice(0, 3),
    ].join(' ');
    const first = lines.slice(0, 21).join('\n');
    const second = `\n${lines.slice(21).join('\n')}`;

    expect(chunks.map(chunk => chunk.text)).toEqual([
      heading + first,
      `${overlap}\n\n${heading}${second}`,
    ]);
    expect(chunks.map(chunk => chunk.tokens)).toEqual([433, 512]);
    expect(chunks.map(chunk => chunk.overlapTokens)).toEqual([0, 78]);
    expect(chunks[0].text + chunks[1].text.slice(overlap.length + 2 + heading.length)).toBe(
      markdown
    );
    expectFragments(markdown, 512 - Math.ceil(512 * 0.15), [first, second], heading.length);
  });

  it('recognizes a CRLF heading and preserves the wrapped paragraph and blank line', () => {
    const heading = '# Heading\r\n\r\n';
    const first = 'Start with the draft\r\nand check the details.';
    const second = 'Send the final copy.';
    const markdown = `${heading}${first}\r\n\r\n${second}`;
    const chunks = semanticChunker.chunk(extractionResult(markdown), {
      maxTokens: 100,
      overlapPercentage: 0,
    });

    expect(chunks.map(({ text, tokens, sectionPath }) => ({ text, tokens, sectionPath }))).toEqual([
      { text: markdown, tokens: Math.ceil(markdown.length / 4), sectionPath: ['Heading'] },
    ]);
    expect(semanticChunker['parseIntoBlocks'](extractionResult(markdown))).toMatchObject([
      { position: heading.length, text: first, sectionPath: ['Heading'] },
      { position: heading.length + first.length + 4, text: second, sectionPath: ['Heading'] },
    ]);
  });

  it('retains a separator when neither full sentence has room for it', () => {
    const sentence = 'They slept well.';
    const markdown = `${sentence}\r\n${sentence}`;
    const chunks = semanticChunker.chunk(extractionResult(markdown), {
      maxTokens: 4,
      overlapPercentage: 0,
    });

    expect(chunks.map(chunk => chunk.text)).toEqual([sentence, '\r\n', sentence]);
    expect(chunks.map(chunk => chunk.tokens)).toEqual([4, 1, 4]);
    expect(chunks.map(chunk => chunk.text).join('')).toBe(markdown);
    expectFragments(markdown, 4, [sentence, '\r\n', sentence]);
  });

  it('splits a 2,000-word wrapped paragraph exactly at source offsets', () => {
    const sentences = Array.from({ length: 200 }, (_, index) => {
      const gap = ['  ', '\t', '\n'][index % 3];
      return `The field team and Dr. Rivera recorded sample ${index + 1} today!${gap}`;
    }).join('');
    const markdown = `  ${sentences.trimEnd()}\t`;
    const chunks = semanticChunker.chunk(extractionResult(markdown), {
      maxTokens: 128,
      overlapPercentage: 0,
    });

    expect(markdown.trim().split(/\s+/)).toHaveLength(2_000);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every(chunk => chunk.tokens <= 128 && chunk.text.trimEnd().endsWith('!'))).toBe(
      true
    );
    expect(chunks.map(chunk => chunk.text).join('')).toBe(markdown);
    expectFragments(
      markdown,
      128,
      chunks.map(chunk => chunk.text)
    );
  });

  it('keeps an oversized sentence that wraps mid-sentence intact', () => {
    const sentence =
      'The team checked every entry in the archive\nbefore publishing the weekly report for everyone.';
    const markdown = `Start here.\n${sentence}\nBack on track.`;
    const chunks = semanticChunker.chunk(extractionResult(markdown), {
      maxTokens: 12,
      overlapPercentage: 0,
    });

    expect(chunks.map(chunk => chunk.text)).toEqual([
      'Start here.',
      `\n${sentence}`,
      '\nBack on track.',
    ]);
    expect(chunks.map(chunk => chunk.text).join('')).toBe(markdown);
  });

  it('tracks prose offsets past blank lines consumed by lists and blockquotes', () => {
    const list = '- A terminal\n\n- A text editor';
    const first = 'Run this command\nfrom the project root.';
    const quote = '> Keep the log\n\n> for your records.';
    const second = 'Save your changes\nbefore you leave.';
    const markdown = [list, first, quote, second].join('\n');

    expect(semanticChunker['parseIntoBlocks'](extractionResult(markdown))).toMatchObject([
      { type: 'list', position: 0 },
      { type: 'paragraph', text: first, position: markdown.indexOf(first) },
      { type: 'blockquote', position: markdown.indexOf(quote) },
      { type: 'paragraph', text: second, position: markdown.indexOf(second) },
    ]);
  });

  it('keeps the existing rendering for unwrapped prose with sufficient budget', () => {
    const markdown = '# Guide\n\n  Read it.\n\nSend it.   ';
    const chunks = semanticChunker.chunk(extractionResult(markdown), { maxTokens: 100 });

    expect(chunks.map(chunk => chunk.text)).toEqual(['# Guide\n\nRead it.\n\nSend it.']);
    expect(
      semanticChunker
        .chunk(extractionResult('   Read it.   '), { maxTokens: 2, overlapPercentage: 0 })
        .map(chunk => chunk.text)
    ).toEqual(['Read it.']);
  });

  it('counts headings and blank lines when packing unwrapped paragraphs', () => {
    const markdown = '# Run\n\nRead it.\n\nSend it.';
    const chunks = semanticChunker.chunk(extractionResult(markdown), {
      maxTokens: 6,
      overlapPercentage: 0,
    });

    expect(chunks.map(chunk => chunk.text)).toEqual(['# Run\n\nRead it.', '# Run\n\nSend it.']);
    expect(chunks.map(chunk => chunk.tokens)).toEqual([4, 4]);
  });
});
