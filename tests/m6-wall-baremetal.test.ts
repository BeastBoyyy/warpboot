// The wall page runs 1,024 bare-metal machines (warpmark, shared copy-on-write image) and every one of them
// prints at least one result line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './browser.ts';

test('wall: 1024 warpmark machines all print', { timeout: 300_000 }, async () => {
  const { page, close } = await openApp('?wall=1024&elf=./warpmark-loop.elf&ram=1&poolPages=32768');
  try {
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.waitForFunction(() => {
      const o = (window as any).warpboot?.outputs as string[] | undefined;
      if (!o) return false;
      let k = 0; for (let m = 0; m < 1024; m++) if (o[m]?.includes('checksum')) k++;
      return k === 1024;
    }, null, { timeout: 240_000, polling: 1000 });
    const lines = await page.evaluate(() => (window as any).warpboot.outputs.slice(0, 3).map((s: string) => s.split('\n')[0]));
    console.log(lines.join('\n'));
    await page.waitForTimeout(1500);
    await page.screenshot({ path: 'docs/media/wall-baremetal-1024.png' });
    const info = await page.locator('.wallinfo').innerText();
    console.log(info);
    assert.match(info, /1024 machines/);
  } finally {
    await close();
  }
});
