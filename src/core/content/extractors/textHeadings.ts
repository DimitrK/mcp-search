import { randomUUID } from 'node:crypto';
import { MarkdownConverter, type HeadingInfo } from './markdownConverter';

// Walk Turndown's own DOM so every text node advances the plain-text offset,
// including text in headings that an enclosing rule will quote or discard.
function headingOffsets(document: Document, text: string) {
  const offsets = new Map<Node, number>();
  const walker = document.createTreeWalker(document);
  let position = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === node.TEXT_NODE) {
      for (const char of node.nodeValue ?? '') {
        if (/\s/.test(char)) continue;
        while (/\s/.test(text.charAt(position))) position++;
        if (text.startsWith(char, position)) position += char.length;
      }
    } else if (/^H[1-6]$/.test(node.nodeName) && node.textContent?.trim()) {
      while (/\s/.test(text.charAt(position))) position++;
      offsets.set(node, position);
    }
  }
  return offsets;
}

export function convertWithTextHeadings(html: string, text: string) {
  // Carry each heading's source offset through Turndown. Even identical titles
  // can have different fates inside blockquotes, lists or code blocks.
  const marker = randomUUID();
  let offsets: Map<Node, number> | undefined;
  const converter = new MarkdownConverter(element => {
    offsets ??= headingOffsets(element.ownerDocument, text);
    const offset = offsets.get(element);
    return offset === undefined ? '' : marker + offset + marker;
  });
  const marked = converter.convertToMarkdown(html);
  // Strip the markers before scanning Markdown. Only a heading starting at
  // these exact hashes can claim the corresponding plain-text offset.
  const textOffsetByMarkdownOffset = new Map<number, number>();
  let removed = 0;
  const markdownContent = marked.replace(
    new RegExp(`(#{1,6} )${marker}(\\d+)${marker}`, 'g'),
    (match, prefix, offset, index) => {
      textOffsetByMarkdownOffset.set(index - removed, Number(offset));
      removed += match.length - prefix.length;
      return prefix;
    }
  );

  const semanticInfo = converter.extractSemanticInfo(markdownContent);
  const textHeadings: HeadingInfo[] = [];
  const { headings, codeBlocks } = semanticInfo;
  let block = 0;
  for (const heading of headings) {
    const position = textOffsetByMarkdownOffset.get(heading.position);
    if (position === undefined) continue;
    while (
      block < codeBlocks.length &&
      heading.position >= codeBlocks[block].position + codeBlocks[block].length
    )
      block++;
    if (block === codeBlocks.length || heading.position < codeBlocks[block].position) {
      textHeadings.push({ ...heading, position });
    }
  }
  return { markdownContent, semanticInfo, textHeadings };
}
