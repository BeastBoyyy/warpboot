// Screenshot of a finished fault lab campaign for the README: node bench/fault-lab-shot.ts [out.png]
import { openApp } from '../tests/browser.ts';
const { page, close } = await openApp('faults.html?n=1024&seed=1');
await page.setViewportSize({ width: 1280, height: 610 });
await page.waitForFunction(() => (window as any).faultLab?.done || document.querySelector('#status.bad'), null, { timeout: 300000 });
await page.locator('#cells i.sdc').first().click();
await page.screenshot({ path: process.argv[2] ?? 'docs/media/fault-lab.png' });
console.log(await page.locator('#status').innerText(), JSON.stringify(await page.evaluate(() => (window as any).faultLab?.counts)));
await close();
