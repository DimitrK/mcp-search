import { parseRetryAfter } from '../../../../src/core/content/retryAfter';

describe('Retry-After parser', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');

  test('Delta seconds gives positive milliseconds', () => {
    expect(parseRetryAfter('30', now)).toBe(30000);
  });

  test('HTTP-date gives positive milliseconds', () => {
    expect(parseRetryAfter('Sat, 12 Dec 2026 12:00:30 GMT', now)).toBe(30000);
  });

  test('Zero, invalid and past values are omitted', () => {
    expect(parseRetryAfter('0', now)).toBeUndefined();
    expect(parseRetryAfter('garbage', now)).toBeUndefined();
    expect(parseRetryAfter('Sat, 12 Dec 2026 11:59:30 GMT', now)).toBeUndefined();
  });

  test('Values over 24 hours are clamped', () => {
    expect(parseRetryAfter('999999', now)).toBe(86400000);
  });
});
