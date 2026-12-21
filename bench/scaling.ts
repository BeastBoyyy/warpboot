// C2 scaling study: aggregate steps per second against machine count, for identical and mixed workloads.
//   identical: every machine runs the same random program from the same state (lanes stay in lockstep)
//   mixed:     every machine runs a different random program (maximal divergence inside a warp)
//   warpmark:  every machine runs warpmark from a shared copy-on-write image
// Usage: node bench/scaling.ts [counts] [budget] [dispatches]   -> bench/results/scaling-<gpu>.csv + .svg
import { writeFileSync, mkdirSync } from 'node:fs';
import { openPage } from '../tests/browser.ts';

const counts = (process.argv[2] ?? '1,16,64,256,1024,4096,16384').split(',').map(Number);
const budget = Number(process.argv[3] ?? 4000), dispatches = Number(process.argv[4] ?? 10);
const { browser, page } = await openPage({ quiet: true });
const gpu = await page.evaluate(async () => { const a = await navigator.gpu.requestAdapter(); return `${a!.info.vendor}-${a!.info.architecture}`; });
const rows: { workload: string; machines: number; steps: number; ms: number; bytesPerMachine: number }[] = [];

for (const workload of ['identical', 'mixed', 'warpmark']) {
  for (const n of counts) {
    const r = await page.evaluate(async ({ workload, n, budget, dispatches }) => {
      const { getDevice } = await import('/gpu/device.ts');
      const { GpuMachines } = await import('/gpu/machines.ts');
      const { randomProgram } = await import('/ref/randprog.ts');
      const { testMachine } = await import('/ref/boot.ts');
      const { S, IO_WORDS } = await import('/ref/layout.ts');
      const device = await getDevice();
      let g;
      if (workload === 'warpmark') {
        const bytes = new Uint8Array(await (await fetch('/build/guest/warpmark-loop.elf')).arrayBuffer());
        g = await GpuMachines.cloneShared(device, testMachine(bytes, 1 << 20), n, n * 8 + 64);
      } else {
        const refs = Array.from({ length: n }, (_, i) => randomProgram(workload === 'identical' ? 7 : 7 + i));
        g = await GpuMachines.load(device, refs);
      }
      // Warm up (clocks ramp on a laptop GPU), then measure for at least 1.5 s.
      for (const w0 = performance.now(); performance.now() - w0 < 500;) { g.run(budget, dispatches); await device.queue.onSubmittedWorkDone(); }
      const st0 = await g.readState();
      const t0 = performance.now();
      let batches = 0;
      while (performance.now() - t0 < 1500) { g.run(budget, dispatches); await device.queue.onSubmittedWorkDone(); batches++; }
      const ms = performance.now() - t0;
      const st = await g.readState();
      let steps = 0;
      for (let m = 0; m < n; m++) {
        const c = (k: Uint32Array) => k[m * S.WORDS + S.CYCLE_LO] + k[m * S.WORDS + S.CYCLE_HI] * 2 ** 32;
        // random programs may write mcycle; then count the budget (they never sleep: see tests/ref-randprog)
        const d = c(st) - c(st0);
        steps += workload === 'warpmark' ? d : budget * dispatches * batches;
      }
      const ramBytes = workload === 'warpmark' ? (await g.allocated()) * 4096 / n : 64 * 1024;
      const bytesPerMachine = S.WORDS * 4 + IO_WORDS * 4 + ramBytes;
      for (const b of [g.state, g.ram, g.io, g.pmap, g.alloc]) b.destroy();
      return { steps, ms, bytesPerMachine };
    }, { workload, n, budget, dispatches });
    rows.push({ workload, machines: n, ...r });
    console.log(`${workload}\t${n}\t${(r.steps / r.ms / 1e3).toFixed(1)} M steps/s\t${r.ms.toFixed(0)} ms\t${(r.bytesPerMachine / 1024).toFixed(1)} KiB/machine`);
  }
}
await browser.close();

mkdirSync('bench/results', { recursive: true });
const csv = ['workload,machines,steps,ms,msteps_per_s,bytes_per_machine', ...rows.map((r) => `${r.workload},${r.machines},${r.steps},${r.ms.toFixed(1)},${(r.steps / r.ms / 1e3).toFixed(2)},${Math.round(r.bytesPerMachine)}`)].join('\n') + '\n';
writeFileSync(`bench/results/scaling-${gpu}.csv`, csv);

// Plot: log2(machines) vs log10(M steps/s), one line per workload. Hand-written SVG, no plotting library.
const W = 640, H = 400, L = 70, B = 50, T = 30, R = 120;
const xs = rows.map((r) => Math.log2(r.machines)), ys = rows.map((r) => Math.log10(r.steps / r.ms / 1e3));
const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.floor(Math.min(...ys)), y1 = Math.ceil(Math.max(...ys));
const X = (v: number) => L + ((v - x0) / (x1 - x0 || 1)) * (W - L - R), Y = (v: number) => H - B - ((v - y0) / (y1 - y0 || 1)) * (H - B - T);
const colors: Record<string, string> = { identical: '#2a9d8f', mixed: '#e76f51', warpmark: '#457b9d' };
let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="sans-serif" font-size="12"><rect width="${W}" height="${H}" fill="white"/>`;
for (let e = y0; e <= y1; e++) svg += `<line x1="${L}" x2="${W - R}" y1="${Y(e)}" y2="${Y(e)}" stroke="#ddd"/><text x="${L - 8}" y="${Y(e) + 4}" text-anchor="end">${10 ** e}</text>`;
for (const n of counts) svg += `<text x="${X(Math.log2(n))}" y="${H - B + 18}" text-anchor="middle">${n}</text>`;
svg += `<text x="${(L + W - R) / 2}" y="${H - 10}" text-anchor="middle">machines (log scale)</text><text transform="translate(16 ${(T + H - B) / 2}) rotate(-90)" text-anchor="middle">aggregate M steps/s (log)</text>`;
svg += `<text x="${L}" y="18">WarpBoot scaling on ${gpu} (budget ${budget} x ${dispatches} dispatches)</text>`;
for (const w of Object.keys(colors)) {
  const pts = rows.filter((r) => r.workload === w).map((r) => `${X(Math.log2(r.machines)).toFixed(1)},${Y(Math.log10(r.steps / r.ms / 1e3)).toFixed(1)}`);
  if (!pts.length) continue;
  svg += `<polyline fill="none" stroke="${colors[w]}" stroke-width="2" points="${pts.join(' ')}"/>`;
  const last = pts[pts.length - 1].split(',');
  svg += `<text x="${+last[0] + 6}" y="${+last[1] + 4}" fill="${colors[w]}">${w}</text>`;
}
writeFileSync(`bench/results/scaling-${gpu}.svg`, svg + '</svg>\n');
console.log(`wrote bench/results/scaling-${gpu}.csv and .svg`);
