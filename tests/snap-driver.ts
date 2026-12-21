// Runs inside the test page: boot a guest with a fixed per-frame budget, snapshot it, and replay an input
// script (bytes typed at given frame numbers). Everything is a pure function of (image, budget, script), so
// two pages that run the same script must end with identical consoles, state words and RAM hashes.
import { getDevice } from '/gpu/device.ts';
import { GpuMachines } from '/gpu/machines.ts';
import { Runner } from '/gpu/runner.ts';
import { snapshotGpu, restoreGpu } from '/gpu/snapshot.ts';
import { linuxMachine, testMachine } from '/ref/boot.ts';
import { fnvWords } from '/ref/hash.ts';
import { S } from '/ref/layout.ts';

export interface Guest { url: string; kind: 'elf' | 'linux'; ramMiB: number; budget: number }
export type Script = [frame: number, text: string][];
export interface Result { console: string; consoleHash: string; state: number[]; ramHash: string; frames: number }

async function template(g: Guest) {
  const bytes = new Uint8Array(await (await fetch(g.url)).arrayBuffer());
  return g.kind === 'elf' ? testMachine(bytes, g.ramMiB << 20) : linuxMachine(bytes, g.ramMiB << 20);
}
const hex = (n: number) => '0x' + n.toString(16).padStart(8, '0');
const textHash = (s: string) => hex(fnvWords(new TextEncoder().encode(s)));

function fixed(r: Runner, g: Guest) { r.autotune = false; r.budget = g.budget; r.dispatches = 1; }

async function play(r: Runner, script: Script, frames: number, until?: string): Promise<Result> {
  let out = '';
  r.onOutput = (_m, b) => { out += new TextDecoder().decode(b); };
  let f = 0;
  for (; f < frames; f++) {
    for (const [at, text] of script) if (at === f) r.type(0, text);
    await r.frame();
    if (until && f >= Math.max(0, ...script.map((s) => s[0])) && out.includes(until)) { f++; break; }
  }
  const ram = await r.g.readMachineRam(0);
  const st = Array.from(r.st.subarray(0, S.WORDS));
  for (const k of [S.RAM_BASE, S.IO_BASE, S.PMAP_BASE]) st[k] = 0; // placement, not machine state
  return { console: out, consoleHash: textHash(out), state: st, ramHash: hex(fnvWords(ram)), frames: f };
}

/** Boot until `prompt` appears, snapshot, then play `script`; with `until`, stop once it appears (frames recorded). */
export async function bootSnapshotPlay(g: Guest, prompt: string, script: Script, maxFrames: number, until: string) {
  const device = await getDevice();
  const t = await template(g);
  const r = await Runner.create(await GpuMachines.load(device, [t]));
  fixed(r, g);
  const boot = await play(r, [], maxFrames, prompt);
  const snap = await snapshotGpu(r.g, 0, t.ram);
  const after = await play(r, script, maxFrames, until);
  return { boot, snapshot: Array.from(snap), after };
}

/** Restore `snapshot` in this (fresh) page and play `script` for exactly `frames` frames. */
export async function restorePlay(g: Guest, snapshot: number[], script: Script, frames: number) {
  const device = await getDevice();
  const t = await template(g);
  const r = await Runner.create(await restoreGpu(device, new Uint8Array(snapshot), t.ram));
  fixed(r, g);
  return play(r, script, frames);
}

/** Fresh boot, no snapshot: play the boot frames, then the script, in one go. */
export async function bootPlay(g: Guest, bootFrames: number, script: Script, frames: number) {
  const device = await getDevice();
  const r = await Runner.create(await GpuMachines.load(device, [await template(g)]));
  fixed(r, g);
  const boot = await play(r, [], bootFrames);
  const after = await play(r, script, frames);
  return { boot, after };
}
