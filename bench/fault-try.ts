// One campaign three ways, every outcome compared: node bench/fault-try.ts <name> <faults> [gpu|hybrid|both] [capacity]
import { openPage } from '../tests/browser.ts';
import { goldenHead, registerFaults, nativeCampaign, gpuCampaign, hybridCampaign, mismatches } from './faultlib.ts';

const [name = 'sha256', n = '1024', mode = 'hybrid', cap = '8192'] = process.argv.slice(2);
const h = goldenHead(name), limit = Math.ceil(h.total * 2 / h.c) * h.c, faults = registerFaults(Number(n), h.total, 1);
const nat = nativeCampaign(name, faults, limit);
console.log(name, nat.line);
for (const m of mode === 'both' ? ['gpu', 'hybrid'] : [mode]) {
  const { browser, page } = await openPage({ quiet: !process.env.LOG });
  const o = { capacity: Number(cap), limit, log: Number(process.env.LOG ?? 0) };
  const r = m === 'gpu' ? await gpuCampaign(page, name, faults, o) : await hybridCampaign(page, name, faults, o);
  await browser.close();
  const { outcomes, slices, ...rest } = r;
  const ms = slices.map((s) => s.ms).sort((a, b) => a - b);
  console.log(m, JSON.stringify(rest), `slices ${ms.length}, median ${ms[ms.length >> 1]?.toFixed(0)} ms; speedup over ${16} threads ${(nat.seconds / r.seconds).toFixed(2)}`);
  const bad = mismatches(outcomes, nat.outcomes);
  console.log(`mismatches: ${bad.length} of ${faults.length}`);
  for (const i of bad.slice(0, 5)) console.log(faults[i], outcomes[i], nat.outcomes[i]);
}
