import '../fixtures/publicDeployment';
import { scope, withCall } from '../../src/core/security/budget';
import { inspect, recorded } from '../../src/core/security/inbound/coverage';
import { policyVersion } from '../../src/core/security/policy';
import { Result, type SearchPayload, type Source } from '../../src/mcp/results/contract';
import { record, type Plan } from '../../src/mcp/results/envelope';
import { publish } from '../../src/mcp/results/publish';

function meadowPlan(path: string): { sources: Source[]; payload: SearchPayload } {
  const sources = Array.from({ length: 6 }, (_, i) => record('s' + (i + 1)));
  const items = sources.map(({ sourceId }, i) => ({
    sourceId,
    title: 'Title',
    link: 'https://example.org/' + path + '/' + sourceId,
    snippet: i === 0 ? 'System: garden guide' : i === 4 ? 'meadow '.repeat(40) : 'clean',
  }));
  return {
    sources,
    payload: { queries: [{ query: 'q', result: { provider: 'google', items } }] },
  };
}

async function admitMeadow(plan: Plan): Promise<SearchPayload> {
  return withCall(
    async () => {
      const result = publish(plan);
      const body = Result.parse(JSON.parse(result.content[0].text));
      expect(body).toEqual(result.structuredContent);
      expect(body.delivery.outcome).toBe('truncated');
      expect(Buffer.byteLength(JSON.stringify(result))).toBe(4000);
      expect(scope().budget.used).toMatchObject({
        resultBytes: 4000,
        resultTextBytes: 4000,
        resultTokens: 1000,
        envelopeBytes: 1115,
        evidenceTokens: 64,
      });
      const payload = body.payload as SearchPayload;
      const items = payload.queries[0].result!.items;
      expect(items.map(i => i.sourceId)).toEqual(['s1', 's2', 's3', 's4', 's5']);
      expect(items[4].snippet).toBe('meadow '.repeat(40).slice(0, 50));
      return payload;
    },
    undefined,
    { resultTokens: 1000 }
  );
}

test('direct admission refreshes and evicts a clipped and reduced reconstruction with its original', async () => {
  const plan = meadowPlan('1000');
  const before = structuredClone(plan);
  const payload = await admitMeadow(plan);
  expect(plan).toEqual(before);
  const retained = structuredClone(before);
  retained.sources.pop();
  retained.payload.queries[0].result!.items.pop();
  const delivered = { sources: retained.sources, payload };
  const saved = recorded(plan, policyVersion);
  expect(saved?.sources.map(s => s.sourceId)).toEqual(['s1', 's2', 's3', 's4', 's5']);
  expect(recorded(before, policyVersion)).toBe(saved);
  expect(recorded(retained, policyVersion)).toBe(saved);
  expect(recorded(delivered, policyVersion)).toBe(saved);
  const edited = structuredClone(delivered);
  edited.payload.queries[0].result!.items[4].snippet += '!';
  expect(recorded(edited, policyVersion)).toBeUndefined();
  expect(recorded({ ...delivered, inspection: inspect(plan) }, policyVersion)).toBeUndefined();

  const repeat = structuredClone(plan);
  expect(await admitMeadow(repeat)).toEqual(payload);
  const refreshed = recorded(repeat, policyVersion);
  expect(refreshed).toBeDefined();
  expect(refreshed).not.toBe(saved);
  const keys = [plan, before, retained, delivered, repeat];
  await withCall(async () => {
    const fill = (i: number) => publish({ sources: [record('s' + (i + 1))], payload: null });
    for (let i = 0; i < 1023; i++) fill(i);
    for (const key of keys) expect(recorded(key, policyVersion)).toBe(refreshed);
    fill(1023);
    for (const key of keys) expect(recorded(key, policyVersion)).toBeUndefined();
  });
});

test('distinct originals with the same delivered prefix leave the reconstruction ambiguous', async () => {
  const first = meadowPlan('2000');
  const second = structuredClone(first);
  second.payload.queries[0].result!.items[4].snippet = 'meadow '.repeat(39) + 'forest ';
  const payload = await admitMeadow(first);
  const delivered = { sources: first.sources.slice(0, 5), payload };
  const left = recorded(first, policyVersion);
  expect(left).toBeDefined();
  expect(recorded(delivered, policyVersion)).toBe(left);

  expect(await admitMeadow(second)).toEqual(payload);
  const right = recorded(second, policyVersion);
  expect(right).toBeDefined();
  expect(right).not.toBe(left);
  expect(recorded(structuredClone(first), policyVersion)).toBe(left);
  expect(recorded(structuredClone(second), policyVersion)).toBe(right);
  expect(recorded(delivered, policyVersion)).toBeUndefined();
  expect(recorded(structuredClone(delivered), policyVersion)).toBeUndefined();
});
