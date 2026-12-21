// Throughput benchmark: N machines each run warpmark to completion on the GPU; reports aggregate MIPS.
// Usage: node bench/mips.ts [label] [machine counts, comma separated]
import { writeFileSync, mkdirSync } from 'node:fs';
import { openPage } from '../tests/browser.ts';

const label = process.argv[2] ?? 'run';
const counts = (process.argv[3] ?? '1,64,256').split(',').map(Number);
const pipeline = process.env.PIPELINE === '1';
const fixedBudget = Number(process.env.BUDGET ?? 0);   // >0: fixed steps per dispatch, auto-tune off
const experiment = process.env.EXPERIMENT ?? '';       // name in gpu/experiments.ts
const { browser, page } = await openPage({ quiet: true });
const rows: string[] = [];
for (const n of counts) {
  const r = await page.evaluate(async ({ n, pipeline, fixedBudget, experiment }) => {
    const { getDevice } = await import('/gpu/device.ts');
    const { GpuMachines } = await import('/gpu/machines.ts');
    const { Runner, instret } = await import('/gpu/runner.ts');
    const { testMachine } = await import('/ref/boot.ts');
    const { S } = await import('/ref/layout.ts');
    const device = await getDevice();
    const bytes = new Uint8Array(await (await fetch('/build/guest/warpmark.elf')).arrayBuffer());
    const { EXPERIMENTS } = await import('/gpu/experiments.ts');
    const runner = await Runner.create(await GpuMachines.load(device, Array.from({ length: n }, () => testMachine(bytes)), { patch: experiment ? EXPERIMENTS[experiment] : undefined }));
    runner.pipeline = pipeline;
    if (fixedBudget) { runner.autotune = false; runner.budget = fixedBudget; }
    const t0 = performance.now();
    let st = runner.st, frames = 0;
    const halted = () => { for (let m = 0; m < n; m++) if (st[m * S.WORDS + S.HALT] === 0) return false; return true; };
    while (!halted()) { await runner.frame(); frames++; st = runner.st; }
    st = runner.st;
    let total = 0; for (let m = 0; m < n; m++) total += instret(st, m);
    const ms = performance.now() - t0;
    return { n, total, ms, budget: runner.budget };
  }, { n, pipeline, fixedBudget, experiment });
  const row = `${label}\tmachines=${r.n}\tinstructions=${r.total}\tms=${r.ms.toFixed(0)}\tMIPS=${(r.total / r.ms / 1e3).toFixed(2)}\tbudget=${r.budget}`;
  console.log(row); rows.push(row);
}
await browser.close();
mkdirSync('bench/results', { recursive: true });
writeFileSync('bench/results/mips.tsv', rows.map((r) => `${new Date().toISOString()}\t${r}\n`).join(''), { flag: 'a' });
