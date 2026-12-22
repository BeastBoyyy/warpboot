// How much do faulty machines cost a GPU? Time of one 50,000-step slice in the middle of a workload for N machines that are
//   identical  copies of the golden run without a fault
//   latent     faulty, but still on the golden control flow at the checkpoint after the fault
//   strayed    faulty and off the golden control flow
//   mixed      latent and strayed as they come (a campaign that keeps every machine on the GPU; hypothesis H1)
// all hit in the same slice. Median of the 9 slices after it.  node bench/coherence.ts [workload=sha256] [slice=60] [counts]
import { appendFileSync, writeFileSync } from 'node:fs';
import { openPage } from '../tests/browser.ts';
import { goldenHead, registerFaults, nativeCampaign, scout, gpuCampaign, fullSpeed } from './faultlib.ts';
import type { Fault } from '../gpu/campaign.ts';

const name = process.argv[2] ?? 'sha256', k0 = Number(process.argv[3] ?? 60), counts = (process.argv[4] ?? '32,256,1024,4096,7680').split(',').map(Number);
const h = goldenHead(name), end = (k0 + 10) * h.c, dir = 'bench/results/faults';
const faults: Fault[] = registerFaults(100_000, h.c, 3).map(([s, r, m]) => [k0 * h.c + s, r, m]);
const latentIds = await scout(name, faults, end), nat = nativeCampaign(name, faults, end);
// Only machines still running at the end of the window: cls 3 = reached the step limit.
const running = (i: number) => nat.outcomes[i].cls === 3;
const latent = faults.filter((_, i) => running(i) && latentIds.has(i)), strayed = faults.filter((_, i) => running(i) && !latentIds.has(i)), mixed = faults.filter((_, i) => running(i));
console.log(`${name}: ${latent.length} latent and ${strayed.length} strayed faults still running after 10 slices`);
const { browser, page } = await openPage({ quiet: true });
fullSpeed();
const rows: { mode: string; n: number; ms: number; rate: number }[] = [];
for (const n of counts) for (const [mode, list] of [['identical', Array.from({ length: n }, (): Fault => [k0 * h.c, 1, 0])], ['latent', latent], ['strayed', strayed], ['mixed', mixed]] as [string, Fault[]][]) {
  if (list.length < n) continue;
  const r = await gpuCampaign(page, name, list.slice(0, n), { capacity: n, limit: end, early: false });
  // Only slices in which all n machines ran (when they do not fit in memory together the campaign splits them).
  const full = r.slices.slice(1).filter((s) => s.active === n && s.steps === n * h.c), ms = full.map((s) => s.ms).sort((a, b) => a - b)[full.length >> 1];
  if (full.length < 8) { console.log(mode, n, `skipped: only ${full.length} full slices of ${r.slices.length}`); continue; }
  rows.push({ mode, n, ms, rate: n * h.c / ms / 1e3 });
  console.log(mode, n, `${ms.toFixed(1)} ms`, `${(n * h.c / ms / 1e3).toFixed(0)} M steps/s`);
}
await browser.close();
if (!process.argv[2]) {
  writeFileSync(`${dir}/coherence.tsv`, 'workload\tmode\tmachines\tms\tmsteps_per_s\n' + rows.map((r) => [name, r.mode, r.n, r.ms.toFixed(2), r.rate.toFixed(0)].join('\t')).join('\n') + '\n');
  const at = (m: string, n: number) => rows.find((r) => r.mode === m && r.n === n);
  writeFileSync(`${dir}/coherence.md`, `### Cost of faulty machines on the GPU (${name}, slice ${k0}; ms per 50,000-step slice, M steps/s)\n\n| Machines | Identical | Latent | Strayed | Latent and strayed as they come | Mixed / identical |\n|---|---|---|---|---|---|\n`
    + counts.map((n) => `| ${n.toLocaleString('en')} | ${['identical', 'latent', 'strayed', 'mixed'].map((m) => { const r = at(m, n); return r ? `${r.ms.toFixed(0)} ms, ${r.rate.toFixed(0)}` : '—'; }).join(' | ')} | ${(100 * (at('mixed', n)?.rate ?? 0) / at('identical', n)!.rate).toFixed(0)}% |`).join('\n') + '\n');
} else appendFileSync(`${dir}/coherence-more.tsv`, rows.map((r) => [name, k0, r.mode, r.n, r.ms.toFixed(2), r.rate.toFixed(0)].join('\t')).join('\n') + '\n');
