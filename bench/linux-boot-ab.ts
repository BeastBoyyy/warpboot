// A/B of core changes on the Linux boot: one machine boots the kernel to the shell prompt on the GPU with each
// variant (gpu/experiments.ts; "base" = core.wgsl; "campaign" = core-campaign.wgsl; "@path" = another copy of core.wgsl), alternating, REPS times
// each. Reports wall seconds and MIPS to bench/results/linux-boot-ab.tsv.
// Usage: node bench/linux-boot-ab.ts base,no-tlb,campaign [reps]
import { appendFileSync } from 'node:fs';
import { openPage } from '../tests/browser.ts';

const variants = (process.argv[2] ?? 'base').split(',');
const reps = Number(process.argv[3] ?? 2);
const { browser, page } = await openPage({ quiet: true });
for (let r = 0; r < reps; r++) {
  for (const v of variants) {
    const res = await page.evaluate(async (v) => {
      const { getDevice } = await import('/gpu/device.ts');
      const { GpuMachines } = await import('/gpu/machines.ts');
      const { Runner, instret } = await import('/gpu/runner.ts');
      const { linuxMachine } = await import('/ref/boot.ts');
      const { EXPERIMENTS } = await import('/gpu/experiments.ts');
      const { wgslPrivateState } = await import('/ref/layout.ts');
      const other = v.startsWith('@') ? wgslPrivateState() + await (await fetch('/' + v.slice(1))).text() : '';
      const device = await getDevice();
      const image = new Uint8Array(await (await fetch('/build/guest/Image')).arrayBuffer());
      const runner = await Runner.create(await GpuMachines.load(device, [linuxMachine(image)], { core: v === 'campaign' ? 'campaign' : undefined, patch: v === 'base' || v === 'campaign' ? undefined : other ? () => other : EXPERIMENTS[v] }));
      runner.pipeline = true;
      let out = '';
      runner.onOutput = (_m: number, b: Uint8Array) => { out += new TextDecoder().decode(b); };
      const t0 = performance.now();
      while (!out.includes('root@warpboot') && runner.st[60] === 0 && performance.now() - t0 < 600_000) await runner.frame();
      return { secs: (performance.now() - t0) / 1000, ir: instret(runner.st, 0), ok: out.includes('root@warpboot') };
    }, v);
    const line = `${new Date().toISOString()}\t${v}\tseconds=${res.secs.toFixed(2)}\tinstret=${res.ir}\tMIPS=${(res.ir / res.secs / 1e6).toFixed(2)}\tprompt=${res.ok}`;
    console.log(line); appendFileSync('bench/results/linux-boot-ab.tsv', line + '\n');
  }
}
await browser.close();
