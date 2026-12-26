// A jump cannot reach a pc that is not a multiple of 4, but a bit flip can. Execution then goes on at pc + 4, + 8 ...
// with the word that contains pc. An untaken branch there must not trap. (The GPU core once did; found by comparing a
// fault-injection campaign with the native engine.) Here: random programs whose pc is knocked off by 1 to 3, and
// the old bug planted again to show that this test sees it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './browser.ts';

for (const [core, planted] of [['general', false], ['campaign', false], ['campaign', true]] as const) test(`misaligned pc, ${core} core = reference${planted ? ': planted bug is caught' : ''}`, async () => {
  const { browser, page } = await openPage({ quiet: true });
  try {
    const r = await page.evaluate(async ({ planted, core }) => {
      const { getDevice } = await import('/gpu/device.ts');
      const { diffRun } = await import('/gpu/diff.ts');
      const { randomProgram } = await import('/ref/randprog.ts');
      const { S } = await import('/ref/layout.ts');
      const refs = Array.from({ length: 512 }, (_, i) => { const m = randomProgram(50_000 + i, 3000); m.run(i % 97); m.s[S.PC] = (m.s[S.PC] ^ (1 + i % 3)) >>> 0; return m; });
      const good = '(!jump || (t & unaligned()) == 0u)';
      const patch = planted ? (w: string) => { if (!w.includes(good)) throw new Error('patch does not apply'); return w.replace(good, '(npc & 3u) == 0u'); } : undefined;
      return diffRun(await getDevice(), refs, { chunk: 20, chunks: 20, patch, core });
    }, { planted, core });
    console.log(`${r.steps} steps, ${r.mismatch ?? '0 mismatches'}`.split('\n')[0]);
    if (planted) assert.ok(r.mismatch, 'planted bug not detected'); else assert.ok(!r.mismatch, r.mismatch ?? '');
  } finally {
    await browser.close();
  }
});
