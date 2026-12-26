// The fault-injection study. For each workload: the same faults on the CPU (native, all threads; translated code, and the
// interpreter that it replaced) and on CPU + GPU, timings repeated, every outcome of every run compared. All engines get
// the same exactly pruned fault list.
//   node bench/faults.ts [names|all] [reg|mem] [samples] [repeats=3] [gpu]     gpu: also once with every fault on the GPU alone
// -> bench/results/faults/campaigns.tsv (one row per run), build/faults/<name>.tsv (one row per fault)
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { openPage } from '../tests/browser.ts';
import { WORKLOADS } from './workloads.ts';
import { goldenHead, registerFaults, memoryFaults, prune, nativeCampaign, hybridCampaign, gpuCampaign, mismatches, category } from './faultlib.ts';

const names = !process.argv[2] || process.argv[2] === 'all' ? Object.keys(WORKLOADS) : process.argv[2].split(',');
const kind = process.argv[3] ?? 'reg', n = Number(process.argv[4] ?? (kind === 'reg' ? 16384 : 1_000_000)), repeats = Number(process.argv[5] ?? 3), gpuAlone = process.argv[6] === 'gpu', threads = 16, seed = 1;
const file = 'bench/results/faults/campaigns.tsv';
mkdirSync('build/faults', { recursive: true });
if (!existsSync(file)) writeFileSync(file, 'date\tworkload\tkind\tengine\tsamples\tsimulated\tseconds\tsteps_cpu\tsteps_gpu\tlatent\thanded_back\tmismatches\n');
for (const name of names) {
  const h = goldenHead(name), limit = Math.ceil(h.total * 2 / h.c) * h.c, all = kind === 'reg' ? registerFaults(n, h.total, seed) : memoryFaults(n, h, seed);
  const p = prune(name, all), faults = p.run;
  for (let i = 0; i < repeats; i++) {
    const old = nativeCampaign(name, faults, limit, threads, true, true), nat = nativeCampaign(name, faults, limit, threads);
    const { browser, page } = await openPage({ quiet: true });
    const hyb = await hybridCampaign(page, name, faults, { capacity: 14000, limit, threads });
    await browser.close();
    const bad = mismatches(hyb.outcomes, nat.outcomes).length, badOld = mismatches(old.outcomes, nat.outcomes).length, now = new Date().toISOString();
    appendFileSync(file, [now, name, kind, 'interpreter', n, faults.length, old.seconds, old.steps, 0, 0, 0, badOld].join('\t') + '\n');
    appendFileSync(file, [now, name, kind, 'cpu', n, faults.length, nat.seconds, nat.steps, 0, 0, 0, 0].join('\t') + '\n');
    appendFileSync(file, [now, name, kind, 'cpu+gpu', n, faults.length, hyb.seconds.toFixed(2), hyb.cpuSteps, hyb.gpuSteps, hyb.latentIds.size, hyb.handedBack, bad].join('\t') + '\n');
    console.log(`${name} ${kind} run ${i + 1}: ${n} samples, ${faults.length} simulated: interpreter ${old.seconds} s, cpu ${nat.seconds} s, cpu+gpu ${hyb.seconds.toFixed(2)} s (${(nat.seconds / hyb.seconds).toFixed(2)}x), gpu steps ${(100 * hyb.gpuSteps / nat.steps).toFixed(0)}% of all, mismatches ${bad + badOld}`);
    if (i === 0) writeFileSync(`build/faults/${name}.${kind}.tsv`, `# samples ${n} overwritten ${p.overwritten} never_read ${p.unread} golden_steps ${h.total}\n` + 'step\ttarget\tbit\tpriv\tpc\tclass\tend_step\tlatent\n' + nat.outcomes.map((o, j) =>
      [faults[j][0], faults[j][1], 31 - Math.clz32(faults[j][2]), o.priv, o.pc.toString(16), category(o), o.step, hyb.latentIds.has(j) ? 1 : 0].join('\t')).join('\n') + '\n');
  }
  if (gpuAlone) {
    const nat = nativeCampaign(name, faults, limit, threads), { browser, page } = await openPage({ quiet: true }), g = await gpuCampaign(page, name, faults, { capacity: 14000, limit });
    await browser.close();
    const bad = mismatches(g.outcomes, nat.outcomes).length;
    appendFileSync(file, [new Date().toISOString(), name, kind, 'gpu', n, faults.length, g.seconds.toFixed(2), 0, g.steps, faults.length, 0, bad].join('\t') + '\n');
    console.log(`${name} ${kind}: gpu alone ${g.seconds.toFixed(2)} s, cpu ${nat.seconds} s, mismatches ${bad}`);
  }
}
