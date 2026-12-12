import { semanticChunker } from '../../../../src/core/content/chunker';
import type { ExtractionResult } from '../../../../src/core/content/types/extraction';

const parseBlocks: (
  document: ExtractionResult,
  maxTokens: number
) => ReturnType<(typeof semanticChunker)['parseIntoBlocks']> =
  semanticChunker['parseIntoBlocks'].bind(semanticChunker);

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

function chunkText(markdownContent: string, maxTokens = 100): string[] {
  return semanticChunker
    .chunk(extractionResult(markdownContent), { maxTokens, overlapPercentage: 0 })
    .map(chunk => chunk.text);
}

describe('SemanticChunker table detection', () => {
  const table = ['| Name | Value |', '| --- | --- |', '| Mode | Fast |'].join('\n');

  it('keeps the rows of a pipe-delimited table together beyond the token budget', () => {
    const indentedTable = table.replace('| --- | --- |', '  | --- | --- |');
    const prose = '| Footnote |';

    expect(chunkText(`${indentedTable}\n${prose}`, 12)).toEqual([indentedTable, prose]);
  });

  it('keeps pipe expressions in prose separate from the table in a shared chunk', () => {
    const prose = [
      'Use --flag | tee to save output.',
      'The pattern /yes|no/ accepts either answer.',
    ];

    expect(chunkText([table, ...prose].join('\n'))).toEqual([`${table}\n\n${prose.join('\n')}`]);
  });

  it('keeps adjacent pipe-containing prose in its own blocks above and below a table', () => {
    const before = ['Keep your settings handy.', 'Choose A | B when prompted.'];
    const after = ['Use --flag | tee to save output.', 'The output goes to a log.'];
    const document = extractionResult([...before, table, ...after].join('\n'));

    expect(parseBlocks(document, 100)).toMatchObject([
      { type: 'paragraph', text: before.join('\n') },
      { type: 'table', text: table },
      { type: 'paragraph', text: after.join('\n') },
    ]);
  });

  it('keeps table-shaped lines inside fenced code', () => {
    const code = [
      '  ````text',
      '| Example | Row |',
      '```',
      '| Another | Row |',
      'echo A | tee',
      '  ````',
    ].join('\n');
    const tildeCode = ['~~~text', '| Example | Row |', 'echo B | tee', '~~~'].join('\n');

    expect(chunkText([code, tildeCode, table].join('\n'), 20)).toEqual([
      code.trim(),
      tildeCode,
      table,
    ]);
  });

  it('keeps table-shaped lines inside an unterminated fence through the end of input', () => {
    const prose = 'Example output follows.';
    const fence = ['~~~~text', '| Example | Row |', '~~~', '| Another | Row |'].join('\n');

    expect(chunkText(`${prose}\n${fence}`)).toEqual([`${prose}\n\n${fence}`]);
  });

  it('keeps every row in a ragged table', () => {
    const raggedTable = [
      '| Name | Value | Notes |',
      '| --- | --- | --- |',
      '| Mode | Fast |',
      '| Size | Small | Default | Optional |',
    ].join('\n');
    const prose = '| Source | see notes';

    expect(chunkText(`${raggedTable}\n${prose}`, 32)).toEqual([raggedTable, prose]);
  });

  it('requires an unescaped cell separator inside the outer pipes', () => {
    const prose = String.raw`| Match yes\|no |`;
    const tableWithEscapedPipe = `${table}\n${String.raw`| Pattern | yes\|no |`}`;
    const escapedBoundary = String.raw`| Pattern | yes\|`;

    expect(chunkText([prose, tableWithEscapedPipe, escapedBoundary].join('\n'))).toEqual([
      [prose, tableWithEscapedPipe, escapedBoundary].join('\n\n'),
    ]);
  });
});

describe('SemanticChunker paragraph detection', () => {
  it('keeps wrapped pipe-containing paragraphs and the adjacent table in three chunks', () => {
    const before = 'Choose A | B when prompted.\nKeep that choice for later.';
    const table = '| Name | Value |\n| --- | --- |\n| Mode | Fast |';
    const after = 'Use --flag | tee to save output.\nThe output goes to a log.';

    expect(chunkText([before, table, after].join('\n'), 24)).toEqual([before, table, after]);
  });

  it('joins three consecutive prose lines and breaks at a blank line', () => {
    const first = 'Start with the draft\nand check the details\nbefore sharing it.';
    const second = 'Send the final copy\nafter review.';

    expect(chunkText(first)).toEqual([first]);
    expect(parseBlocks(extractionResult(`${first}\n\n${second}`), 100)).toMatchObject([
      { type: 'paragraph', text: first },
      { type: 'paragraph', text: second },
    ]);
    expect(chunkText(`${first}\n\n${second}`)).toEqual([`${first}\n\n${second}`]);
  });

  it('counts section headings and paragraph separators against the chunk budget', () => {
    expect(chunkText('# Run\n\nRead it.\n\nSend it.', 6)).toEqual([
      '# Run\n\nRead it.',
      '# Run\n\nSend it.',
    ]);
    expect(chunkText('# Run\n\nRead this. Send it.', 6)).toEqual([
      '# Run\n\nRead this.',
      '# Run\n\n Send it.',
    ]);
  });

  it('splits a 2,000-word paragraph within budget without changing its text', () => {
    const maxTokens = 128;
    const sentences = Array.from({ length: 200 }, (_, index) => {
      const gap = ['  ', '\t', '\n'][index % 3];
      return `The field team and Dr. Rivera recorded sample ${index + 1} today!${gap}`;
    }).join('');
    const paragraph = `  ${sentences.trimEnd()}\t`;
    const document = extractionResult(paragraph);
    const blocks = parseBlocks(document, maxTokens);
    const chunks = semanticChunker.chunk(document, {
      maxTokens,
      overlapPercentage: 0,
    });

    expect(paragraph.trim().split(/\s+/)).toHaveLength(2_000);
    expect(blocks.length).toBeGreaterThan(1);
    expect(Math.max(...blocks.map(block => Math.ceil(block.text.length / 4)))).toBeLessThanOrEqual(
      maxTokens
    );
    expect(blocks.map(block => block.text).join('')).toBe(paragraph);
    expect(Math.max(...chunks.map(chunk => chunk.tokens))).toBeLessThanOrEqual(maxTokens);
    expect(chunks.every(chunk => chunk.text.trimEnd().endsWith('!'))).toBe(true);
    expect(chunks.map(chunk => chunk.text).join('')).toBe(paragraph);
  });

  it('splits a wrapped 708-token paragraph at a 512-token budget', () => {
    const paragraph = [
      ...Array<string>(22).fill(
        'The review team checked every entry before publishing the weekly report.'
      ),
      'The review team checked every entry before publishing the weekly report for the archive.',
      ...Array<string>(14).fill(
        'The operations team filed every update in the shared archive for reference.'
      ),
      'The operations team filed every update in the shared archive for records.',
    ].join('\n');
    const maxTokens = 512;
    const document = extractionResult(paragraph);
    const blocks = parseBlocks(document, maxTokens);
    const chunks = semanticChunker.chunk(document, { maxTokens });

    expect(Math.ceil(paragraph.length / 4)).toBe(708);
    expect(blocks).toHaveLength(2);
    expect(Math.max(...blocks.map(block => Math.ceil(block.text.length / 4)))).toBeLessThanOrEqual(
      maxTokens
    );
    expect(blocks.map(block => block.text).join('')).toBe(paragraph);
    expect(chunks).toHaveLength(2);
    expect(Math.max(...chunks.map(chunk => chunk.tokens))).toBeLessThanOrEqual(maxTokens);
    expect(chunks.map(chunk => chunk.text).join('')).toBe(paragraph);
  });

  it('keeps an oversized sentence intact between two shorter sentences', () => {
    const longSentence = [
      'The team checked every entry in the archive',
      'before publishing the weekly report for everyone.',
    ].join('\n');
    const paragraph = `Start here.\n${longSentence}\nBack on track.`;
    const chunks = chunkText(paragraph, 12);

    expect(chunks).toEqual(['Start here.', `\n${longSentence}`, '\nBack on track.']);
    expect(chunks.join('')).toBe(paragraph);
  });

  it('keeps prose separate across a heading, list, fence and blockquote', () => {
    const before = 'Read the instructions\nbefore getting started.';
    const heading = '# Setup';
    const afterHeading = 'Collect the tools\nlisted below.';
    const list = '- A terminal\n- A text editor';
    const afterList = 'Run this command\nfrom the project root.';
    const fence = '```sh\nnpm run build\n```';
    const afterFence = 'Review the output\nand check this note.';
    const quote = '> Keep the log\n> for your records.';
    const afterQuote = 'Save your changes\nbefore you leave.';
    const document = extractionResult(
      [before, heading, afterHeading, list, afterList, fence, afterFence, quote, afterQuote].join(
        '\n'
      )
    );

    expect(parseBlocks(document, 100)).toMatchObject([
      { type: 'paragraph', text: before, sectionPath: [] },
      { type: 'paragraph', text: afterHeading, sectionPath: ['Setup'] },
      { type: 'list', text: list },
      { type: 'paragraph', text: afterList },
      { type: 'code', text: fence },
      { type: 'paragraph', text: afterFence },
      { type: 'blockquote', text: quote },
      { type: 'paragraph', text: afterQuote },
    ]);
  });
});
