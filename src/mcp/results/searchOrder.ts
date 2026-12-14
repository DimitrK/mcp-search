// Detached scalar keys only. In particular a provider key cannot reach
// the page, its references, the display fields or the request budget.
export type SearchKey = Readonly<{
  query: string;
  score: number;
  kind: 'reference' | 'title' | 'snippet';
  id?: string;
  text: string;
  url: string;
  title: string;
  snippet: string;
  providerScore: number;
  metadata: string;
  occurrence: number;
}>;

export function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

const fieldOrder = { reference: 0, title: 1, snippet: 2 };

function priority(a: SearchKey, b: SearchKey) {
  const order = b.score - a.score || compare(a.query, b.query);
  if (order) return order;
  if (a.id !== undefined && b.id !== undefined) {
    const reference =
      Buffer.byteLength(a.id) - Buffer.byteLength(b.id) ||
      compare(a.id, b.id) ||
      compare(a.text, b.text);
    if (reference) return reference;
  } else if (a.id !== b.id) return a.id === undefined ? 1 : -1;
  return (
    Buffer.byteLength(a.url) - Buffer.byteLength(b.url) ||
    compare(a.url, b.url) ||
    compare(a.title, b.title) ||
    compare(a.snippet, b.snippet) ||
    b.providerScore - a.providerScore ||
    compare(a.metadata, b.metadata) ||
    a.occurrence - b.occurrence ||
    fieldOrder[a.kind] - fieldOrder[b.kind]
  );
}

// The index is the priority. Equal keys are indistinguishable occurrences.
export function rankSearch(candidates: readonly SearchKey[]): SearchKey[] {
  return [...candidates].sort(priority);
}
