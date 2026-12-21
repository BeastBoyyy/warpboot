// M6 with Linux: 1,024 machines cloned from one booted snapshot each run `hello` concurrently on the GPU and
// must all print the right answer. Needs build/guest/booted.snap (npm run fetch-guest, or
// `node bench/linux-wall.ts snap`); skipped without it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, appendFileSync } from 'node:fs';
import { openApp } from './browser.ts';

const N = Number(process.env.WALL ?? 1024);
test(`${N} Linux machines run hello concurrently`, { skip: !existsSync('build/guest/booted.snap') && 'no build/guest/booted.snap' }, async () => {
  const { page, close } = await openApp(`?wall=${N}&snapshot=./booted.snap`);
  try {
    await page.waitForFunction(() => (window as any).warpboot?.runner, null, { timeout: 120_000 });
    // Through the page's own UI: focus the terminal, F2 = type to all machines, type the command.
    await page.locator('.xterm').click();
    await page.keyboard.press('F2');
    await page.waitForFunction(() => /typing to ALL/.test(document.querySelector('.wallinfo')!.textContent!), null, { timeout: 10_000 });
    await page.keyboard.type('hello\n', { delay: 20 });
    const t0 = Date.now();
    const done = await (await page.waitForFunction((n) => {
      const w = (window as any).warpboot; let d = 0;
      for (let m = 0; m < n; m++) if (w.outputs[m]?.includes('2262 primes below 20000, sum 21171191')) d++;
      return d === n ? d : false;
    }, N, { timeout: 600_000, polling: 500 })).jsonValue();
    const line = `${new Date().toISOString()} m6-wall-linux machines=${N} correct=${done} seconds=${((Date.now() - t0) / 1000).toFixed(1)} pool_pages=${await page.evaluate(() => (window as any).warpboot.allocated())}`;
    console.log(line); appendFileSync('bench/results/m6-wall-linux.log', line + '\n');
    assert.equal(done, N);
  } finally { await close(); }
});
