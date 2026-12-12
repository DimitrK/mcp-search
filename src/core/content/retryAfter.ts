const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

export function parseRetryAfter(
  value: string | string[] | undefined,
  nowMs = Date.now()
): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  let delayMs: number;
  if (/^\d+$/.test(trimmed)) {
    delayMs = Number(trimmed) * 1000;
  } else {
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
    const dateMs = Date.parse(trimmed);
    if (!Number.isFinite(dateMs)) return undefined;
    delayMs = dateMs - nowMs;
  }
  if (!Number.isFinite(delayMs) || delayMs <= 0) return undefined;
  return Math.min(Math.ceil(delayMs), MAX_RETRY_AFTER_MS);
}
