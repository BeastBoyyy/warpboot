// M3 exit check: bare-metal hello world and warpmark print over the UART on the GPU (same bytes as the
// reference), and instructions per second are logged for both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { openPage } from './browser.ts';
import { testMachine } from '../ref/boot.ts';
import { drainTx } from '../ref/io.ts';
import { S } from '../ref/layout.ts';

function onRef(name: string) {
  const m = testMachine(readFileSync(`build/guest/${name}.elf`));
  let out = '';
  const t0 = performance.now();
  while (m.s[S.HALT] === 0) { m.run(1_000_000); out += new TextDecoder().decode(drainTx(m.io)); }
  return { out, instret: m.s[S.INSTRET_LO], ms: performance.now() - t0, halt: m.s[S.HALT] };
}

test('bare metal on the GPU', { timeout: 600_000 }, async () => {
  const { browser, page } = await openPage();
  const lines: string[] = [];
  try {
    for (const name of ['hello', 'warpmark']) {
      const ref = onRef(name);
      const gpu = await page.evaluate(async (name) => {
        const { getDevice } = await import('/gpu/device.ts');
        const { GpuMachines } = await import('/gpu/machines.ts');
        const { Runner, instret } = await import('/gpu/runner.ts');
        const { testMachine } = await import('/ref/boot.ts');
        const { S } = await import('/ref/layout.ts');
        const device = await getDevice();
        const bytes = new Uint8Array(await (await fetch(`/build/guest/${name}.elf`)).arrayBuffer());
        const runner = new Runner(await GpuMachines.load(device, [testMachine(bytes)]));
        let out = '';
        runner.onOutput = (_m: number, b: Uint8Array) => { out += new TextDecoder().decode(b); };
        const t0 = performance.now();
        let st = await runner.state();
        while (st[S.HALT] === 0) { await runner.frame(); st = await runner.state(); }
        return { out, instret: instret(st), ms: performance.now() - t0, halt: st[S.HALT], budget: runner.budget };
      }, name);
      process.stdout.write(gpu.out);
      assert.equal(gpu.out, ref.out);
      assert.equal(gpu.halt, 1);
      assert.equal(gpu.instret, ref.instret);
      const l = `${new Date().toISOString()} ${name}: instret=${gpu.instret} gpu ${(gpu.instret / gpu.ms / 1e3).toFixed(2)} MIPS (${gpu.ms.toFixed(0)} ms incl. readback, final budget ${gpu.budget}) ref ${(ref.instret / ref.ms / 1e3).toFixed(2)} MIPS (${ref.ms.toFixed(0)} ms) on RTX 4050 Laptop / i5-13450HX`;
      console.log(l); lines.push(l);
    }
  } finally {
    await browser.close();
  }
  mkdirSync('bench/results', { recursive: true });
  writeFileSync('bench/results/m3-baremetal.log', lines.join('\n') + '\n', { flag: 'a' });
});
