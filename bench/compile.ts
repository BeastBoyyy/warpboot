// Shader compile time: time to create the core's compute pipeline (WGSL -> Tint -> HLSL -> DXC on Windows).
// Usage: node bench/compile.ts [label]. Appends to bench/results/compile.tsv.
import { writeFileSync, mkdirSync } from 'node:fs';
import { openPage } from '../tests/browser.ts';

const label = process.argv[2] ?? 'core';
const { browser, page } = await openPage({ quiet: true });
const r = await page.evaluate(async () => {
  const { getDevice } = await import('/gpu/device.ts');
  const { GpuMachines } = await import('/gpu/machines.ts');
  const device = await getDevice();
  const times: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    // A distinct comment defeats Dawn's pipeline cache, so every round compiles from scratch.
    await GpuMachines.create(device, 1, 1024, { patch: (w) => `// round ${Math.random()}\n` + w });
    times.push(performance.now() - t0);
  }
  return times;
});
await browser.close();
const line = `${new Date().toISOString()}\t${label}\tcompile_ms=${r.map((x) => x.toFixed(0)).join(',')}`;
console.log(line);
mkdirSync('bench/results', { recursive: true });
writeFileSync('bench/results/compile.tsv', line + '\n', { flag: 'a' });
