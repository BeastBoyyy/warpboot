// machines.bin for native/ (little-endian u32 words): "WBM1", count, ramWords, then per machine state, IO, RAM.
import type { Machine } from './machine.ts';
import { S, IO_WORDS } from './layout.ts';

export function machineFile(ms: Pick<Machine, 's' | 'io' | 'ram'>[]): Uint8Array {
  const words = ms[0].ram.length, size = S.WORDS + IO_WORDS + words;
  const w = new Uint32Array(3 + ms.length * size);
  w.set([0x314d4257, ms.length, words]);
  ms.forEach((m, i) => { const o = 3 + i * size; w.set(m.s, o); w.set(m.io, o + S.WORDS); w.set(m.ram, o + S.WORDS + IO_WORDS); });
  return new Uint8Array(w.buffer);
}
