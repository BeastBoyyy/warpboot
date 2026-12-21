// The page's snapshot controls: save while running, keep typing, restore, and the machine is back where it
// was (the line counter of the rsh monitor rewinds).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './browser.ts';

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
