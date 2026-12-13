import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('the historical I1a median cannot certify the v5.2 latency gate', () => {
  const report = readFileSync(join(__dirname, 'i1a-offline.md'), 'utf8');
  const conclusion = report.split('\n\n').find(p => p.includes('**+8.59%**'));
  expect(conclusion).toMatch(/does not establish a pass under the \[v5\.2 latency protocol\]/);
  expect(conclusion).not.toContain('within the 15% gate');
});
