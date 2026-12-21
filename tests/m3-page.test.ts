// M3 exit check, page side: the real page (Vite, xterm.js) runs the bare-metal hello on the GPU and the
// text appears in the terminal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openApp } from './browser.ts';

test('page terminal shows bare-metal output', { timeout: 120_000 }, async () => {
  const { page, close } = await openApp('?elf=./hello.elf');
  try {
    await page.waitForFunction(() => (window as any).warpboot?.output?.includes('Hello from RISC-V on a GPU'), null, { timeout: 60_000 });
    const screen = await page.locator('.xterm-rows').innerText();
    assert.match(screen, /Hello from RISC-V on a GPU/);
  } finally {
    await close();
  }
});
