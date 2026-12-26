// Fault-injection campaigns: the GPU alone, CPU + GPU, and the native engine must agree on every outcome, and def/use
// pruning must not change any. Skipped unless native/ is built and the golden run exists (node bench/workloads.ts wikisort).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { openPage } from './browser.ts';
import { NATIVE } from '../bench/workloads.ts';
import { goldenHead, registerFaults, memoryFaults, nativeCampaign, gpuCampaign, hybridCampaign, prune, mismatches } from '../bench/faultlib.ts';
import type { Fault } from '../gpu/campaign.ts';

const name = 'wikisort', skip = !(existsSync(NATIVE) && existsSync(`build/native/${name}.gold`)) && 'native/ or the golden run is missing';
const head = () => { const h = goldenHead(name); return { ...h, limit: Math.ceil(h.total * 2 / h.c) * h.c }; };
const summary = (o: { cls: number }[]) => o.reduce<Record<number, number>>((a, x) => { a[x.cls] = (a[x.cls] ?? 0) + 1; return a; }, {});

for (const mode of ['gpu', 'cpu+gpu', 'cpu+gpu, translated']) test(`campaign ${mode} = native`, { skip }, async () => {
  const h = head();
  const pc: Fault[] = registerFaults(256, h.total, 7).map(([s], i) => [s, 32, (1 << (i % 32)) >>> 0]);  // every pc bit
  const faults = [...registerFaults(700, h.total, 5), ...pc, ...prune(name, memoryFaults(20_000, h, 6)).run];
  const want = nativeCampaign(name, faults, h.limit);
  const { browser, page } = await openPage({ quiet: true });
  try {
    const got = await (mode === 'gpu' ? gpuCampaign : hybridCampaign)(page, name, faults, { capacity: 2048, limit: h.limit, translate: mode.endsWith('translated') ? 600 : 0 });
    console.log(`${mode}: ${faults.length} faults, outcomes by class ${JSON.stringify(summary(want.outcomes))}`);
    assert.equal(got.outcomes.filter(Boolean).length, faults.length);
    assert.deepEqual(mismatches(got.outcomes, want.outcomes), []);
  } finally {
    await browser.close();
  }
});
test('pruned campaign = full campaign', { skip }, () => {
  const h = head(), faults = registerFaults(8000, h.total, 9), p = prune(name, faults);
  const full = nativeCampaign(name, faults, h.limit).outcomes, run = nativeCampaign(name, p.run, h.limit).outcomes;
  const simulated = new Map(p.from.map((i, j) => [i, run[j].cls]));
  // A pruned fault does nothing: it vanishes, or the run ends with the right output before the next checkpoint.
  const bad = faults.flatMap((_, i) => (p.how[i] === 2 ? simulated.get(i) === full[i].cls : full[i].cls <= 1) ? [] : [{ i, how: p.how[i], pruned: simulated.get(i), full: full[i].cls }]);
  console.log(`${p.overwritten} overwritten, ${p.unread} never read, ${p.run.length} simulated`);
  assert.deepEqual(bad, []);
});
