// Shared by the fault-injection benches and tests: fault lists, the native campaign, the GPU campaign in a page.
import { execFileSync } from 'node:child_process';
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
export function nativeCampaign(name: string, faults: Fault[], limit: number, threads = 16, early = true): { outcomes: NativeOutcome[]; line: string; seconds: number; steps: number } {
  const f = `build/native/${name}.${threads}.faults`, out = `build/native/${name}.${threads}.out`;
  writeFileSync(f, new Uint8Array(new Uint32Array(faults.flat()).buffer));
  const line = execFileSync(NATIVE, ['campaign', `build/native/${name}.gold`, f, out, String(limit), String(threads), ...(early ? [] : ['noearly'])], { encoding: 'utf8' }).trim();
  const b = readFileSync(out), w = new Uint32Array(b.buffer, b.byteOffset, b.length / 4), outcomes: NativeOutcome[] = [];
  for (let o = 0; o < w.length;) {
    const len = w[o + 5];
    outcomes.push({ cls: w[o], step: w[o + 1], hash: w[o + 2], priv: w[o + 3], pc: w[o + 4], out: b.toString('latin1', (o + 6) * 4, (o + 6) * 4 + len) });
    o += 6 + Math.ceil(len / 4);
  }
  return { outcomes, line, seconds: Number(/seconds=([\d.]+)/.exec(line)![1]), steps: Number(/steps=(\d+)/.exec(line)![1]) };
}

export async function gpuCampaign(page: Page, name: string, faults: Fault[], o: Omit<CampaignOptions, 'poolPages'> & { poolPages?: number }): Promise<{ outcomes: Outcome[]; slices: Slice[]; seconds: number; sweeps: number; steps: number }> {
  return page.evaluate(async ([name, faults, o]) => {
    const { getDevice } = await import('/gpu/device.ts' as string);
    const { runCampaign, parseGolden } = await import('/gpu/campaign.ts' as string);
    const device: GPUDevice = await getDevice();
    const g = parseGolden(new Uint32Array(await (await fetch(`/build/native/${name}.gold`)).arrayBuffer()));
    const poolPages = o.poolPages ?? Math.floor((Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize) - g.base.byteLength) / 4096);
    try { return await runCampaign(device, g, faults, { ...o, poolPages }); } finally { device.destroy(); }
  }, [name, faults, o] as const);
}

/** Every outcome (class, step, output, final state) of two campaigns over the same faults must agree. */
export function mismatches(a: Outcome[], b: Outcome[]): number[] {
  const bad: number[] = [];
  a.forEach((x, i) => { const y = b[i]; if (x.cls !== y.cls || x.step !== y.step || x.out !== y.out || (x.cls !== 0 && x.hash !== y.hash)) bad.push(i); });
  return bad;
}
