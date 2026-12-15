import type { ReadPayload, Payload, Source, Item } from '../../../mcp/results/contract';

export type Fields = { text: string[]; metadata: string[] };

// The handler has access to the full extraction, including text outside
// all result windows. Keep it out of the payload and cursor serialization.
export const extractions = new WeakMap<Payload, Fields>();
export interface InspectionLink {
  source: Source;
  item: Item;
  display: Pick<Item, 'displayLink' | 'formattedUrl'>;
  extraction?: Fields;
}

// Each representation has its own UTF-16 coordinate space, with one LF
// between adjacent nonempty fields.
// Inspect each independently so a field can't quote a subsequent field.
export function fields(payload: Payload | null, links?: InspectionLink[]): Map<string, Fields> {
  const sources = new Map<string, Fields>();
  function add(id: string, kind: keyof Fields, ...parts: (string | null | undefined)[]) {
    const entry = sources.get(id) ?? { text: [], metadata: [] };
    for (const part of parts) if (typeof part === 'string' && part) entry[kind].push(part);
    sources.set(id, entry);
  }
  function chunks(items: ReadPayload['queries'][number]['results'], id?: string) {
    for (const c of items) {
      if (!c) continue; // Cursor snapshots preserve sparse chunk indices.
      add(id ?? c.sourceId, 'text', c.text);
      add(id ?? c.sourceId, 'metadata', ...(c.sectionPath ?? []));
    }
  }
  function addItem(
    item: Item,
    id: string,
    display: InspectionLink['display'] = item,
    page?: Fields
  ) {
    add(id, 'text', item.snippet);
    add(id, 'metadata', item.title, item.link, display.displayLink, display.formattedUrl);
    if (page) {
      for (const text of page.text) add(id, 'text', text);
      for (const value of page.metadata) add(id, 'metadata', value);
    } else chunks(item.inPageMatchingReferences?.relevantChunks ?? [], id);
  }
  for (const link of links ?? [])
    addItem(link.item, link.source.sourceId, link.display, link.extraction);
  // Only the original provider item establishes that the snippet really
  // was empty. Empty fields on an already projected item may be redactions.
  for (const link of links ?? []) {
    const parts = sources.get(link.source.sourceId)!;
    if (!parts.text.length && link.item.snippet === '') parts.text.push('');
  }
  if (!payload) return sources;
  const extraction = extractions.get(payload);
  if (extraction && 'sourceId' in payload) return sources.set(payload.sourceId, extraction);
  if ('sourceId' in payload) {
    add(
      payload.sourceId,
      'metadata',
      'title' in payload ? payload.title : null,
      payload.url,
      'requestedUrl' in payload ? payload.requestedUrl : null
    );
  }
  if ('matches' in payload)
    for (const m of payload.matches) {
      add(m.sourceId, 'text', m.text, m.context);
      add(m.sourceId, 'metadata', ...m.sectionPath);
    }
  if ('queries' in payload)
    for (const q of payload.queries) {
      if ('results' in q) chunks(q.results);
      else for (const item of q.result?.items ?? []) addItem(item, item.sourceId);
    }
  return sources;
}
