// A/B benchmark for core experiments: warpmark-loop on N machines, 1 s warm-up then 4 s measured, alternating
// the variants several rounds so clock drift hits both. Usage: node bench/exp.ts <exp1,exp2|base> [machines] [rounds]
// Appends to bench/results/exp.tsv.
import { appendFileSync } from 'node:fs';
import { openPage } from '../tests/browser.ts';

const variants = (process.argv[2] ?? 'base').split(',');
const counts = (process.argv[3] ?? '1,256').split(',').map(Number);
const rounds = Number(process.argv[4] ?? 2);
const workload = process.env.WORKLOAD ?? 'warpmark'; // warpmark | random (divergent random programs) | phase
const { browser, page } = await openPage({ quiet: true });
for (let round = 0; round < rounds; round++) for (const n of counts) for (const v of variants) {
  const r = await page.evaluate(async ({ v, n, workload }) => {
    const { getDevice } = await import('/gpu/device.ts');
    const { GpuMachines } = await import('/gpu/machines.ts');
    const { Runner } = await import('/gpu/runner.ts');
    const { testMachine } = await import('/ref/boot.ts');
    const { EXPERIMENTS } = await import('/gpu/experiments.ts');
    const { S, wgslPrivateState } = await import('/ref/layout.ts');
    const device = await getDevice();
    // `@path` measures another copy of core.wgsl, e.g. an old commit's saved under build/
    const other = v.startsWith('@') ? wgslPrivateState() + await (await fetch('/' + v.slice(1))).text() : '';
    const core = v === 'campaign' ? 'campaign' as const : undefined;  // the other core
    const patch = v === 'base' || core ? undefined : other ? () => other : EXPERIMENTS[v];
    let g;
    if (workload === 'random') {
      const { randomProgram } = await import('/ref/randprog.ts');
      g = await GpuMachines.load(device, Array.from({ length: n }, (_, i) => randomProgram(1 + i)), { patch, core });
    } else if (workload === 'phase') { // warpmark, every machine at a different point: ordinary instructions only, no two lanes alike
      const bytes = new Uint8Array(await (await fetch('/build/guest/warpmark-loop.elf')).arrayBuffer());
      const m = testMachine(bytes);
      g = await GpuMachines.load(device, Array.from({ length: n }, () => { m.run(1009); return { s: m.s.slice(), io: m.io.slice(), ram: m.ram.slice() }; }), { patch, core });
    } else {
      const bytes = new Uint8Array(await (await fetch('/build/guest/warpmark-loop.elf')).arrayBuffer());
      g = await GpuMachines.cloneShared(device, testMachine(bytes), n, n * 64, patch, core);
    }
    const runner = await Runner.create(g);
    runner.pipeline = true;
    // Random programs write minstret themselves, so count steps: each frame's dispatches all ran LAST_STEPS
    // (the budget, or fewer when a TX ring filled); counted as LAST_STEPS of the last dispatch x dispatches.
    let steps = 0;
    const count = () => { for (let m = 0; m < n; m++) steps += runner.st[m * S.WORDS + S.LAST_STEPS] * runner.dispatches; };
    const t0 = performance.now();
    while (performance.now() - t0 < 1000) await runner.frame();
    steps = 0;
    const t1 = performance.now();
    while (performance.now() - t1 < 4000) { await runner.frame(); count(); }
    return { mips: steps / (performance.now() - t1) / 1e3, budget: runner.budget };
  }, { v, n, workload });
  const row = `${new Date().toISOString()}\t${workload}\t${v}\tmachines=${n}\tMsteps_per_s=${r.mips.toFixed(2)}\tbudget=${r.budget}`;
  console.log(row); appendFileSync('bench/results/exp.tsv', row + '\n');
}
await browser.close();
