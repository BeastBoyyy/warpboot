// M4 exit check: Linux boots to a shell prompt on the reference and on the GPU, with the same console output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { openPage } from './browser.ts';
import { IMAGE, PROMPT, haveImage, untilPrompt } from './linux.ts';
import { linuxMachine } from '../ref/boot.ts';
import { drainTx } from '../ref/io.ts';
import { fnvWords } from '../ref/hash.ts';
import { S } from '../ref/layout.ts';

const hashText = (s: string) => '0x' + fnvWords(new TextEncoder().encode(s)).toString(16);
const log = (l: string) => { console.log(l); mkdirSync('bench/results', { recursive: true }); writeFileSync('bench/results/m4-linux.log', l + '\n', { flag: 'a' }); };

test('Linux boots on the reference and on the GPU, same console', { skip: !haveImage() && 'no build/guest/Image', timeout: 3_600_000 }, async () => {
  // Reference.
  const m = linuxMachine(readFileSync(IMAGE));
  let ref = '';
  const t0 = performance.now();
  while (!ref.includes(PROMPT) && m.s[S.HALT] === 0) { m.run(1_000_000); ref += new TextDecoder().decode(drainTx(m.io)); }
  const refMs = performance.now() - t0;
  const refInstret = m.s[S.INSTRET_LO] + m.s[S.INSTRET_HI] * 2 ** 32;
  assert.ok(ref.includes(PROMPT), 'no prompt on the reference:\n' + ref.slice(-2000));
  const refText = untilPrompt(ref);
  log(`${new Date().toISOString()} ref boot: ${refInstret} instructions to prompt+, ${(refMs / 1000).toFixed(1)} s, ${(refInstret / refMs / 1e3).toFixed(1)} MIPS, console ${hashText(refText)}`);

  // GPU.
  const { browser, page } = await openPage({ quiet: true });
  try {
    const gpu = await page.evaluate(async ({ PROMPT }) => {
      const { getDevice } = await import('/gpu/device.ts');
      const { GpuMachines } = await import('/gpu/machines.ts');
      const { Runner, instret, cycles } = await import('/gpu/runner.ts');
      const { linuxMachine } = await import('/ref/boot.ts');
      const device = await getDevice();
      const image = new Uint8Array(await (await fetch('/build/guest/Image')).arrayBuffer());
      const runner = await Runner.create(await GpuMachines.load(device, [linuxMachine(image)]));
      let out = '';
      runner.onOutput = (_m: number, b: Uint8Array) => { out += new TextDecoder().decode(b); };
      const t0 = performance.now();
      while (!out.includes(PROMPT) && runner.st[60] === 0 && performance.now() - t0 < 3_000_000) await runner.frame();
      return { out, ms: performance.now() - t0, instret: instret(runner.st), cycles: cycles(runner.st) };
    }, { PROMPT });
    const gpuText = untilPrompt(gpu.out);
    log(`${new Date().toISOString()} gpu boot: ${gpu.instret} instructions, ${(gpu.ms / 1000).toFixed(1)} s wall, ${(gpu.instret / gpu.ms / 1e3).toFixed(2)} MIPS, guest time ${(gpu.cycles / 1e7).toFixed(2)} s, console ${hashText(gpuText)} (RTX 4050 Laptop, Chromium headless)`);
    writeFileSync('bench/results/boot-console.txt', gpuText);
    assert.equal(gpuText, refText);
  } finally {
    await browser.close();
  }
});
