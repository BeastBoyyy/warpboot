// The fault-injection study. For each workload: the same faults on the CPU (native, all threads) and on CPU + GPU,
// timings repeated, every outcome of every run compared.
//   node bench/faults.ts [names|all] [faults=8192] [repeats=3]
// -> bench/results/faults/campaigns.tsv (one row per run), build/faults/<name>.tsv (one row per fault)
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { openPage } from '../tests/browser.ts';
import { WORKLOADS } from './workloads.ts';
import { goldenHead, registerFaults, nativeCampaign, hybridCampaign, mismatches, category } from './faultlib.ts';

const names = !process.argv[2] || process.argv[2] === 'all' ? Object.keys(WORKLOADS) : process.argv[2].split(',');
const n = Number(process.argv[3] ?? 8192), repeats = Number(process.argv[4] ?? 3), threads = 16, seed = 1;
const file = 'bench/results/faults/campaigns.tsv';
mkdirSync('build/faults', { recursive: true });
if (!existsSync(file)) writeFileSync(file, 'date\tworkload\tengine\tfaults\tseconds\tsteps_cpu\tsteps_gpu\tlatent\thanded_back\tmismatches\n');
for (const name of names) {
  const h = goldenHead(name), limit = Math.ceil(h.total * 2 / h.c) * h.c, faults = registerFaults(n, h.total, seed);
  for (let i = 0; i < repeats; i++) {
    const nat = nativeCampaign(name, faults, limit, threads);
    const { browser, page } = await openPage({ quiet: true });
    const hyb = await hybridCampaign(page, name, faults, { capacity: 14000, limit, threads });
    await browser.close();
    const bad = mismatches(hyb.outcomes, nat.outcomes).length, now = new Date().toISOString();
    appendFileSync(file, [now, name, 'cpu', n, nat.seconds, nat.steps, 0, 0, 0, 0].join('\t') + '\n');
    appendFileSync(file, [now, name, 'cpu+gpu', n, hyb.seconds.toFixed(2), hyb.cpuSteps, hyb.gpuSteps, hyb.latent, hyb.offloaded, bad].join('\t') + '\n');
    console.log(`${name} run ${i + 1}: cpu ${nat.seconds} s, cpu+gpu ${hyb.seconds.toFixed(2)} s (${(nat.seconds / hyb.seconds).toFixed(2)}x), gpu steps ${(100 * hyb.gpuSteps / nat.steps).toFixed(0)}% of all, mismatches ${bad}`);
    if (i === 0) writeFileSync(`build/faults/${name}.tsv`, 'step\ttarget\tbit\tpriv\tpc\tclass\tend_step\tlatent\n' + nat.outcomes.map((o, j) =>
      [faults[j][0], faults[j][1], 31 - Math.clz32(faults[j][2]), o.priv, o.pc.toString(16), category(o), o.step, hyb.latentIds.has(j) ? 1 : 0].join('\t')).join('\n') + '\n');
  }
}
