// The DTB writer produces a structurally valid FDT (header fields, token stream, strings).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDtb, machineDt } from '../ref/dtb.ts';

test('DTB header and token stream are well formed', () => {
  const b = buildDtb(machineDt(64 << 20, 'console=ttyS0'));
  const dv = new DataView(b.buffer);
  assert.equal(dv.getUint32(0), 0xd00dfeed);
  assert.equal(dv.getUint32(4), b.length);
  assert.equal(dv.getUint32(20), 17);
  const structOff = dv.getUint32(8), stringsOff = dv.getUint32(12), structSize = dv.getUint32(36);
  assert.equal(structOff + structSize, stringsOff);
  assert.equal(dv.getUint32(structOff), 1);                     // FDT_BEGIN_NODE (root)
  assert.equal(dv.getUint32(stringsOff - 4), 9);                // FDT_END
  const strings = new TextDecoder().decode(b.subarray(stringsOff));
  for (const k of ['bootargs', 'riscv,isa', 'interrupts-extended', 'timebase-frequency', 'mmu-type']) assert.ok(strings.includes(k), k);
  let depth = 0, p = structOff;                                 // walk tokens: nesting must balance
  while (true) {
    const t = dv.getUint32(p); p += 4;
    if (t === 1) { depth++; while (b[p]) p++; p = (p + 4) & ~3; }
    else if (t === 2) depth--;
    else if (t === 3) { const len = dv.getUint32(p); p += 8 + ((len + 3) & ~3); }
    else if (t === 9) break;
    else assert.fail(`bad token ${t}`);
  }
  assert.equal(depth, 0);
});
