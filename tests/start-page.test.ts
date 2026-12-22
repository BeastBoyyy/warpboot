// The first page: with no parameters Linux is resumed from the released snapshot, ?boot boots it, and without a usable
// snapshot the page boots too. The links in the header lead to pages that know they are the current one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { openApp } from './browser.ts';
import { haveImage } from './linux.ts';

const skip = !(haveImage() && existsSync('build/guest/booted.snap')) && 'no build/guest/Image or booted.snap';
const waitOut = (page: Page, s: string) => page.waitForFunction((s) => (window as any).warpboot?.output?.includes(s), s, { timeout: 60_000, polling: 100 });
const output = (page: Page) => page.evaluate(() => (window as any).warpboot.output as string);

test('start page resumes Linux; ?boot and a missing snapshot boot it', { skip, timeout: 240_000 }, async () => {
  const { page, close } = await openApp('');
  try {
    await waitOut(page, 'root@warpboot');
    await page.locator('.xterm').click();
    await page.keyboard.type('echo $((6*7))x\n');
    await waitOut(page, '42x');
    assert.doesNotMatch(await output(page), /Linux version/);
    await page.getByText('Watch it boot').click();
    await waitOut(page, 'Linux version');
    await page.route('**/booted.snap', (r) => r.fulfill({ body: 'not a snapshot' }));
    await page.getByText('Skip the boot').click();
    await waitOut(page, 'Linux version');
    assert.ok(await page.locator('#boot').isHidden());
  } finally {
    await close();
  }
});

test('header links', { skip, timeout: 120_000 }, async () => {
  const { page, close } = await openApp('');
  try {
    const names = await page.locator('nav a').allInnerTexts();
    assert.equal(names.length, 4);
    for (const n of names) {
      await page.locator('nav a', { hasText: new RegExp(`^${n}$`) }).click();
      await page.waitForFunction((n) => document.querySelector('nav a[aria-current]')?.textContent === n, n, { timeout: 30_000 });
    }
  } finally {
    await close();
  }
});
