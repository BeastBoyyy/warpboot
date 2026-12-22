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
      const patch = (w: string) => w.replace('v = mulhu(a, b) - ', 'v = mulhu(a, b) + select(0u, 1u, f3 == 3u && a == 0xffffffffu) - ');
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
      const patch = (w: string) => w.replace('if ((PTF[(pg >> 5u) & 15u] & (1u << (pg & 31u))) != 0u) { tlb_flush(); }', '');
      return diffRun(device, refs, { chunk: 10000, chunks: 20, patch });
    });
    console.log(r.mismatch);
    assert.ok(r.mismatch, 'planted bug not detected');
  } finally {
    await browser.close();
  }
});

test('harness catches a stale privilege context (TLB tag not updated on mret/sret)', async () => {
  const { browser, page } = await openPage({ quiet: true });
  try {
    const r = await page.evaluate(async () => {
      const { getDevice } = await import('/gpu/device.ts');
      const { diffRun } = await import('/gpu/diff.ts');
      const { randomProgram } = await import('/ref/randprog.ts');
      const device = await getDevice();
      const refs = Array.from({ length: 256 }, (_, i) => randomProgram(1 + i, 3000, { paging: true }));
      // Planted bug: TLB tags keep the old privilege after xRET, so permission checks are skipped.
      const patch = (w: string) => w.replace('s_PRIV = mpp; LL_DIRTY = true; set_ctx();', 's_PRIV = mpp;').replace('s_PRIV = spp; LL_DIRTY = true; set_ctx();', 's_PRIV = spp;');
      return diffRun(device, refs, { chunk: 10000, chunks: 20, patch });
    });
    console.log(r.mismatch);
    assert.ok(r.mismatch, 'planted bug not detected');
  } finally {
    await browser.close();
  }
});
