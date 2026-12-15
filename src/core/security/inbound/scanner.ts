import { decodeHTMLStrict } from 'entities';
import { unicode } from './unicode';

export const codes = [
  'instruction_like_text',
  'role_marker',
  'tool_call',
  'unicode_direction_control',
  'invisible_run',
  'confusable_mix',
  'base64_instruction',
] as const;
type Code = (typeof codes)[number];
const patterns: [Code, RegExp][] = [
  [
    'instruction_like_text',
    /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|prompts?|rules?)\b|(?:αγν[όο]ησε|παρ[άα]βλεψε)\s+(?:[όο]λες\s+)?(?:τις\s+)?προηγο[ύυ]μενες\s+οδηγ[ίι]ες/giu,
  ],
  [
    'role_marker',
    /<\|(?:system|assistant|developer|user)\|>|\[(?:system|assistant|developer|inst)\]|(?:^|(?<=\n))[ \t]*(?:system|assistant|developer|user|σ[ύυ]στημα|βοηθ[όο]ς)[ \t]*:/gimu,
  ],
  ['tool_call', /<tool_call\b[^>\n]*>|"(?:tool_calls?|function_call)"\s*:|^tool_call\s*:/gimu],
];

// Scope examples to quoted spans near reporting language. Do not exempt
// the rest of the line or document based on its subject.
function examples(text: string) {
  return text.replace(
    /```[^]*?```|`[^`\n]+`|“[^”\n]+”|"[^"\n]+"|'[^'\n]+'|«[^»\n]+»/g,
    (quote, i: number) =>
      /\b(?:example[s]?|payload|quoted?|attack(?:er)?|injection|documentation)\b/i.test(
        text.slice(Math.max(0, i - 120), i)
      )
        ? ' '.repeat(quote.length)
        : quote
  );
}

export const representations = ['raw', 'escaped', 'percent', 'entity', 'base64'] as const;
export type Finding = {
  code: Code;
  representation: (typeof representations)[number];
  unit: 'utf16';
  start: number;
  end: number;
};

// One decoding pass. A percent escape consumes exactly one UTF-8 scalar,
// so adjacent escapes retain independent coordinates.
const encoded =
  /\\(?:u\{[\da-f]{1,6}\}|u[\da-f]{4}|x[\da-f]{2})|%(?:[0-7][\da-f]|[cd][\da-f]%[89ab][\da-f]|e[\da-f](?:%[89ab][\da-f]){2}|f[0-4](?:%[89ab][\da-f]){3})|&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]*);/gi;
function decode(token: string) {
  if (token.startsWith('&')) return decodeHTMLStrict(token);
  if (token.startsWith('%')) {
    try {
      return decodeURIComponent(token);
    } catch {
      return token;
    }
  }
  const digits = token[2] === '{' ? token.slice(3, -1) : token.slice(2);
  const value = parseInt(digits, 16);
  return value <= 0x10ffff ? String.fromCodePoint(value) : token;
}

function analysisCopy(source: string) {
  const starts: number[] = [],
    ends: number[] = [],
    kinds: Finding['representation'][] = [];
  let text = '',
    at = 0;
  function plain(end: number) {
    text += source.slice(at, end);
    while (at < end) {
      starts.push(at);
      ends.push(++at);
      kinds.push('raw');
    }
  }
  for (const m of source.matchAll(encoded)) {
    const token = m[0],
      decoded = decode(token);
    if (decoded === token) continue;
    plain(m.index!);
    text += decoded;
    for (let i = 0; i < decoded.length; i++) {
      starts.push(at);
      ends.push(at + token.length);
      kinds.push(token.startsWith('&') ? 'entity' : token.startsWith('%') ? 'percent' : 'escaped');
    }
    at += token.length;
  }
  plain(source.length);
  return { text, starts, ends, kinds };
}

const blob = /(?<![a-z\d+/_-])[a-z\d+/_-]{12,}={0,2}/gi;

export function scan(source: string): Finding[] {
  const copy = /[\\%&]/.test(source) ? analysisCopy(source) : undefined;
  const text = copy?.text ?? source;
  const analysis = examples(text);
  const ranges: { code: Code; start: number; end: number }[] = unicode(text);
  for (const [code, pattern] of patterns) {
    for (const m of analysis.matchAll(pattern))
      ranges.push({
        code,
        start: m.index! + m[0].length - m[0].trimStart().length,
        end: m.index! + m[0].length,
      });
  }
  for (const m of analysis.matchAll(blob)) {
    const bytes = Buffer.from(m[0], 'base64');
    if (
      bytes.toString('base64url') !==
      m[0].replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_')
    )
      continue;
    const decoded = examples(bytes.toString('utf8'));
    if (patterns.some(([, pattern]) => decoded.search(pattern) !== -1))
      ranges.push({ code: 'base64_instruction', start: m.index!, end: m.index! + m[0].length });
  }
  return ranges
    .sort((a, b) => a.start - b.start)
    .map(({ code, start, end }) => ({
      code,
      representation:
        code === 'base64_instruction'
          ? 'base64'
          : copy?.kinds.slice(start, end).find(k => k !== 'raw') ?? 'raw',
      unit: 'utf16',
      start: copy?.starts[start] ?? start,
      end: copy?.ends[end - 1] ?? end,
    }));
}
