// Two interrupts at the same time: both GPU cores take the one that the reference takes (tests/ref-interrupt-order.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './browser.ts';

for (const core of ['general', 'campaign'] as const) test(`interrupt order, ${core} core = reference`, async () => {
  const { browser, page } = await openPage({ quiet: true });
  try {
    const r = await page.evaluate(async (core) => {
      const { getDevice } = await import('/gpu/device.ts');
      const { diffRun } = await import('/gpu/diff.ts');
      const { interruptMachines } = await import('/ref/randprog.ts');
      return diffRun(await getDevice(), interruptMachines(), { chunk: 1, chunks: 4, core });
    }, core);
    assert.ok(!r.mismatch, r.mismatch ?? '');
  } finally {
    await browser.close();
  }
});
