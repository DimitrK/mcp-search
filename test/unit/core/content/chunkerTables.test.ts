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

    const blocks = semanticChunker['parseIntoBlocks'](document);
    expect(blocks).toMatchObject([
      { type: 'paragraph', text: before.join('\n'), position: 0 },
      { type: 'table', text: table, position: document.markdownContent.indexOf(table) },
      {
        type: 'paragraph',
        text: after.join('\n'),
        position: document.markdownContent.indexOf(after[0]),
      },
    ]);
    for (const { position, text } of blocks) {
      expect(document.markdownContent.slice(position, position + text.length)).toBe(text);
    }
    expect(chunkText(document.markdownContent, 24)).toEqual([
      before.join('\n'),
      table,
      after.join('\n'),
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

    const unterminated = ['~~~~text', '~~~', '````', table].join('\n');
    expect(semanticChunker['parseIntoBlocks'](extractionResult(unterminated))).toMatchObject([
      { type: 'paragraph', text: unterminated, canSplit: true },
    ]);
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

  it('keeps a single-column table in one block without splitting a cell', () => {
    const singleColumnTable = ['| Tasks |', '| --- |', '| Start here. Next thing. |'].join('\n');
    const alignedTable = [String.raw`| Tasks \| Notes |`, '| :---: |', '| First. Second. |'].join(
      '\n'
    );

    for (const markdown of [singleColumnTable, alignedTable]) {
      expect(semanticChunker['parseIntoBlocks'](extractionResult(markdown))).toMatchObject([
        { type: 'table', text: markdown, canSplit: false },
      ]);
      expect(chunkText(markdown, 4)).toEqual([markdown]);
    }
  });

  it('treats a standalone single-cell line without a delimiter as prose', () => {
    const prose = '| Footnote |';

    expect(semanticChunker['parseIntoBlocks'](extractionResult(prose))).toMatchObject([
      { type: 'paragraph', text: prose, canSplit: true },
    ]);
    expect(chunkText(prose, 4)).toEqual([prose]);
  });
});
