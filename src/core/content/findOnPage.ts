import { checkDeadline } from '../security/budget';
import type { PageText } from './pageTextCache';
import type { FindInputType } from '../../mcp/schemas';

function wordAt(text: string, offset: number): boolean {
  const point = text.codePointAt(offset);
  return point !== undefined && /[\p{L}\p{M}\p{N}_]/u.test(String.fromCodePoint(point));
}

function wordBefore(text: string, offset: number): boolean {
  // Step back two units only if they form a complete surrogate pair.
  const pair = text.codePointAt(offset - 2);
  return wordAt(text, offset - (pair !== undefined && pair > 0xffff ? 2 : 1));
}

function contextWindow(text: string, start: number, end: number, size: number): string {
  let left = Math.max(0, start - size);
  let right = Math.min(text.length, end + size);
  // The full window needs no word-boundary work. Keep the original string
  // when there is no edge whitespace to trim from the context.
  if (!left && right === text.length && text.trim().length === text.length) return text;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(left))) left++;
  if (/[\uD800-\uDBFF]/.test(text.charAt(right - 1))) right--;

  let before = text.slice(left, start);
  let after = text.slice(end, right);
  // Keep the hard cut if there is no word boundary within the allowance.
  if (wordBefore(text, left)) before = before.replace(/^[\p{L}\p{M}\p{N}_]+/u, '') || before;
  if (wordAt(text, right)) after = after.replace(/[\p{L}\p{M}\p{N}_]+$/u, '') || after;
  return before.trimStart() + text.slice(start, end) + after.trimEnd();
}

// KMP retains the longest matching prefix, even after a hit. Repetitive input
// and overlapping matches therefore take linear time without rescanning text.
function prefixLengths(pattern: (number | string)[]): number[] {
  const lengths = [0];
  let length = 0;
  for (let i = 1; i < pattern.length; i++) {
    while (length && pattern[i] !== pattern[length]) length = lengths[length - 1];
    if (pattern[i] === pattern[length]) length++;
    lengths.push(length);
  }
  return lengths;
}

export function findOnPage({ text, headings }: PageText, options: FindInputType) {
  // Compare numeric code points in the hot loop. Keep case expansions
  // such as İ → i + ◌̇ together so original offsets never shift.
  const key = (point: number) => {
    if (options.caseSensitive) return point;
    if (point < 128) return point >= 65 && point <= 90 ? point + 32 : point;
    const folded = String.fromCodePoint(point).toLowerCase();
    return folded.length === 1 ? folded.charCodeAt(0) : folded;
  };
  const ranges: { start: number; end: number }[] = [];
  let totalMatches = 0;
  let previousEnd = 0;
  const match = (start: number, end: number) => {
    if (options.wholeWord && (wordBefore(text, start) || wordAt(text, end))) return;
    if (start >= previousEnd) {
      totalMatches++;
      if (totalMatches <= options.maxResults) ranges.push({ start, end });
    } else if (totalMatches <= options.maxResults) {
      ranges[totalMatches - 1].end = end;
    }
    previousEnd = end;
  };

  // For short ASCII literals in small pages native search avoids a JS
  // callback per code point. A case expansion would shift the UTF-16 offsets,
  // so retain KMP whenever folding changes length, or for non-ASCII literals.
  const short = text.length <= 4096 && /^[\x20-\x7E]{1,32}$/.test(options.pattern);
  const folded = short && !options.caseSensitive ? text.toLowerCase() : text;
  if (short && folded.length === text.length) {
    checkDeadline();
    const needle = options.caseSensitive ? options.pattern : options.pattern.toLowerCase();
    for (let i = folded.indexOf(needle); i !== -1; i = folded.indexOf(needle, i + 1))
      match(i, i + needle.length);
  } else {
    const pattern = Array.from(options.pattern, char => key(char.codePointAt(0)!));
    const prefixes = prefixLengths(pattern);
    let end = 0;
    let length = 0;
    let checkpoint = 0;
    while (end < text.length) {
      if ((checkpoint++ & 4095) === 0) checkDeadline();
      const point = text.codePointAt(end)!;
      const current = key(point);
      end += point > 0xffff ? 2 : 1;
      while (length && current !== pattern[length]) length = prefixes[length - 1];
      if (current === pattern[length]) length++;
      if (length !== pattern.length) continue;
      length = prefixes[length - 1];

      const start = end - options.pattern.length;
      match(start, end);
    }
  }

  // Heading levels can skip numbers, so stack depth is not the heading level.
  let nextHeading = 0;
  const ancestors: PageText['headings'] = [];
  const matches = ranges.map(({ start, end }) => {
    while (nextHeading < headings.length && headings[nextHeading].position <= start) {
      const heading = headings[nextHeading++];
      while (ancestors.length && ancestors[ancestors.length - 1].level >= heading.level) {
        ancestors.pop();
      }
      ancestors.push(heading);
    }
    return {
      text: text.slice(start, end),
      offset: start,
      context: contextWindow(text, start, end, options.contextChars),
      sectionPath: ancestors.map(heading => heading.text),
    };
  });
  return {
    matches,
    totalMatches,
    truncated: totalMatches > matches.length,
    ...(totalMatches === 0 && { note: 'No matches found.' }),
  };
}
