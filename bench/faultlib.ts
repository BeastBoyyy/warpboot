// Shared by the fault-injection benches and tests: fault lists, the native campaign, the GPU campaign in a page.
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import type { Fault, Outcome, Slice, CampaignOptions } from '../gpu/campaign.ts';
import { NATIVE } from './workloads.ts';

export function rng(seed: number): () => number { // mulberry32, 0 <= x < 1
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function goldenHead(name: string): { c: number; total: number; k: number; pages: number; pool: number } {
  const w = new Uint32Array(readFileSync(`build/native/${name}.gold`).buffer, 0, 6);
  return { pages: w[1], c: w[2], k: w[3], total: w[4], pool: w[5] };
}
/** `n` single bit flips, uniform over steps, x1..x31 + pc, and bits. */
export function registerFaults(n: number, total: number, seed: number): Fault[] {
  const r = rng(seed);
  return Array.from({ length: n }, () => [Math.floor(r() * total), 1 + Math.floor(r() * 32), (1 << Math.floor(r() * 32)) >>> 0]);
}

export interface NativeOutcome extends Outcome { priv: number; pc: number }
/** `n` single bit flips, uniform over steps and over all of the machine's RAM. */
export function memoryFaults(n: number, h: { total: number; pages: number }, seed: number): Fault[] {
  const r = rng(seed);
  return Array.from({ length: n }, () => [Math.floor(r() * h.total), 64 + Math.floor(r() * h.pages * 1024), (1 << Math.floor(r() * 32)) >>> 0]);
}
/** Exact def/use pruning. `run`: the faults whose bits are read, moved to the step of that read; `from`: their index. */
export function prune(name: string, faults: Fault[]): { overwritten: number; unread: number; run: Fault[]; from: number[]; how: number[]; priv: number[]; seconds: number } {
  const f = `build/native/${name}.p.faults`, out = `build/native/${name}.p.out`;
  writeFileSync(f, new Uint8Array(new Uint32Array(faults.flat()).buffer));
  const line = execFileSync(NATIVE, ['prune', `build/native/${name}.gold`, f, out], { encoding: 'utf8' });
  const w = new Uint32Array(new Uint8Array(readFileSync(out)).buffer), run: Fault[] = [], from: number[] = [], how: number[] = [], priv: number[] = [];
  let overwritten = 0, unread = 0;
  faults.forEach((x, i) => { how.push(w[i * 3]); priv.push(w[i * 3 + 2]); if (how[i] === 2) { run.push([w[i * 3 + 1], x[1], x[2]]); from.push(i); } else if (how[i] === 1) unread++; else overwritten++; });
  return { overwritten, unread, run, from, how, priv, seconds: Number(/seconds=([\d.]+)/.exec(line)![1]) };
}
function readOutcomes(file: string, withId = false): NativeOutcome[] {
  const b = readFileSync(file), w = new Uint32Array(b.buffer, b.byteOffset, b.length / 4), outcomes: NativeOutcome[] = [];
  for (let o = 0, n = 0; o < w.length; n++) {
    const id = withId ? w[o++] : n, len = w[o + 5];
    outcomes[id] = { cls: w[o], step: w[o + 1], hash: w[o + 2], priv: w[o + 3], pc: w[o + 4], out: b.toString('latin1', (o + 6) * 4, (o + 6) * 4 + len) };
    o += 6 + Math.ceil(len / 4);
  }
  return outcomes;
}
export function nativeCampaign(name: string, faults: Fault[], limit: number, threads = 16, early = true): { outcomes: NativeOutcome[]; line: string; seconds: number; steps: number } {
  const f = `build/native/${name}.${threads}.faults`, out = `build/native/${name}.${threads}.out`;
  writeFileSync(f, new Uint8Array(new Uint32Array(faults.flat()).buffer));
  const line = execFileSync(NATIVE, ['campaign', `build/native/${name}.gold`, f, out, String(limit), String(threads), ...(early ? [] : ['noearly'])], { encoding: 'utf8' }).trim();
  return { outcomes: readOutcomes(out), line, seconds: Number(/seconds=([\d.]+)/.exec(line)![1]), steps: Number(/steps=(\d+)/.exec(line)![1]) };
}

export interface GpuResult { outcomes: Outcome[]; slices: Slice[]; seconds: number; steps: number }
/** Runs a campaign on the GPU, in the page. `shared`: faults come from window.gpuSource (hybridCampaign). */
export async function gpuCampaign(page: Page, name: string, faults: Fault[], o: Omit<CampaignOptions, 'poolPages' | 'source' | 'ready'> & { poolPages?: number; shared?: boolean }): Promise<GpuResult> {
  return page.evaluate(async ([name, faults, o]) => {
    const { getDevice } = await import('/gpu/device.ts' as string);
    const { runCampaign, parseGolden } = await import('/gpu/campaign.ts' as string);
    const device: GPUDevice = await getDevice();
    const parts: ArrayBuffer[] = [];
    for (let from = 0, last = 1; last; from += last) { last = parts[parts.push(await (await fetch(`/build/native/${name}.gold?from=${from}`)).arrayBuffer()) - 1].byteLength; }
    const g = parseGolden(new Uint32Array(await new Blob(parts).arrayBuffer()));
    const poolPages = o.poolPages ?? Math.floor((Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize) - g.base.byteLength) / 4096);
    const w = window as any;
    try { return await runCampaign(device, g, faults, { ...o, poolPages, source: o.shared ? w.gpuSource : undefined, ready: o.shared ? w.gpuReady : undefined }); } finally { device.destroy(); }
  }, [name, faults, o] as const);
}

/**
 * CPU + GPU on one list of faults, sorted by the step of the fault: the GPU takes the longest runs from the front, the
 * CPU threads the shortest from the back. When the list is empty the CPU also starts runs the GPU still has, and
 * whoever finishes a fault first decides it (both compute the same outcome).
 */
export async function hybridCampaign(page: Page, name: string, faults: Fault[], o: { capacity: number; limit: number; threads?: number; log?: number; order?: CampaignOptions['order']; evict?: boolean }): Promise<{ outcomes: Outcome[]; seconds: number; gpuFaults: number; cpuFaults: number; gpuSteps: number; cpuSteps: number; slices: Slice[] }> {
  const f = `build/native/${name}.h.faults`, out = `build/native/${name}.h.out`, threads = o.threads ?? 16;
  writeFileSync(f, new Uint8Array(new Uint32Array(faults.flat()).buffer));
  const p = spawn(NATIVE, ['serve', `build/native/${name}.gold`, f, out, String(o.limit), String(threads)], { stdio: ['pipe', 'pipe', 'inherit'] });
  const list = faults.map((_, i) => i).sort((a, b) => faults[a][0] - faults[b][0]), extra: number[] = [];
  const by = new Uint8Array(faults.length);          // 0 undecided, 1 GPU, 2 CPU
  const onGpu = new Set<number>(), onCpu = new Set<number>();
  let head = 0, tail = list.length, left = faults.length, drop: number[] = [], t0 = 0, seconds = 0, finish: () => void, cpuDone: (s: string) => void;
  const isDone = new Promise<void>((r) => { finish = r; }), summary = new Promise<string>((r) => { cpuDone = r; });
  const decide = (id: number, who: number) => { if (by[id]) return; by[id] = who; if (--left === 0) { seconds = (performance.now() - t0) / 1000; finish(); } };
  const feedCpu = () => {
    const ids: number[] = [];
    while (onCpu.size < threads * 3) {
      let id = extra.pop() ?? (head < tail ? list[--tail] : undefined);
      if (id === undefined) for (const c of onGpu) if (!onCpu.has(c) && !by[c]) { id = c; break; }
      if (id === undefined) break;
      onCpu.add(id); ids.push(id);
    }
    if (ids.length) p.stdin.write(ids.join(' ') + '\n');
  };
  const ready = new Promise<void>((r) => createInterface({ input: p.stdout }).on('line', (l) => {
    if (l === 'ready') r();
    else if (l.startsWith('done')) cpuDone(l);
    else { const id = Number(l.slice(2)); onCpu.delete(id); if (onGpu.delete(id)) drop.push(id); decide(id, 2); if (left) feedCpu(); }
  }));
  await page.exposeFunction('gpuReady', async () => { await ready; t0 = performance.now(); feedCpu(); });
  await page.exposeFunction('gpuSource', (free: number, decided: number[], back: number[]) => {
    for (const id of decided) { onGpu.delete(id); decide(id, 1); }
    for (const id of back) if (onGpu.delete(id) && !by[id] && !onCpu.has(id)) extra.push(id);
    const next: { id: number; fault: Fault }[] = [];
    while (next.length < free && head < tail) { const id = list[head++]; onGpu.add(id); next.push({ id, fault: faults[id] }); }
    if (left) feedCpu();
    const r = { next, drop, end: left === 0 };
    drop = [];
    return r;
  });
  const [g] = await Promise.all([gpuCampaign(page, name, [], { capacity: o.capacity, limit: o.limit, shared: true, log: o.log, order: o.order, evict: o.evict ?? true }), isDone]);
  p.stdin.end();
  const cpuSteps = Number(/steps=(\d+)/.exec(await summary)![1]);
  const outcomes: Outcome[] = readOutcomes(out, true);
  g.outcomes.forEach((x, i) => { if (x && by[i] === 1) outcomes[i] = x; });
  return { outcomes, seconds, gpuFaults: by.filter((x) => x === 1).length, cpuFaults: by.filter((x) => x === 2).length, gpuSteps: g.steps, cpuSteps, slices: g.slices };
}

/** Every outcome (class, step, output, final state) of two campaigns over the same faults must agree. */
export function mismatches(a: Outcome[], b: Outcome[]): number[] {
  const bad: number[] = [];
  a.forEach((x, i) => { const y = b[i]; if (x.cls !== y.cls || x.step !== y.step || x.out !== y.out || (x.cls !== 0 && x.hash !== y.hash)) bad.push(i); });
  return bad;
}

/**
 * What the fault did, seen from outside the machine:
 *   vanished  the machine became identical to the golden run
 *   masked    output identical, internal state differed to the end
 *   sdc       ran to the end, no error reported, wrong output (silent data corruption)
 *   crash     the program was killed or reported an error
 *   kernel    the kernel reported a bug (oops, BUG, panic)
 *   hang      no end within twice the golden run, a proven endless trap loop, or asleep for good
 */
export type Category = 'vanished' | 'masked' | 'sdc' | 'crash' | 'kernel' | 'hang';
export function category(o: Outcome): Category {
  if (o.cls === 0) return 'vanished';
  if (o.cls === 1) return 'masked';
  if (/Oops|BUG|Kernel panic|Unable to handle|Internal error|end trace|WARNING:|INFO: |Bad page/.test(o.out)) return 'kernel';
  const failed = /Segmentation fault|Illegal instruction|Bus error|Aborted|Trace\/breakpoint|Killed|not found|error|can't|exit [1-9]|result WRONG|Terminated/i.test(o.out);
  if (failed) return 'crash';
  if (o.cls === 2) return 'sdc';
  return 'hang';
}
