// The agent swarm page: every computer ends with a verdict, a right script passes all its cases, a wrong one does not, and
// the terminal goes into a computer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { openApp } from './browser.ts';

const skip = !(existsSync('build/guest/Image') && existsSync('build/guest/booted.snap')) && 'no build/guest/Image or booted.snap';
test('agents compete in Linux computers on the GPU', { timeout: 300_000, skip }, async () => {
  const { page, close } = await openApp('swarm.html?n=64');
  const idle = () => page.waitForFunction(() => !(window as any).swarm.busy || document.querySelector('#status.bad'), null, { timeout: 120_000, polling: 200 });
  try {
    for (let r = 0; r < 4; r++) {
      await idle();
      assert.equal(await page.locator('#status.bad').count(), 0, await page.locator('#status').innerText());
      await page.locator('#go').click();
    }
    // Typing into a computer during its test changes nothing. Dee's computers are 24 to 31.
    await page.waitForFunction(() => (window as any).swarm.computers()[24].look === 'run');
    await page.locator('#agents i').nth(24).click();
    await page.keyboard.type('x\n');
    await idle();
    const rounds = await page.evaluate(() => (window as any).swarm.results) as Record<string, Record<string, number>>[];
    console.log(rounds.map((r) => Object.entries(r).map(([a, n]) => `${a} ${n.pass}/${n.fail}/${n.stuck}`).join(', ')).join('\n'));
    assert.equal(rounds.length, 4);
    for (const r of rounds) for (const n of Object.values(r)) assert.equal(n.pass + n.fail + n.stuck, 8);
    for (const a of ['Cy', 'Dee']) assert.equal(rounds[3][a].pass, 8);
    for (const a of Object.keys(rounds[0])) assert.ok(rounds[0][a].pass < 8, a);
    assert.equal(await page.locator('section.winner').count(), 1);
    await page.locator('#agents i').nth(0).click();
    await page.keyboard.type('echo in$((6*7))side\n');
    await page.waitForFunction(() => (window as any).swarm.computers()[0].out.includes('in42side'), null, { timeout: 30_000 });
  } finally { await close(); }
});
