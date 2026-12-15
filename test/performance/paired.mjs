import { execFileSync } from 'node:child_process';

export function timings(rawMs, warmups) {
  const samplesMs = rawMs.slice(warmups);
  const p95ms = [...samplesMs].sort((a, b) => a - b)[Math.ceil(samplesMs.length * 0.95) - 1];
  return { warmupsMs: rawMs.slice(0, warmups), samplesMs, p95ms };
}

export function pairedStudy(script, baseline, candidate, smoke, save) {
  const score = result => Object.values(result.outcomes).filter(Boolean).length;
  function series(name, reference) {
    const pairs = [];
    for (let pair = 1; pair <= 5; pair++) {
      const order = pair % 2 ? ['reference', 'candidate'] : ['candidate', 'reference'];
      const results = {};
      for (const role of order) {
        const revision = role === 'reference' ? reference : candidate;
        const args = [script, '--variant', revision];
        if (smoke) args.push('--smoke');
        const result = JSON.parse(
          execFileSync(process.execPath, args, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'inherit'],
          })
        );
        const file = name + '-' + pair + '-' + role + '.json';
        save(file, { name, pair, order, role, revision, ...result });
        const { warmupsMs, samplesMs, ...summary } = result;
        results[role] = { revision, file, ...summary };
      }
      const { reference: a, candidate: b } = results;
      pairs.push({
        pair,
        order,
        ...results,
        deltaP95Percent: 100 * (b.p95ms / a.p95ms - 1),
        passedNonLatencyGates:
          score(a) === 12 &&
          score(b) === 12 &&
          a.offset === b.offset &&
          b.taskCalls <= a.taskCalls * 1.2 &&
          b.metaTokens <= 100,
      });
    }
    return pairs;
  }
  const comparison = series('comparison', baseline);
  const control = series('control', candidate);
  const nonLatencyOK = [...comparison, ...control].every(p => p.passedNonLatencyGates);
  if (smoke) return { nonLatencyOK };
  const medianDeltaP95Percent = comparison.map(p => p.deltaP95Percent).sort((a, b) => a - b)[2];
  const noise = control.map(p => p.deltaP95Percent);
  const controlSpread = [Math.min(...noise), Math.max(...noise)];
  const latency =
    medianDeltaP95Percent >= controlSpread[0] && medianDeltaP95Percent <= controlSpread[1]
      ? 'inconclusive'
      : medianDeltaP95Percent > 15
        ? 'fail'
        : 'pass';
  return { comparison, control, nonLatencyOK, medianDeltaP95Percent, controlSpread, latency };
}
