export interface ParsedDate {
  value: string;
  inferred: boolean;
}

export function parseMetadataDate(input: unknown, now: Date): ParsedDate | null {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  let date: Date;
  let inferred = false;
  const iso =
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?)?$/i.exec(value);
  if (iso) {
    const [, year, month, day, hour = '00', minute = '00', second = '00', zone] = iso;
    const y = Number(year),
      m = Number(month),
      d = Number(day);
    const h = Number(hour),
      min = Number(minute),
      sec = Number(second);
    const validDay = new Date(Date.UTC(y, m - 1, d));
    if (
      validDay.getUTCFullYear() !== y ||
      validDay.getUTCMonth() !== m - 1 ||
      validDay.getUTCDate() !== d ||
      h > 23 ||
      min > 59 ||
      sec > 59
    )
      return null;
    if (zone && zone !== 'Z' && zone !== 'z') {
      const zh = Number(zone.slice(1, 3)),
        zm = Number(zone.slice(4, 6));
      if (zh > 23 || zm > 59) return null;
    }
    inferred = Boolean(iso[4] && !zone);
    date = new Date(Date.UTC(y, m - 1, d, h, min, sec));
    if (zone && zone.toUpperCase() !== 'Z') {
      const offset =
        (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) * (zone[0] === '+' ? 1 : -1);
      date = new Date(date.getTime() - offset * 60_000);
    }
  } else {
    // RFC-2822 requires an explicit numeric or named timezone.
    const rfc =
      /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+([+-]\d{4}|GMT|UT|UTC)$/i.exec(
        value
      );
    if (!rfc) return null;
    const monthIndex = [
      'jan',
      'feb',
      'mar',
      'apr',
      'may',
      'jun',
      'jul',
      'aug',
      'sep',
      'oct',
      'nov',
      'dec',
    ].indexOf(rfc[2].toLowerCase());
    const day = Number(rfc[1]),
      year = Number(rfc[3]);
    const validDay = new Date(Date.UTC(year, monthIndex, day));
    if (
      validDay.getUTCFullYear() !== year ||
      validDay.getUTCMonth() !== monthIndex ||
      validDay.getUTCDate() !== day ||
      Number(rfc[4]) > 23 ||
      Number(rfc[5]) > 59 ||
      Number(rfc[6] ?? '0') > 59
    )
      return null;
    if (
      /^[+-]/.test(rfc[7]) &&
      (Number(rfc[7].slice(1, 3)) > 23 || Number(rfc[7].slice(3, 5)) > 59)
    )
      return null;
    date = new Date(value);
  }
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() < 1990 ||
    date.getTime() > now.getTime() + 86_400_000
  )
    return null;
  return { value: date.toISOString().replace('.000Z', 'Z'), inferred };
}
