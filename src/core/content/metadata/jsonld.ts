export type JsonLdEntity = Record<string, unknown>;

const TYPES = new Set([
  'article',
  'newsarticle',
  'reportagenewsarticle',
  'blogposting',
  'discussionforumposting',
  'qapage',
]);
const object = (value: unknown): value is JsonLdEntity =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function flattenJsonLd(blocks: string[]): JsonLdEntity[] {
  const entities: JsonLdEntity[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!object(value)) return;
    entities.push(value);
    if ('@graph' in value) visit(value['@graph']);
  };
  for (const block of blocks) {
    try {
      visit(JSON.parse(block));
    } catch {
      /* malformed blocks do not hide valid blocks */
    }
  }
  return entities;
}

function typeName(type: unknown): string[] {
  const types = Array.isArray(type) ? type : [type];
  return types
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.split(/[/#]/).pop()!.toLowerCase());
}

const keyOf = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (object(value))
    return typeof value['@id'] === 'string'
      ? value['@id']
      : typeof value.url === 'string'
        ? value.url
        : null;
  return null;
};

export function selectJsonLdEntity(
  entities: JsonLdEntity[],
  canonicalUrl: string | null,
  titles: string[]
): JsonLdEntity | null {
  const candidates = entities.filter(entity =>
    typeName(entity['@type']).some(type => TYPES.has(type))
  );
  if (!candidates.length) return null;
  const ids = candidates.map(entity => keyOf(entity['@id']));
  const nonempty = ids.filter((id): id is string => Boolean(id));
  if (new Set(nonempty).size !== nonempty.length) return null;

  const linked = new Set<JsonLdEntity>();
  for (const entity of entities) {
    for (const relation of ['mainEntity', 'mainEntityOfPage']) {
      const refs = Array.isArray(entity[relation])
        ? (entity[relation] as unknown[])
        : [entity[relation]];
      for (const ref of refs) {
        const key = keyOf(ref);
        if (key)
          candidates
            .filter(candidate => keyOf(candidate['@id']) === key || keyOf(candidate.url) === key)
            .forEach(candidate => linked.add(candidate));
        if (object(ref) && candidates.includes(ref)) linked.add(ref);
        if (relation === 'mainEntityOfPage' && candidates.includes(entity) && key)
          linked.add(entity);
      }
    }
  }
  if (linked.size > 1) return null;
  if (linked.size === 1) return [...linked][0];

  if (canonicalUrl) {
    const matches = candidates.filter(entity =>
      [entity['@id'], entity.url].some(value => {
        try {
          return typeof value === 'string' && new URL(value, canonicalUrl).href === canonicalUrl;
        } catch {
          return false;
        }
      })
    );
    if (matches.length > 1) return null;
    if (matches.length === 1) return matches[0];
  }
  const normalizedTitles = titles.map(title => title.trim().toLowerCase()).filter(Boolean);
  const headlineMatches = candidates.filter(
    entity =>
      typeof entity.headline === 'string' &&
      normalizedTitles.includes(entity.headline.trim().toLowerCase())
  );
  if (headlineMatches.length > 1) return null;
  if (headlineMatches.length === 1) return headlineMatches[0];
  // An unanchored page can still identify its sole qualifying entity; an available
  // canonical URL or title that disagrees with that entity is conflicting evidence.
  return candidates.length === 1 && !canonicalUrl && normalizedTitles.length === 0
    ? candidates[0]
    : null;
}
