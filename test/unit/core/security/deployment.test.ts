import { readFileSync } from 'node:fs';
import { getEnvironment } from '../../../../src/config/environment';

test('Compose forwards the operator settings and defaults inspection to observe', () => {
  const example = readFileSync('.env.example', 'utf8');
  const compose = readFileSync('docker-compose.yml', 'utf8');
  expect(example).toMatch(/^OUTBOUND_INSPECTION_MODE=observe$/m);
  expect(compose).toContain('- OUTBOUND_INSPECTION_MODE=${OUTBOUND_INSPECTION_MODE-observe}');
  const settings = new Set([
    ...Object.keys(getEnvironment()),
    ...Array.from(example.matchAll(/^(?:# )?([A-Z_]+)=/gm), match => match[1]),
    'ENABLE_SIMILARITY_SEARCH',
    'VECTOR_DB_MODE',
    'VECTOR_DB_RESTART_ON_CRASH',
  ]);
  const forwarded = new Set(
    Array.from(compose.matchAll(/^      - ([A-Z_]+)(?:=|$)/gm), match => match[1])
  );
  expect([...settings].filter(key => !forwarded.has(key))).toEqual([]);
});
