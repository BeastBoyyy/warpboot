// The page's snapshot controls: save while running, keep typing, restore, and the machine is back where it
// was (the line counter of the rsh monitor rewinds).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './browser.ts';
import { S } from '../ref/layout.ts';

test('page: save snapshot, restore, machine rewinds', { timeout: 120_000 }, async () => {
  const { page, close } = await openApp('?elf=./rsh.elf&ram=1');
  const waitOut = (s: string) => page.waitForFunction((s) => (window as any).warpboot?.output?.includes(s), s, { timeout: 60_000, polling: 100 });
  try {
    await waitOut('rsh ready');
    await page.locator('.xterm').click();
    await page.keyboard.type('abc\n');
    await waitOut('line 1 ');
    const snap = await page.evaluate(async () => Array.from(await (window as any).warpboot.snapshot()) as number[]);
    await page.keyboard.type('def\n');
    await waitOut('line 2 ');
    await page.evaluate(async (s) => (window as any).warpboot.restore(new Uint8Array(s)), snap);
    await page.keyboard.type('ghi\n');
    await waitOut('ghi');
    await page.waitForFunction(() => (window as any).warpboot.output.split('[snapshot restored]')[1]?.includes('line 2 '), null, { timeout: 60_000 });
    const after = await page.evaluate(() => (window as any).warpboot.output.split('[snapshot restored]')[1] as string);
    console.log(`snapshot ${snap.length} bytes; after restore: ${after.trim().replace(/\r?\n/g, ' | ')}`);
    assert.match(after, /ghi[\s\S]*line 2 hash/);
    assert.ok(await page.locator('#save').isVisible());
  } finally {
    await close();
  }
});

test('page: a second save during a save does not stop the machine', { timeout: 120_000 }, async () => {
  const { page, close } = await openApp('?elf=./rsh.elf&ram=1');
  const waitOut = (s: string) => page.waitForFunction((s) => (window as any).warpboot?.output?.includes(s), s, { timeout: 20_000, polling: 100 });
  try {
    await waitOut('rsh ready');
    await page.locator('.xterm').click();
    const sizes = await page.evaluate(() => {
      const { snapshot } = (window as any).warpboot, late = new Promise((_, no) => setTimeout(() => no(new Error('the saves did not finish')), 20_000));
      return Promise.race([Promise.all([snapshot(), snapshot()]).then((s) => s.map((x: Uint8Array) => x.length)), late]);
    }) as number[];
    assert.ok(sizes.every((n) => n > 0));
    await page.keyboard.type('abc\n');
    await waitOut('line 1 ');
  } finally {
    await close();
  }
});

test('page: a snapshot restored after the machine halted runs', { timeout: 120_000 }, async () => {
  const { page, close } = await openApp('?elf=./rsh.elf&ram=1');
  try {
    await page.waitForFunction(() => (window as any).warpboot?.output?.includes('rsh ready'), null, { timeout: 20_000 });
    const snap = await page.evaluate(async () => Array.from(await (window as any).warpboot.snapshot()) as number[]);
    // rsh never ends, so halt it from outside.
    await page.evaluate((halt) => { const { g } = (window as any).warpboot.runner; g.device.queue.writeBuffer(g.state, halt * 4, new Uint32Array([1])); }, S.HALT);
    const status = (s: string) => page.waitForFunction((s) => document.getElementById('status')!.textContent!.includes(s), s, { timeout: 20_000 });
    await status('machine halted');
    await page.evaluate(async (s) => (window as any).warpboot.restore(new Uint8Array(s)), snap);
    await page.locator('.xterm').click();
    await page.keyboard.type('abc\n');
    await page.waitForFunction(() => (window as any).warpboot.output.split('[snapshot restored]')[1]?.includes('line 1 '), null, { timeout: 20_000 });
    await status('one machine');
  } finally {
    await close();
  }
});
