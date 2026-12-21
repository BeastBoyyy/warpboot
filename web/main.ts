import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { getDevice, adapterInfo } from '../gpu/device.ts';
import { GpuMachines } from '../gpu/machines.ts';
import { Runner, instret } from '../gpu/runner.ts';
import { linuxMachine, testMachine, DEFAULT_BOOTARGS } from '../ref/boot.ts';
import { TIMEBASE_HZ } from '../ref/dtb.ts';
import { S } from '../ref/layout.ts';

const status = document.getElementById('status')!;
const stats = document.getElementById('stats')!;
const q = new URLSearchParams(location.search);

function fail(msg: string) { status.textContent = msg; status.classList.add('bad'); }

async function start() {
  let device: GPUDevice;
  try { device = await getDevice(); } catch (e) { fail((e as Error).message); return; }
  const info = await adapterInfo();
  status.textContent = `WebGPU: ${info.vendor} ${info.architecture} — loading guest…`;

  const term = new Terminal({ convertEol: false, fontSize: 14, cols: 100, rows: 32, theme: { background: '#0b0d10' } });
  term.open(document.getElementById('app')!);
  term.focus();

  // ?elf=<file> runs a bare-metal ELF (M-mode, UART); default: the Linux Image (kernel + initramfs).
  const elf = q.get('elf');
  const resp = await fetch(elf ?? q.get('image') ?? './Image');
  if (!resp.ok) { fail(`guest image not found (${resp.status}); build it with kernel/build.sh`); return; }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const m = elf ? testMachine(bytes) : linuxMachine(bytes, undefined, q.get('bootargs') ?? DEFAULT_BOOTARGS);
  const g = await GpuMachines.load(device, [m]);
  const runner = new Runner(g);
  (window as any).warpboot = { runner, term, output: '' };
  runner.onOutput = (_, bytes) => { term.write(bytes); (window as any).warpboot.output += new TextDecoder().decode(bytes); };
  term.onData((d) => runner.type(0, d));
  status.textContent = `WebGPU: ${info.vendor} ${info.architecture} — running on the GPU`;

  let last = performance.now(), lastInstret = 0;
  const loop = async () => {
    await runner.frame();
    const now = performance.now();
    if (now - last > 500) {
      const st = await runner.state();
      const ir = instret(st);
      const cyc = st[S.CYCLE_LO] + st[S.CYCLE_HI] * 2 ** 32;
      stats.textContent = `${((ir - lastInstret) / ((now - last) / 1000) / 1e6).toFixed(1)} MIPS · guest time ${(cyc / TIMEBASE_HZ).toFixed(2)} s · ${(ir / 1e6).toFixed(0)} M instructions · budget ${runner.budget}/dispatch`;
      last = now; lastInstret = ir;
      if (st[S.HALT]) { status.textContent = `machine halted (0x${st[S.HALT].toString(16)})`; return; }
    }
    setTimeout(loop, 0);
  };
  loop();
}
start();
