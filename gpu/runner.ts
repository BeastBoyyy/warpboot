// Drives GPU machines in frames: a few dispatches of `budget` steps, then the console rings are read back
// (one copy + mapAsync), TX bytes handed to the page and pending keystrokes queued into RX. The per-dispatch
// budget is tuned so one dispatch stays near `targetMs` (well under the Windows 2 s TDR).
import { GpuMachines } from './machines.ts';
import { S, IO, IO_WORDS } from '../ref/layout.ts';
import { drainTx, pushRx } from '../ref/io.ts';

export class Runner {
  readonly g: GpuMachines;
  budget = 20_000;
  dispatches = 4;
  targetMs = 8;
  readonly input: number[][];
  onOutput?: (machine: number, bytes: Uint8Array) => void;
  lastFrameMs = 0;

  constructor(g: GpuMachines) {
    this.g = g;
    this.input = Array.from({ length: g.count }, () => []);
  }

  type(machine: number, text: string | Uint8Array) {
    const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
    this.input[machine].push(...bytes);
  }

  /** One frame. Returns the console bytes per machine (also passed to onOutput). */
  async frame(): Promise<void> {
    const t0 = performance.now();
    this.g.run(this.budget, this.dispatches);
    const io = await this.g.readIo();
    const gpuMs = performance.now() - t0;
    this.lastFrameMs = gpuMs;
    let dirty = false;
    for (let m = 0; m < this.g.count; m++) {
      const base = m * IO_WORDS;
      if (io[base + IO.TX_HEAD] !== io[base + IO.TX_TAIL]) {
        const bytes = drainTx(io, base);
        this.onOutput?.(m, bytes);
        dirty = true;
      }
      const q = this.input[m];
      if (q.length) { const k = pushRx(io, q, base); q.splice(0, k); dirty = dirty || k > 0; }
    }
    // Nothing runs on the GPU between readIo and here, so writing the whole IO buffer back is safe.
    if (dirty) this.g.device.queue.writeBuffer(this.g.io, 0, io);
    // Tune: per-dispatch time near targetMs.
    const per = gpuMs / this.dispatches;
    if (per > this.targetMs * 1.5) this.budget = Math.max(1000, Math.floor(this.budget * 0.7));
    else if (per < this.targetMs * 0.7) this.budget = Math.min(2_000_000, Math.floor(this.budget * 1.25));
  }

  async state(): Promise<Uint32Array> { return this.g.readState(); }
}

export const instret = (st: Uint32Array, m = 0) => st[m * S.WORDS + S.INSTRET_LO] + st[m * S.WORDS + S.INSTRET_HI] * 2 ** 32;
