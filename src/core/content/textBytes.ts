// Count UTF-8 string values once for each representation, including repeated
// headings and metadata. Wire framing and JSON keys aren't extracted text.
export function textBytes(value: unknown): number {
  if (typeof value === 'string') return Buffer.byteLength(value);
  if (!value || typeof value !== 'object') return 0;
  let total = 0;
  for (const part of Object.values(value)) total += textBytes(part);
  return total;
}
