// The fault lab page: boots Linux, records a golden run in the page and runs a campaign; the counts must add up, and
// the same seed must give the same outcomes again (everything is deterministic).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { openApp } from './browser.ts';

test('fault lab runs a campaign in the page', { timeout: 300_000, skip: !existsSync('build/guest/Image') && 'needs build/guest/Image' }, async () => {
  const run = async () => {
    const { page, close } = await openApp('faults.html?n=256&seed=3');
    try {
      await page.waitForFunction(() => (window as any).faultLab?.done || document.querySelector('#status.bad'), null, { timeout: 240_000 });
      assert.equal(await page.locator('#status.bad').count(), 0, await page.locator('#status').innerText());
      await page.locator('#cells i').nth(5).click();
      assert.match(await page.locator('#detail').innerText(), /Computer 5\nFlip: bit \d+ of \w+/);
      return await page.evaluate(() => (window as any).faultLab.counts as Record<string, number>);
    } finally { await close(); }
  };
  const a = await run();
  console.log(JSON.stringify(a));
  assert.equal(Object.values(a).reduce((x, y) => x + y, 0), 256);
  assert.equal(a.waiting + a.latent + a.strayed, 0);
  assert.ok(a.vanished > 50);
  assert.deepEqual(await run(), a);
});
