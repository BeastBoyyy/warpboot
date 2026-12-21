// M5 exit check: the real page boots Linux on the GPU; a script types commands and checks their output,
// including a long line typed in one go (no dropped characters).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { openApp } from './browser.ts';
import { PROMPT, haveImage } from './linux.ts';

test('interactive shell on the GPU', { skip: !haveImage() && 'no build/guest/Image', timeout: 3_600_000 }, async () => {
  const { page, close } = await openApp('');
  const out = () => page.evaluate(() => (window as any).warpboot.output as string);
  const run = async (cmd: string, expect: RegExp, timeout = 600_000) => {
    const before = (await out()).length;
    await page.keyboard.type(cmd + '\n', { delay: 5 });
    await page.waitForFunction(({ before, src }) => {
      const o: string = (window as any).warpboot.output.slice(before);
      return new RegExp(src).test(o) && /\$ $/.test(o.trimEnd() + ' ');
    }, { before, src: expect.source }, { timeout, polling: 500 });
    const o = (await out()).slice(before);
    console.log(o.trim());
    assert.match(o, expect);
    return o;
  };
  try {
    await page.waitForFunction((p) => (window as any).warpboot?.output?.includes(p), PROMPT, { timeout: 3_000_000, polling: 1000 });
    await page.locator('.xterm').click();
    await run('uname -a', /Linux warpboot .* riscv32/);
    await run('ls /', /bin[\s\S]*proc[\s\S]*usr/);
    await run('cat /proc/cpuinfo', /isa\s*:\s*rv32ima/);
    await run('hello', /hello from C on WarpBoot: 2262 primes below 20000, sum 21171191/);
    const long = Array.from({ length: 40 }, (_, i) => `w${i}x${(i * 7919) % 1000}`).join('-');
    const o = await run(`echo ${long} | wc -c`, new RegExp(`\\b${long.length + 1}\\b`));
    mkdirSync('bench/results', { recursive: true });
    writeFileSync('bench/results/m5-interactive.log', `${new Date().toISOString()} uname/ls/cpuinfo/hello ok; ${long.length}-char line typed, wc -c ${o.trim().split('\n').at(-2)}\n`, { flag: 'a' });
    await page.screenshot({ path: 'docs/media/shell.png' });
  } finally {
    await close();
  }
});
