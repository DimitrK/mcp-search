import { load } from 'cheerio';
import type { AnyNode } from 'domhandler';
import type { HeadingInfo, SemanticInfo } from './markdownConverter';

// Markdown positions include markup, links and separators absent from textContent.
// Walk the same cleaned document in order, accounting for whitespace collapsed
// or inserted by the text extractor. A heading title may also appear in prose.
export function textHeadings(
  source: string | AnyNode,
  text: string,
  { headings, codeBlocks }: SemanticInfo
): HeadingInfo[] {
  if (!headings.length) return [];
  // The Markdown heading scan also picks up example headings inside fenced code.
  let block = 0;
  headings = headings.filter(({ position }) => {
    while (
      block < codeBlocks.length &&
      position >= codeBlocks[block].position + codeBlocks[block].length
    )
      block++;
    return block === codeBlocks.length || position < codeBlocks[block].position;
  });
  const $ = load(typeof source === 'string' ? source : '', {}, false);
  const root = typeof source === 'string' ? $.root()[0] : source;
  const stack = [root];
  const result: HeadingInfo[] = [];
  let position = 0;
  while (stack.length && result.length < headings.length) {
    const node = stack.pop()!;
    if (node.type === 'text') {
      for (const char of node.data) {
        if (/\s/.test(char)) continue;
        while (/\s/.test(text.charAt(position))) position++;
        if (text.startsWith(char, position)) position += char.length;
      }
    } else if ('children' in node) {
      const heading = headings[result.length];
      if (node.type === 'tag' && node.name === 'h' + heading.level) {
        // Turndown omits empty headings. Don't assign the next title to their offset.
        if (!$.text([node]).trim()) continue;
        while (/\s/.test(text.charAt(position))) position++;
        result.push({ ...heading, position });
      }
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    }
  }
  return result;
}
