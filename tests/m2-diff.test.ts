// M2 exit check (part 2): 10^8 steps of random programs, GPU vs reference, 0 mismatches.
// DIFF_MACHINES / DIFF_CHUNK / DIFF_CHUNKS override the size (defaults: 1024 x 10k x 10 = 1.02e8 steps).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { openPage } from './browser.ts';

const machines = Number(process.env.DIFF_MACHINES ?? 1024), chunk = Number(process.env.DIFF_CHUNK ?? 10000), chunks = Number(process.env.DIFF_CHUNKS ?? 10);
const seed0 = Number(process.env.DIFF_SEED ?? 1);
const cow = process.env.DIFF_COW === '1';  // copy-on-write RAM on the GPU side
const core: 'general' | 'campaign' = process.env.CORE === 'campaign' ? 'campaign' : 'general';  // which GPU core
const paging = process.env.DIFF_PAGING === '1'; // random programs with live Sv32 page tables
const rvc = process.env.DIFF_RVC === '1';       // with 16-bit instructions

test(`differential, ${core} core: ${machines} random${paging ? ' paging' : ''}${rvc ? ' RVC' : ''} programs x ${chunk * chunks} steps`, { timeout: 3_600_000 }, async () => {
  const { browser, page } = await openPage();
  try {
    const r = await page.evaluate(async ({ machines, chunk, chunks, seed0, cow, paging, core, rvc }) => {
      const { getDevice } = await import('/gpu/device.ts');
      const { diffRun } = await import('/gpu/diff.ts');
      const { randomProgram } = await import('/ref/randprog.ts');
      const device = await getDevice();
      const refs = Array.from({ length: machines }, (_, i) => randomProgram(seed0 + i, 3000, { paging, rvc }));
      return diffRun(device, refs, { chunk, chunks, rxEvery: 7, cow, core, onChunk: (c: number, s: number) => console.log(`chunk ${c}/${chunks}: ${s} steps`) });
    }, { machines, chunk, chunks, seed0, cow, paging, core, rvc });
    const line = `${new Date().toISOString()} random-diff core=${core} cow=${cow} paging=${paging} rvc=${rvc} machines=${r.machines} steps=${r.steps} chunks=${r.chunks} seed0=${seed0} mismatches=${r.mismatch ? 1 : 0} ms=${r.ms.toFixed(0)}`;
    console.log(line);
    mkdirSync('bench/results', { recursive: true });
    writeFileSync('bench/results/diff-random.log', line + '\n' + (r.mismatch ?? '') + '\n', { flag: 'a' });
    if (r.mismatch) console.log(r.mismatch);
    assert.equal(r.mismatch, undefined);
  } finally {
    await browser.close();
  }
});
