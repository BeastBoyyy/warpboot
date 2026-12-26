// Differential harness: the same machines run on the GPU and on the reference interpreter in lockstep.
// Every `chunk` steps the full state, IO rings and a RAM hash are compared; on a mismatch the first
// diverging step is found by bisection (GPU re-run from the last matching checkpoint) and reported with
// the disassembly of the instructions leading to it.
import { GpuMachines, type Core } from './machines.ts';
import { Machine, FETCH } from '../ref/machine.ts';
import { S, F_RVC, IO, IO_WORDS, MAP, TX_BYTES, RX_BYTES } from '../ref/layout.ts';
import { ramHash } from '../ref/hash.ts';
import { disasm } from '../ref/disasm.ts';

export interface DiffOptions {
  chunk: number; chunks: number; rxEvery?: number; onChunk?: (done: number, steps: number) => void; patch?: (wgsl: string) => string; cow?: boolean; core?: Core;
  rx?: (chunk: number, machine: number) => number;   // byte to type after this chunk (-1: none); overrides rxEvery
  onTx?: (machine: number, bytes: Uint8Array) => void; // console output (reference side) after each chunk
}
export interface DiffResult { machines: number; steps: number; chunks: number; mismatch?: string; ms: number }

const NAMES = Object.fromEntries(Object.entries(S).map(([k, v]) => [v, k]));
const name = (i: number) => (i < 32 ? `x${i}` : NAMES[i] ?? `word${i}`);
const h = (v: number) => '0x' + (v >>> 0).toString(16).padStart(8, '0');

interface Snap { s: Uint32Array; ram: Uint32Array; io: Uint32Array }
const snap = (m: Machine): Snap => ({ s: m.s.slice(), ram: m.ram.slice(), io: m.io.slice() });
function restore(sn: Snap): Machine {
  const m = new Machine(sn.ram.byteLength);
  m.s.set(sn.s); m.ram.set(sn.ram); m.io.set(sn.io);
  return m;
}

function upload(g: GpuMachines, i: number, m: Machine) { g.writeState(i, m.s); g.writeIo(i, m.io); }

function txBytes(m: Machine): Uint8Array {
  const n = (m.io[IO.TX_HEAD] - m.io[IO.TX_TAIL]) >>> 0, out = new Uint8Array(n);
  for (let k = 0; k < n; k++) { const p = (m.io[IO.TX_TAIL] + k) & (TX_BYTES - 1); out[k] = (m.io[IO.DATA + (p >>> 2)] >>> ((p & 3) * 8)) & 0xff; }
  return out;
}

/** Host-side IO between chunks, applied identically to both sides: drain TX, sometimes feed one RX byte. */
function hostIo(m: Machine, feed: number) {
  m.io[IO.TX_TAIL] = m.io[IO.TX_HEAD];
  if (feed >= 0 && ((m.io[IO.RX_HEAD] - m.io[IO.RX_TAIL]) >>> 0) < RX_BYTES) {
    const k = m.io[IO.RX_HEAD] & (RX_BYTES - 1), i = IO.DATA + TX_BYTES / 4 + (k >>> 2), sh = (k & 3) * 8;
    m.io[i] = (m.io[i] & ~(0xff << sh)) | ((feed & 0xff) << sh);
    m.io[IO.RX_HEAD] = m.io[IO.RX_HEAD] + 1;
  }
}

function compare(m: Machine, gs: Uint32Array, gio: Uint32Array, gramHash: number): string[] {
  const out: string[] = [];
  for (let k = 0; k < S.WORDS; k++) if (m.s[k] !== gs[k]) out.push(`${name(k)}: ref ${h(m.s[k])} gpu ${h(gs[k])}`);
  for (let k = 0; k < IO_WORDS; k++) if (m.io[k] !== gio[k]) { out.push(`io[${k}]: ref ${h(m.io[k])} gpu ${h(gio[k])}`); break; }
  const rh = ramHash(m.ram);
  if (rh !== gramHash) out.push(`RAM hash: ref ${h(rh)} gpu ${h(gramHash)}`);
  return out;
}

export async function diffRun(device: GPUDevice, refs: Machine[], opt: DiffOptions): Promise<DiffResult> {
  const t0 = performance.now();
  const n = refs.length, words = refs[0].ram.length;
  const g = await GpuMachines.load(device, refs, { core: opt.core, patch: opt.patch, cow: opt.cow, poolPages: opt.cow ? n * (words / 1024) : 0 });
  let steps = 0;
  for (let c = 0; c < opt.chunks; c++) {
    const before = refs.map(snap);
    g.run(opt.chunk);
    for (const m of refs) steps += m.run(opt.chunk);
    const [gs, gio, gh] = [await g.readState(), await g.readIo(), await g.ramHashes(words)];
    for (let i = 0; i < n; i++) {
      const d = compare(refs[i], gs.subarray(i * S.WORDS, (i + 1) * S.WORDS), gio.subarray(i * IO_WORDS, (i + 1) * IO_WORDS), gh[i]);
      if (d.length) {
        const report = await locate(device, before[i], opt.chunk, i, words, opt);
        return { machines: n, steps, chunks: c + 1, ms: performance.now() - t0, mismatch: `machine ${i}, chunk ${c} (steps ${c * opt.chunk}..${(c + 1) * opt.chunk})\n${report}` };
      }
    }
    refs.forEach((m, i) => {
      if (opt.onTx) opt.onTx(i, txBytes(m));
      const feed = opt.rx ? opt.rx(c, i) : opt.rxEvery && (c * n + i) % opt.rxEvery === 0 ? (c * 31 + i * 7) & 0xff : -1;
      hostIo(m, feed); upload(g, i, m);
    });
    opt.onChunk?.(c + 1, steps);
  }
  return { machines: n, steps, chunks: opt.chunks, ms: performance.now() - t0 };
}

/** Bisect the first diverging step of one machine from a matching checkpoint, then explain it. */
async function locate(device: GPUDevice, cp: Snap, chunk: number, index: number, words: number, opt: DiffOptions): Promise<string> {
  const g = await GpuMachines.create(device, 1, words, { core: opt.core, patch: opt.patch, rvc: !!(cp.s[S.FLAGS] & F_RVC), poolPages: opt.cow ? words / 1024 : 0, pmapWords: words / 1024 });
  const at = async (k: number) => {
    const m = restore(cp);
    m.s[S.RAM_BASE] = 0; m.s[S.IO_BASE] = 0; m.s[S.PMAP_BASE] = opt.cow ? 0 : 0xffffffff;
    upload(g, 0, m); g.writeRam(0, m.ram);
    g.device.queue.writeBuffer(g.pmap, 0, new Uint32Array(words / 1024));
    g.device.queue.writeBuffer(g.alloc, 0, new Uint32Array(4));
    g.run(k);
    m.run(k);
    return { m, diff: compare(m, await g.readState(), await g.readIo(), (await g.ramHashes(words))[0]) };
  };
  let lo = 0, hi = chunk;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if ((await at(mid)).diff.length) hi = mid; else lo = mid;
  }
  const { diff } = await at(hi);
  // Trace the last instructions on the reference, up to and including the diverging step.
  const m = restore(cp);
  const trace: string[] = [];
  for (let k = 0; k < hi; k++) {
    const pc = m.s[S.PC];
    if (k >= hi - 16) {
      const pa = m.translate(pc, FETCH);
      const off = (pa - MAP.RAM) >>> 0;
      const inst = off < m.s[S.RAM_SIZE] ? m.ram[off >>> 2] : 0;
      trace.push(`  ${h(pc)}  ${h(inst)}  ${disasm(inst, pc)}  [priv ${m.s[S.PRIV]}]`);
    }
    m.run(1);
  }
  return `first divergence at step ${hi} of the chunk (machine ${index})\n${diff.join('\n')}\nlast instructions (reference):\n${trace.join('\n')}`;
}
