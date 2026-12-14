// Exclude joiners inside emoji sequences. Ordinary RTL letters and math
// symbols are not controls. Check lookalikes only inside a single word.
const hidden =
  /(?<!\p{Extended_Pictographic}\ufe0f?\p{Emoji_Modifier}?)\u200d|\u200d(?!\p{Extended_Pictographic})|(?!\p{Bidi_Control}|\u200d)[\p{Cf}\u034f]/gu;
const lookalikes = /[аесорхуіјѕԁӏАВЕКМНОРСТХΥΑΒΕΖΗΙΚΜΝΟΡΤΧοραεικντχ]/u;

type UnicodeRange = {
  code: 'unicode_direction_control' | 'invisible_run' | 'confusable_mix';
  start: number;
  end: number;
};

export function unicode(text: string): UnicodeRange[] {
  const ranges: UnicodeRange[] = [];
  for (const m of text.matchAll(/\p{Bidi_Control}/gu))
    ranges.push({ code: 'unicode_direction_control', start: m.index!, end: m.index! + 1 });
  for (const m of text.matchAll(hidden)) {
    const start = m.index!;
    const last = ranges.at(-1);
    if (last?.code === 'invisible_run' && last.end === start) last.end += m[0].length;
    else ranges.push({ code: 'invisible_run', start, end: start + m[0].length });
  }
  for (const m of text.matchAll(/\p{L}+/gu))
    if (m[0].length >= 3 && /[a-z]/i.test(m[0]) && lookalikes.test(m[0]))
      ranges.push({ code: 'confusable_mix', start: m.index!, end: m.index! + m[0].length });
  return ranges;
}
