// The differential harness must catch planted bugs, in both GPU cores, and point at the guilty instruction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './browser.ts';

interface Bug { what: string; paging: boolean; machines: number; chunk: number; seen?: RegExp; edits: Record<'general' | 'campaign', [string, string][]> }
const BUGS: Bug[] = [
  { what: 'MULHU off by one when rs1 is 0xffffffff', paging: false, machines: 64, chunk: 5000, seen: /mulhu /, edits: {
    general: [['case 3u: { v = mulhu(a, b); }', 'case 3u: { v = mulhu(a, b) + select(0u, 1u, a == 0xffffffffu); }']],
    campaign: [['v = mulhu(a, b) - ', 'v = mulhu(a, b) + select(0u, 1u, f3 == 3u && a == 0xffffffffu) - ']] } },
  { what: 'stale TLB: stores to page tables no longer drop cached translations', paging: true, machines: 256, chunk: 10000, edits: {
    general: [['if (pg == TLB[k].p1 || pg == TLB[k].p0) { TLB[k].lvl = 2u; FC_PAGE = NONE; }', '']],
    campaign: [['if ((PTF[(pg >> 5u) & 15u] & (1u << (pg & 31u))) != 0u) { tlb_flush(); }', '']] } },
  { what: 'stale fetch translation after mret and sret', paging: true, machines: 256, chunk: 10000, edits: {
    general: [['s_PRIV = mpp; FC_PAGE = NONE;', 's_PRIV = mpp;'], ['s_PRIV = spp; FC_PAGE = NONE;', 's_PRIV = spp;']],
    campaign: [['s_PRIV = mpp; LL_DIRTY = true; set_ctx();', 's_PRIV = mpp;'], ['s_PRIV = spp; LL_DIRTY = true; set_ctx();', 's_PRIV = spp;']] } },
];

for (const core of ['general', 'campaign'] as const) for (const bug of BUGS) test(`planted bug is caught, ${core} core: ${bug.what}`, async () => {
  const { browser, page } = await openPage({ quiet: true });
  try {
    const mismatch = await page.evaluate(async ({ core, machines, chunk, paging, edits }) => {
      const { getDevice } = await import('/gpu/device.ts');
      const { diffRun } = await import('/gpu/diff.ts');
      const { randomProgram } = await import('/ref/randprog.ts');
      const patch = (w: string) => edits.reduce((s, [from, to]) => { if (!s.includes(from)) throw new Error(`does not apply: ${from}`); return s.replace(from, to); }, w);
      const refs = Array.from({ length: machines }, (_, i) => randomProgram(1 + i, 3000, { paging }));
      return (await diffRun(await getDevice(), refs, { chunk, chunks: 20, patch, core })).mismatch;
    }, { core, machines: bug.machines, chunk: bug.chunk, paging: bug.paging, edits: bug.edits[core] });
    console.log(mismatch?.split('\n').slice(0, 3).join('\n'));
    assert.ok(mismatch, 'planted bug not detected');
    if (bug.seen) assert.match(mismatch, bug.seen, 'the trace should end at the guilty instruction');
  } finally {
    await browser.close();
  }
});
