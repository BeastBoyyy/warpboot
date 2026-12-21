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

test('harness catches a stale-TLB bug (store snoop removed)', async () => {
  const { browser, page } = await openPage();
  try {
    const r = await page.evaluate(async () => {
      const { getDevice } = await import('/gpu/device.ts');
      const { diffRun } = await import('/gpu/diff.ts');
      const { randomProgram } = await import('/ref/randprog.ts');
      const device = await getDevice();
      const refs = Array.from({ length: 256 }, (_, i) => randomProgram(1 + i, 3000, { paging: true }));
      // Planted bug: stores to page-table pages no longer drop cached translations.
      const patch = (w: string) => w.replace('if (pg == TLB[k].p1 || pg == TLB[k].p0) { TLB[k].lvl = 2u; FC_PAGE = NONE; }', '');
      return diffRun(device, refs, { chunk: 10000, chunks: 20, patch });
    });
    console.log(r.mismatch);
    assert.ok(r.mismatch, 'planted bug not detected');
  } finally {
    await browser.close();
  }
});

test('harness catches a stale fetch-cache bug (not dropped on mret/sret)', async () => {
  const { browser, page } = await openPage({ quiet: true });
  try {
    const r = await page.evaluate(async () => {
      const { getDevice } = await import('/gpu/device.ts');
      const { diffRun } = await import('/gpu/diff.ts');
      const { randomProgram } = await import('/ref/randprog.ts');
      const device = await getDevice();
      const refs = Array.from({ length: 256 }, (_, i) => randomProgram(1 + i, 3000, { paging: true }));
      // Planted bug: privilege changes by xRET keep the cached fetch page (its U/S permission check is skipped).
      const patch = (w: string) => w.replace('s_PRIV = mpp; FC_PAGE = NONE;', 's_PRIV = mpp;').replace('s_PRIV = spp; FC_PAGE = NONE;', 's_PRIV = spp;');
      return diffRun(device, refs, { chunk: 10000, chunks: 20, patch });
    });
    console.log(r.mismatch);
    assert.ok(r.mismatch, 'planted bug not detected');
  } finally {
    await browser.close();
  }
});
