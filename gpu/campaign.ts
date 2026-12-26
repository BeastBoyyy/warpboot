// Fault-injection campaign on the GPU: thousands of copies of one run of a whole machine, each with one bit
// flipped. Machines start at the golden checkpoint before their fault and run in slices of the checkpoint interval.
// After each slice, machines that have become identical to the golden run leave (determinism: the rest of their run is
// known), finished ones are collected, and new ones take their slots. Before the next slice the machines are sorted by
// position: most faulty machines still execute the golden instruction stream, so neighbours run the same instruction
// at the same moment, which is what a GPU needs. Outcomes are the ones native/ computes.
import src from './campaign.wgsl?raw';
import { S, IO, IO_WORDS, TX_BYTES } from '../ref/layout.ts';
import type { Golden } from '../ref/golden.ts';
import type { Outcome } from '../ref/outcome.ts';
import { GpuMachines, compile } from './machines.ts';
import type { Translation } from './translate.ts';

export type { Golden, Outcome };

export const VANISHED = 0, SAME_OUTPUT = 1, DIFF_OUTPUT = 2, LIMIT = 3, STUCK = 4, IDLE = 5, LOOP = 6;
/** A slice is asleep when guest time ran this many times faster than steps (WFI jumps to the next timer tick). */
const IDLE_FACTOR = 25;
const OOM = 0x4f4f4d, SHUTDOWN = 0x5555, HALT_LOOP = 0x4c4f4f50;

/** Reads a golden run file (`warpboot-native record`). */
export function parseGolden(w: Uint32Array): Golden {
  if (w[0] !== 0x31474257) throw new Error('not a golden run file');
  const [, pages, c, k, total, np] = w;
  let o = 6;
  const take = (n: number) => w.subarray(o, o += n);
  return { c, total, pages, k, states: take(k * S.WORDS), pmaps: take(k * pages), io: take(IO_WORDS), pool: take(np * 1024), base: take(pages * 1024) };
}

/** step, target (0..31 register, 32 pc, 64+n RAM word n), xor mask */
export type Fault = [step: number, target: number, mask: number];
/** Private pages one machine needs from checkpoint k to the end of the run: the most pages the golden run changes in one
 *  slice (a machine copies every page it writes; copies equal to the golden page go back at the next checkpoint). */
function pagesNeeded(g: Golden): number[] {
  const need = new Array<number>(g.k + 1).fill(38);
  for (let k = g.k - 2; k >= 0; k--) {
    let changed = 0;
    for (let p = 0; p < g.pages; p++) if (g.pmaps[k * g.pages + p] !== g.pmaps[(k + 1) * g.pages + p]) changed++;
    need[k] = Math.max(need[k + 1], changed + 6);
  }
  return need;
}
/** One slice: machines running, how many are off the golden control flow, private pages, steps done, time. */
export interface Slice { active: number; strayed: number; ownPages: number; steps: number; ms: number }
/** Where faults come from: called before every slice with the free slots, the faults decided since the last call and the
 *  ones that came back undecided (out of pages, or evicted). Returns the next faults and faults to forget; `end` = nothing left to do. */
export type Source = (free: number, decided: number[], back: number[]) => Promise<{ next: { id: number; fault: Fault }[]; drop: number[]; end: boolean }>;

export interface CampaignOptions {
  capacity: number;          // machine slots
  poolPages: number;         // golden pages + private pages
  limit: number;             // steps after which a machine counts as hung (multiple of the checkpoint interval)
  early?: boolean;           // stop machines that converged with the golden run (default true)
  order?: 'sorted' | 'arrival';  // which machines share a warp (default: sorted by position)
  evict?: boolean;           // machines that left the golden control flow leave the GPU; the source gets them back (default false)
  hot?: Translation;         // translated code (gpu/translate.ts); needs `evict`
  source?: Source;           // default: the given faults, longest runs first
  ready?: () => Promise<void>;   // called when everything is compiled and uploaded
  /** After every slice: the machines still running, the outcomes so far (sparse, by fault), the slice. */
  onSlice?: (running: readonly { id: number; stray: boolean }[], outcomes: readonly Outcome[], slice: Slice) => void;
  log?: number;              // print progress every `log` slices
}

/** The whole fault list for one GPU, earliest faults (= longest runs) first. */
function listSource(faults: Fault[]): Source {
  const todo = faults.map((fault, id) => ({ id, fault })).sort((a, b) => b.fault[0] - a.fault[0]);
  let left = faults.length;
  return async (free, decided, back) => {
    left -= decided.length;
    for (const id of back) todo.unshift({ id, fault: faults[id] });
    return { next: free > 0 ? todo.splice(-free).reverse() : [], drop: [], end: left === 0 };
  };
}

export async function runCampaign(device: GPUDevice, g: Golden, faults: Fault[], o: CampaignOptions): Promise<{ outcomes: Outcome[]; slices: Slice[]; seconds: number; steps: number }> {
  const np = g.pool.length / 1024, early = o.early ?? true, last = g.k - 1;
  const m = await GpuMachines.create(device, o.capacity, g.base.length, { poolPages: o.poolPages, pmapWords: o.capacity * g.pages, campaign: { sharedPages: np }, hot: o.hot });
  if (o.hot && !o.evict) throw new Error('translated code stops machines that stray: evict them');
  const Us = GPUBufferUsage;
  m.writeRam(0, g.base); m.writeRam(g.base.length, g.pool);
  const free = o.poolPages - np;
  const ring = new Uint32Array(4 + free);
  ring.set([0, free, free]); for (let i = 0; i < free; i++) ring[4 + i] = np + i;
  device.queue.writeBuffer(m.alloc, 0, ring);
  const gold = device.createBuffer({ size: (g.states.length + g.pmaps.length + IO_WORDS) * 4, usage: Us.STORAGE | Us.COPY_DST });
  let at = 0;
  for (const part of [g.states, g.pmaps, g.io]) { device.queue.writeBuffer(gold, at, part as Uint32Array<ArrayBuffer>); at += part.byteLength; }
  const res = device.createBuffer({ size: o.capacity * 32, usage: Us.STORAGE | Us.COPY_SRC });
  const read = device.createBuffer({ size: o.capacity * 32 + 8, usage: Us.MAP_READ | Us.COPY_DST });
  const TXROW = TX_BYTES + 16;
  const uni = device.createBuffer({ size: 48, usage: Us.UNIFORM | Us.COPY_DST });
  const code = `const IO_WORDS: u32 = ${IO_WORDS}u;\n` + src;
  const [join, check] = await Promise.all([compile(device, code, 'join'), compile(device, code, 'check')]);
  if (o.log) console.log('campaign: shaders compiled');
  const all = [m.state, m.ram, m.io, uni, m.pmap, m.alloc, m.order, gold, res];
  const bindOf = (p: GPUComputePipeline, use: number[]) => device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: use.map((binding) => ({ binding, resource: { buffer: all[binding] } })) });
  const joinBind = bindOf(join, [0, 2, 3, 4, 6, 7]), checkBind = bindOf(check, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  device.queue.writeBuffer(uni, 4, new Uint32Array([g.c, g.pages, g.k, g.base.length, np, o.limit, early ? 1 : 0, o.capacity, IDLE_FACTOR * g.c, o.evict ? 1 : 0]));
  const pass = (p: GPUComputePipeline, b: GPUBindGroup, n: number, after?: (e: GPUCommandEncoder) => void) => {
    const enc = device.createCommandEncoder(), ps = enc.beginComputePass();
    ps.setPipeline(p); ps.setBindGroup(0, b); ps.dispatchWorkgroups(n); ps.end();
    after?.(enc);
    device.queue.submit([enc.finish()]);
  };

  const need = pagesNeeded(g);
  await device.queue.onSubmittedWorkDone();
  await o.ready?.();
  const source = o.source ?? listSource(faults);
  const outcomes: Outcome[] = [], slices: Slice[] = [];
  let active: { slot: number; id: number; pc: number; k: number; stray: boolean }[] = [];
  let decided: number[] = [], back: number[] = [], totalSteps = 0;
  const slots = Array.from({ length: o.capacity }, (_, i) => o.capacity - 1 - i), t0 = performance.now();
  for (;;) {
    const t = performance.now();
    // Let no more machines in than there are pages for, or many would fail together.
    const each = need[active.length ? active.reduce((a, x) => Math.min(a, x.k), g.k) : 0];
    const room = Math.max(0, Math.min(slots.length, Math.floor(free * 0.95 / each) - active.length));
    const s = await source(room, decided, back);
    decided = []; back = [];
    if (s.end) break;
    if (s.drop.length) { const d = new Set(s.drop); active = active.filter((a) => !d.has(a.id)); }  // only at the end: slots are not reused
    if (s.next.length) {
      const joins: number[] = [];
      for (const { id, fault } of s.next) {
        const slot = slots.pop()!, k = Math.floor(fault[0] / g.c);
        joins.push(slot, ...fault);
        active.push({ slot, id, k, pc: g.states[k * S.WORDS + S.PC], stray: false });
      }
      device.queue.writeBuffer(m.order, o.capacity * 4, new Uint32Array(joins));
      pass(join, joinBind, s.next.length);
    }
    const n = active.length;
    if (!n) { await new Promise((r) => setTimeout(r, 1)); continue; }
    if (o.order !== 'arrival') active.sort((a, b) => Number(a.stray) - Number(b.stray) || (a.stray ? a.pc - b.pc || a.k - b.k : a.k - b.k));
    device.queue.writeBuffer(m.order, 0, new Uint32Array(active.map((a) => a.slot)));
    m.run(g.c, 1, n);
    pass(check, checkBind, n, (e) => { e.copyBufferToBuffer(m.alloc, 0, read, 0, 8); e.copyBufferToBuffer(res, 0, read, 8, n * 32); });
    await read.mapAsync(GPUMapMode.READ, 0, 8 + n * 32);
    const r = new Uint32Array(read.getMappedRange(0, 8 + n * 32).slice(0));
    read.unmap();
    const keep: typeof active = [], text: { id: number; slot: number; len: number }[] = [];
    let steps = 0, strayed = 0, ownPages = 0;
    active.forEach((a, i) => {
      const [flags, pages, halt, did, pc, hash, txh, own] = r.subarray(2 + i * 8, 10 + i * 8);
      steps += did - a.k * g.c; ownPages += own;
      if (!(flags & 4)) {
        if (flags === 0 && pages === 0) { outcomes[a.id] = { cls: VANISHED, step: did, hash, out: '' }; decided.push(a.id); slots.push(a.slot); return; }
        a.k++; a.pc = pc;
        a.stray = a.k > last || pc !== g.states[a.k * S.WORDS + S.PC];
        if (a.stray) strayed++;
        keep.push(a);
        return;
      }
      slots.push(a.slot);
      if (flags & 16) strayed++;
      if (halt === OOM || flags & 16) { back.push(a.id); return; }
      const cls = halt === SHUTDOWN ? (flags & 2 ? DIFF_OUTPUT : SAME_OUTPUT) : halt === HALT_LOOP ? LOOP : halt || (did % g.c) !== 0 ? STUCK : flags & 8 ? IDLE : LIMIT;
      outcomes[a.id] = { cls, step: did, hash, out: '' };
      decided.push(a.id);
      if (cls !== SAME_OUTPUT) text.push({ id: a.id, slot: a.slot, len: Math.min(txh, TX_BYTES) });
    });
    if (text.length) { // console output of the machines that ended differently
      const buf = device.createBuffer({ size: text.length * TXROW, usage: Us.MAP_READ | Us.COPY_DST });
      const enc = device.createCommandEncoder();
      text.forEach((x, i) => enc.copyBufferToBuffer(m.io, x.slot * IO_WORDS * 4, buf, i * TXROW, TXROW));
      device.queue.submit([enc.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      const b = new Uint8Array(buf.getMappedRange());
      text.forEach((x, i) => { outcomes[x.id].out = String.fromCharCode(...b.subarray(i * TXROW + IO.DATA * 4, i * TXROW + IO.DATA * 4 + x.len)); });
      buf.destroy();
    }
    active = keep;
    totalSteps += steps;
    slices.push({ active: n, strayed, ownPages, steps, ms: performance.now() - t });
    o.onSlice?.(active, outcomes, slices[slices.length - 1]);
    if (o.log && slices.length % o.log === 0) console.log(`campaign: ${((performance.now() - t0) / 1000).toFixed(1)}s slice ${slices.length} machines ${n} strayed ${strayed} own pages ${ownPages} ${(performance.now() - t).toFixed(0)}ms ${(steps / (performance.now() - t) / 1e3).toFixed(0)} M steps/s`);
  }
  const seconds = (performance.now() - t0) / 1000;
  for (const b of [...all, read]) b.destroy();
  return { outcomes, slices, seconds, steps: totalSteps };
}
