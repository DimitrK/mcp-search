import { ceilings } from '../../core/security/limits';

const sourceBytes = 4 * ceilings.sourceTokens;
const caps = {
  title: sourceBytes / 4,
  displayLink: sourceBytes / 4,
  link: sourceBytes / 2,
  formattedUrl: sourceBytes / 2,
  snippet: sourceBytes / 2,
  reference: sourceBytes,
};

function prefix(text: string, limit: number) {
  if (text.length <= limit && Buffer.byteLength(text) <= limit) return text;
  let end = 0;
  for (const scalar of text) {
    limit -= Buffer.byteLength(scalar);
    if (limit < 0) break;
    end += scalar.length;
  }
  return text.slice(0, end);
}

export function boundedText(text: string, key: keyof typeof caps) {
  return prefix(text, caps[key]);
}

export function boundedPath(path: string[]) {
  let left = sourceBytes;
  const result: string[] = [];
  for (const heading of path) {
    const part = prefix(heading, left);
    if (part || !heading) result.push(part);
    if (part !== heading) return result;
    left -= Buffer.byteLength(part);
  }
  return path;
}
