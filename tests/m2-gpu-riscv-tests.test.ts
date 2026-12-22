// M2 exit check (part 1): every riscv-test passes on the WGSL core, all tests as parallel machines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './browser.ts';
import { testElfs, TEST_DIR } from './riscv-tests.ts';

for (const core of ['general', 'campaign'] as const) test(`riscv-tests pass on the GPU, ${core} core`, async () => {
  const names = testElfs();
  const { browser, page } = await openPage();
  try {
    const r = await page.evaluate(async ({ names, dir, core }) => {
      const { getDevice } = await import('/gpu/device.ts');
      const { runTestsOnGpu } = await import('/gpu/testrun.ts');
      const device = await getDevice();
      const elfs = await Promise.all(names.map(async (n: string) => new Uint8Array(await (await fetch(`/${dir}/${n}`)).arrayBuffer())));
      const t0 = performance.now();
      const res = await runTestsOnGpu(device, elfs, 20000, 100, core);
      return { ...res, ms: performance.now() - t0 };
    }, { names, dir: TEST_DIR, core });
    const failed = names.map((n, i) => ({ n, h: r.halt[i], pc: r.pc[i] })).filter((x) => x.h !== 1);
    console.log(`${names.length - failed.length}/${names.length} passed on GPU in ${r.ms.toFixed(0)} ms`);
    for (const f of failed) console.log(`  FAIL ${f.n}: ${f.h === 0 ? `no result, pc=0x${f.pc.toString(16)}` : `test #${f.h >>> 1}`}`);
    assert.equal(failed.length, 0);
  } finally {
    await browser.close();
  }
});
