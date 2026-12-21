// The differential harness must catch a planted GPU bug and point at the guilty instruction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './browser.ts';

test('harness catches a planted MULHU bug', async () => {
  const { browser, page } = await openPage();
  try {
    const r = await page.evaluate(async () => {
      const { getDevice } = await import('/gpu/device.ts');
      const { diffRun } = await import('/gpu/diff.ts');
      const { randomProgram } = await import('/ref/randprog.ts');
      const device = await getDevice();
      const refs = Array.from({ length: 64 }, (_, i) => randomProgram(1 + i));
      // Planted bug: MULHU is off by one when rs1 is 0xffffffff.
      const patch = (w: string) => w.replace('case 3u: { v = mulhu(a, b); }', 'case 3u: { v = mulhu(a, b) + select(0u, 1u, a == 0xffffffffu); }');
      return diffRun(device, refs, { chunk: 5000, chunks: 20, patch });
    });
    console.log(r.mismatch);
    assert.ok(r.mismatch, 'planted bug not detected');
    assert.match(r.mismatch!, /mulhu /, 'the trace should end at a mulhu');
  } finally {
    await browser.close();
  }
});
