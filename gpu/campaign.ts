// Fault-injection campaign on the GPU: thousands of copies of one run of a whole machine, each with one bit
// flipped, all moving through time together. Every machine is at the same step as the golden run, so machines
// whose control flow the fault did not change execute the same instruction at the same moment, which is what a
// GPU needs. New machines join from the golden checkpoint before their fault; machines that have become identical
// to the golden run leave (determinism: the rest of their run is known). Outcomes are the ones native/ computes.
import src from './campaign.wgsl?raw';
import { S, IO, IO_WORDS, TX_BYTES } from '../ref/layout.ts';
import { GpuMachines, compile } from './machines.ts';

export const VANISHED = 0, SAME_OUTPUT = 1, DIFF_OUTPUT = 2, LIMIT = 3, STUCK = 4, IDLE = 5, LOOP = 6;
/** A slice is asleep when guest time ran this many times faster than steps (WFI jumps to the next timer tick). */
const IDLE_FACTOR = 25;
const OOM = 0x4f4f4d, SHUTDOWN = 0x5555, HALT_LOOP = 0x4c4f4f50, NONE = 0xffffffff;

/** Golden run written by `warpboot-native record`. */
export interface Golden { c: number; total: number; pages: number; k: number; states: Uint32Array; pmaps: Uint32Array; io: Uint32Array; pool: Uint32Array; base: Uint32Array }
export function parseGolden(w: Uint32Array): Golden {
  if (w[0] !== 0x31474257) throw new Error('not a golden run file');
  const [, pages, c, k, total, np] = w;
  let o = 6;
  const take = (n: number) => w.subarray(o, o += n);
  return { c, total, pages, k, states: take(k * S.WORDS), pmaps: take(k * pages), io: take(IO_WORDS), pool: take(np * 1024), base: take(pages * 1024) };
}

/** step, target (0..31 register, 32 pc, 64+n RAM word n), xor mask */
export type Fault = [step: number, target: number, mask: number];
export interface Outcome { cls: number; step: number; hash: number; out: string }
/** One slice: machines running, how many left the golden control flow, pages in use, steps done, time. */
export interface Slice { sweep: number; at: number; active: number; strayed: number; ownPages: number; steps: number; ms: number }

export interface CampaignOptions {
  capacity: number;          // machine slots
  poolPages: number;         // golden pages + private pages
  limit: number;             // steps after which a machine counts as hung (multiple of the checkpoint interval)
  early?: boolean;           // stop machines that converged with the golden run (default true)
  order?: 'sorted' | 'compact';  // sorted: machines off the golden path are grouped apart, by pc (default)
  offload?: (ids: number[]) => void;  // give machines that left the golden control flow (or found no room) to the CPU
  ready?: () => Promise<Fault[]>;  // called when everything is compiled and uploaded; returns the faults to run
  log?: number;              // print progress every `log` slices
}

export async function runCampaign(device: GPUDevice, g: Golden, faults: Fault[], o: CampaignOptions): Promise<{ outcomes: Outcome[]; slices: Slice[]; seconds: number; sweeps: number; steps: number }> {
  const np = g.pool.length / 1024, early = o.early ?? true, last = g.k - 1;
  const m = await GpuMachines.create(device, o.capacity, g.base.length, { poolPages: o.poolPages, pmapWords: o.capacity * g.pages, campaign: { sharedPages: np } });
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
  const read = device.createBuffer({ size: o.capacity * 32, usage: Us.MAP_READ | Us.COPY_DST });
  const TXROW = TX_BYTES + 16;
  const uni = device.createBuffer({ size: 48, usage: Us.UNIFORM | Us.COPY_DST });
  const code = `const IO_WORDS: u32 = ${IO_WORDS}u;\n` + src;
  const [join, check] = await Promise.all([compile(device, code, 'join'), compile(device, code, 'check')]);
  if (o.log) console.log('campaign: shaders compiled');
  const all = [m.state, m.ram, m.io, uni, m.pmap, m.alloc, m.order, gold, res];
  const bindOf = (p: GPUComputePipeline, use: number[]) => device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: use.map((binding) => ({ binding, resource: { buffer: all[binding] } })) });
  const joinBind = bindOf(join, [0, 2, 3, 4, 6, 7]), checkBind = bindOf(check, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const pass = (p: GPUComputePipeline, b: GPUBindGroup, n: number, k: number, steps: number, end: number, after?: (e: GPUCommandEncoder) => void) => {
    device.queue.writeBuffer(uni, 0, new Uint32Array([n, k, g.pages, g.k, g.base.length, np, steps, end, o.capacity, o.offload ? 1 : 0, IDLE_FACTOR * g.c]));
    const enc = device.createCommandEncoder(), ps = enc.beginComputePass();
    ps.setPipeline(p); ps.setBindGroup(0, b); ps.dispatchWorkgroups(n); ps.end();
    after?.(enc);
    device.queue.submit([enc.finish()]);
  };

  if (o.ready) { await device.queue.onSubmittedWorkDone(); faults = await o.ready(); }
  const outcomes: Outcome[] = new Array(faults.length);
  const slices: Slice[] = [];
  let todo = faults.map((_, i) => i).sort((a, b) => faults[a][0] - faults[b][0]);
  const t0 = performance.now();
  let sweeps = 0, totalSteps = 0;
  while (todo.length) {
    if (++sweeps > 50) throw new Error('campaign does not fit: too many sweeps');
    const again: number[] = [];                       // no slot or no page left: next sweep
    let next = 0, k = Math.floor(faults[todo[0]][0] / g.c);
    let active: { slot: number; id: number; pc: number }[] = [];
    const slots = Array.from({ length: o.capacity }, (_, i) => o.capacity - 1 - i);
    while (active.length || next < todo.length) {
      if (!active.length) k = Math.max(k, Math.floor(faults[todo[next]][0] / g.c));
      const t = performance.now(), start = k * g.c, joins: number[] = [], pc = k <= last ? g.states[k * S.WORDS + S.PC] : NONE;
      for (; next < todo.length && faults[todo[next]][0] < start + g.c; next++) {
        const id = todo[next], slot = slots.pop();
        if (slot === undefined) { again.push(id); continue; }
        joins.push(slot, ...faults[id]);
        active.push({ slot, id, pc });
      }
      if (joins.length) {
        device.queue.writeBuffer(m.order, o.capacity * 4, new Uint32Array(joins));
        pass(join, joinBind, joins.length / 4, k, start, 0);
      }
      if (o.order !== 'compact') active.sort((a, b) => (a.pc === pc ? 0 : 1) - (b.pc === pc ? 0 : 1) || a.pc - b.pc);
      const n = active.length;
      device.queue.writeBuffer(m.order, 0, new Uint32Array(active.map((a) => a.slot)));
      m.run(g.c, 1, n);
      k++;
      const end = start + g.c;
      pass(check, checkBind, n, early && k <= last ? k : NONE, end, end >= o.limit ? 1 : 0, (e) => e.copyBufferToBuffer(res, 0, read, 0, n * 32));
      await read.mapAsync(GPUMapMode.READ, 0, n * 32);
      const r = new Uint32Array(read.getMappedRange(0, n * 32).slice(0));
      read.unmap();
      const goldPc = k <= last ? g.states[k * S.WORDS + S.PC] : NONE;
      const keep: typeof active = [], text: { id: number; slot: number; len: number }[] = [];
      const off: number[] = [];
      let steps = 0, strayed = 0, ownPages = 0;
      active.forEach((a, i) => {
        const [flags, pages, halt, did, apc, hash, txh, own] = r.subarray(i * 8, i * 8 + 8);
        steps += did - start; ownPages += own;
        if (!(flags & 4)) {
          if (flags === 0 && pages === 0) { outcomes[a.id] = { cls: VANISHED, step: did, hash, out: '' }; slots.push(a.slot); return; }
          if (apc !== goldPc) strayed++;
          a.pc = apc; keep.push(a);
          return;
        }
        slots.push(a.slot);
        if (flags & 16) { off.push(a.id); return; }
        if (halt === OOM) { again.push(a.id); return; }
        const cls = halt === SHUTDOWN ? (flags & 2 ? DIFF_OUTPUT : SAME_OUTPUT) : halt === HALT_LOOP ? LOOP : halt || did !== end ? STUCK : flags & 8 ? IDLE : LIMIT;
        outcomes[a.id] = { cls, step: did, hash, out: '' };
        if (cls !== SAME_OUTPUT) text.push({ id: a.id, slot: a.slot, len: Math.min(txh, TX_BYTES) });
      });
      if (o.offload) { off.push(...again.splice(0)); if (off.length) o.offload(off); }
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
      totalSteps += steps;
      if (o.log && slices.length % o.log === 0) console.log(`campaign: ${((performance.now() - t0) / 1000).toFixed(1)}s sweep ${sweeps} step ${end} active ${n} kept ${keep.length} strayed ${strayed} own pages ${ownPages} slice ${(performance.now() - t).toFixed(0)}ms`);
      slices.push({ sweep: sweeps, at: start, active: n, strayed, ownPages, steps, ms: performance.now() - t });
      active = keep;
    }
    todo = again.sort((a, b) => faults[a][0] - faults[b][0]);
  }
  const seconds = (performance.now() - t0) / 1000;
  for (const b of [...all, read]) b.destroy();
  return { outcomes, slices, seconds, sweeps, steps: totalSteps };
}
