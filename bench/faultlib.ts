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

export interface GpuResult { outcomes: Outcome[]; slices: Slice[]; seconds: number; sweeps: number; steps: number }
/** Runs the campaign in the page. `ids`: only these faults; `offload`: strays go to window.offload (hybridCampaign). */
export async function gpuCampaign(page: Page, name: string, faults: Fault[], o: Omit<CampaignOptions, 'poolPages' | 'offload'> & { poolPages?: number; offload?: boolean }): Promise<GpuResult> {
  return page.evaluate(async ([name, faults, o]) => {
    const { getDevice } = await import('/gpu/device.ts' as string);
    const { runCampaign, parseGolden } = await import('/gpu/campaign.ts' as string);
    const device: GPUDevice = await getDevice();
    const parts: ArrayBuffer[] = [];
    for (let from = 0, last = 1; last; from += last) { last = parts[parts.push(await (await fetch(`/build/native/${name}.gold?from=${from}`)).arrayBuffer()) - 1].byteLength; }
    const g = parseGolden(new Uint32Array(await new Blob(parts).arrayBuffer()));
    const poolPages = o.poolPages ?? Math.floor((Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize) - g.base.byteLength) / 4096);
    const w = window as any;
    try { return await runCampaign(device, g, faults, { ...o, poolPages, offload: o.offload ? (ids: number[]) => void w.offload(ids) : undefined, ready: w.gpuReady }); } finally { device.destroy(); }
  }, [name, faults, o] as const);
}

/** The faults that are still on the golden control flow (but not equal to the golden run) at their next checkpoint. */
export async function scout(name: string, faults: Fault[], limit: number): Promise<Set<number>> {
  const f = `build/native/${name}.s.faults`;
  writeFileSync(f, new Uint8Array(new Uint32Array(faults.flat()).buffer));
  const p = spawn(NATIVE, ['serve', `build/native/${name}.gold`, f, `${f}.out`, String(limit), '16'], { stdio: ['pipe', 'pipe', 'inherit'] });
  p.stdin.write('go\n');
  for await (const line of createInterface({ input: p.stdout })) if (line.startsWith('latent')) { p.kill(); return new Set(line.split(' ').slice(1).map(Number)); }
  throw new Error('scout failed');
}

/**
 * CPU + GPU: the CPU scouts every fault up to the next checkpoint and runs whatever leaves the golden control flow;
 * the GPU carries the latent faults, which still execute the golden instruction stream on wrong data. Machines are
 * handed over by fault number only and re-run from their checkpoint (runs are deterministic).
 */
export async function hybridCampaign(page: Page, name: string, faults: Fault[], o: { capacity: number; limit: number; threads?: number; log?: number }): Promise<{ outcomes: Outcome[]; seconds: number; scoutSeconds: number; gpuSeconds: number; latent: number; offloaded: number; gpuSteps: number; cpuSteps: number; slices: Slice[]; latentIds: Set<number> }> {
  const f = `build/native/${name}.h.faults`, out = `build/native/${name}.h.out`;
  writeFileSync(f, new Uint8Array(new Uint32Array(faults.flat()).buffer));
  const p = spawn(NATIVE, ['serve', `build/native/${name}.gold`, f, out, String(o.limit), String(o.threads ?? 16)], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  await lines.next(); // ready
  let latent: number[] = [], offloaded = 0, t0 = 0, scoutSeconds = 0;
  await page.exposeFunction('offload', (ids: number[]) => { offloaded += ids.length; p.stdin.write(ids.map((i) => latent[i]).join(' ') + '\n'); });
  // Shaders are compiled and the golden run is on the GPU: start the clock, scout, and hand over the latent faults.
  await page.exposeFunction('gpuReady', async () => {
    t0 = performance.now();
    p.stdin.write('go\n');
    latent = (await lines.next()).value!.split(' ').slice(1).map(Number);
    scoutSeconds = (performance.now() - t0) / 1000;
    return latent.map((i) => faults[i]);
  });
  const g = await gpuCampaign(page, name, [], { capacity: o.capacity, limit: o.limit, offload: true, log: o.log });
  const gpuSeconds = (performance.now() - t0) / 1000;
  p.stdin.end();
  const cpuSteps = Number(/steps=(\d+)/.exec((await lines.next()).value!)![1]);
  const seconds = (performance.now() - t0) / 1000;
  const outcomes: Outcome[] = readOutcomes(out, true);
  g.outcomes.forEach((x, i) => { if (x) outcomes[latent[i]] = x; });
  return { outcomes, seconds, scoutSeconds, gpuSeconds, latent: latent.length, offloaded, gpuSteps: g.steps, cpuSteps, slices: g.slices, latentIds: new Set(latent) };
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
