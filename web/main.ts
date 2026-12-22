import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { getDevice, adapterInfo } from '../gpu/device.ts';
import { GpuMachines } from '../gpu/machines.ts';
import { Runner, instret, cycles } from '../gpu/runner.ts';
import { linuxMachine, testMachine, DEFAULT_BOOTARGS } from '../ref/boot.ts';
import { TIMEBASE_HZ } from '../ref/dtb.ts';
import { S } from '../ref/layout.ts';
import { startWall } from './wall.ts';
import { nav } from './nav.ts';
import { snapshotGpu, restoreGpu } from '../gpu/snapshot.ts';
import { loadSnapshot } from '../ref/snapshot.ts';

const status = document.getElementById('status')!;
const stats = document.getElementById('stats')!;
const app = document.getElementById('app')!;
const q = new URLSearchParams(location.search);
document.getElementById('about')!.textContent = nav(q.has('elf') ? undefined : q.has('wall') ? './?wall=1024&snapshot=./booted.snap' : './');

function fail(msg: string) { status.textContent = msg; status.classList.add('bad'); }

async function start() {
  let device: GPUDevice;
  try { device = await getDevice(); } catch (e) { fail((e as Error).message); return; }
  const info = await adapterInfo();
  const gpuName = `${info.vendor} ${info.architecture}`;
  status.textContent = `WebGPU: ${gpuName} · loading guest…`;

  // ?elf=<file> runs a bare-metal ELF (M-mode, UART); default: the Linux Image (kernel + initramfs).
  const elf = q.get('elf');
  const resp = await fetch(elf ?? q.get('image') ?? './Image');
  // Vite's dev server answers a missing file with a web page.
  if (!resp.ok || resp.headers.get('content-type')?.startsWith('text/html')) { fail('guest image not found: npm run fetch-guest'); return; }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const ramMiB = Number(q.get('ram') ?? (elf ? 1 : 64));
  const template = elf ? testMachine(bytes, ramMiB << 20) : linuxMachine(bytes, ramMiB << 20, q.get('bootargs') ?? DEFAULT_BOOTARGS);
  const wall = Number(q.get('wall') ?? 0);

  const term = new Terminal({ fontSize: 14, cols: wall ? 80 : 100, rows: 32, theme: { background: '#0b0d10' } });
  const w = ((window as any).warpboot = { output: '', outputs: [] as string[], runner: null as Runner | null, term });
  let runner: Runner;
  let draw: ((dt: number) => void) | null = null;
  let stopped = false;  // the machine halted and the frame loop ended
  const showRunning = () => { status.textContent = `WebGPU: ${gpuName} · ${wall ? `${wall} machines` : 'one machine'}`; };

  if (wall) {
    // Copy-on-write: all machines share one RAM image; the pool gets what fits in one binding. With
    // ?snapshot=<url> every machine starts as a copy of that (booted) machine and shares its RAM.
    const snapUrl = q.get('snapshot');
    const base = snapUrl ? await loadSnapshot(new Uint8Array(await (await fetch(snapUrl)).arrayBuffer()), template.ram) : template;
    const maxBytes = device.limits.maxStorageBufferBindingSize;
    const pool = Math.min(Math.floor((maxBytes - base.ram.byteLength) / 4096), Number(q.get('poolPages') ?? wall * 4096));
    const g = await GpuMachines.cloneShared(device, base, wall, pool);
    Object.assign(w, { pool, allocated: () => g.allocated() });
    runner = await Runner.create(g);
    runner.pipeline = true;
    app.classList.add('wall');
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 720;
    const side = document.createElement('div');
    const wallInfo = document.createElement('div');
    wallInfo.className = 'wallinfo';
    side.append(wallInfo);
    app.append(canvas, side);
    term.open(side);
    draw = startWall(runner, term, canvas, wallInfo);
  } else {
    // ?snapshot=<url> resumes a saved machine (taken from the same guest image) instead of booting. With no parameters the
    // page resumes the release's booted machine, or boots if that is missing or belongs to another Image. ?boot always boots.
    const resume = async (url: string) => restoreGpu(device, new Uint8Array(await (await fetch(url)).arrayBuffer()), template.ram);
    const snapUrl = q.get('snapshot'), fast = !['elf', 'image', 'ram', 'bootargs', 'snapshot', 'boot'].some((k) => q.has(k));
    const resumed = snapUrl ? await resume(snapUrl) : fast ? await resume('./booted.snap').catch((e) => { console.warn('booting instead of resuming:', e); return null; }) : null;
    runner = await Runner.create(resumed ?? await GpuMachines.load(device, [template]));
    runner.pipeline = true;
    term.open(app);
    const attach = (r: Runner) => { r.onOutput = (_, b) => { term.write(b); w.output += new TextDecoder().decode(b); }; };
    attach(runner);
    term.onData((d) => runner.type(0, d));
    if (fast && resumed) { term.write('[Linux, resumed just after it booted]\r\n'); runner.type(0, '\n'); }  // Enter: the shell prints a new prompt
    const link = document.getElementById('boot') as HTMLAnchorElement;
    if (fast && resumed) { link.href = './?boot'; link.textContent = 'Watch it boot'; link.hidden = false; }
    else if (q.has('boot')) { link.href = './'; link.textContent = 'Skip the boot'; link.hidden = false; }
    const snapshot = () => runner.hold(() => snapshotGpu(runner.g, 0, template.ram));
    const restore = async (bytes: Uint8Array) => {
      const r = await Runner.create(await restoreGpu(device, bytes, template.ram));
      r.pipeline = true;
      attach(r); runner = w.runner = r; term.write('\r\n[snapshot restored]\r\n'); w.output += '\n[snapshot restored]\n';
      if (stopped) { stopped = false; showRunning(); loop(); }
    };
    Object.assign(w, { snapshot, restore });
    document.getElementById('snap')!.hidden = false;
    document.getElementById('save')!.onclick = async () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([(await snapshot()) as BlobPart]));
      a.download = `warpboot-${new Date().toISOString().replace(/[:.]/g, '-')}.snap`;
      a.click(); URL.revokeObjectURL(a.href);
    };
    const load = document.getElementById('load') as HTMLInputElement;
    load.onchange = async () => {
      const f = load.files?.[0];
      if (f) try { await restore(new Uint8Array(await f.arrayBuffer())); } catch (e) { fail((e as Error).message); }
      load.value = '';
    };
  }
  w.runner = runner;
  term.focus();
  showRunning();

  let last = performance.now(), lastInstret = wall ? 0 : instret(runner.st);
  const loop = async () => {
    await runner.frame();
    const now = performance.now();
    if (now - last > 250) {
      const st = runner.st;
      if (draw) draw(now - last);
      else {
        const ir = instret(st);
        stats.textContent = `${((ir - lastInstret) / ((now - last) / 1000) / 1e6).toFixed(1)} MIPS · guest time ${(cycles(st) / TIMEBASE_HZ).toFixed(1)} s · ${(ir / 1e6).toFixed(0)} M instr.`;
        lastInstret = ir;
        if (st[S.HALT]) { status.textContent = `machine halted (0x${st[S.HALT].toString(16)})`; stopped = true; return; }
      }
      last = now;
    }
    setTimeout(loop, 0);
  };
  loop();
}
start();
