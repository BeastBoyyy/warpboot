// Drives GPU machines in frames: a few dispatches of `budget` steps, then the state buffer is read back
// (one copy + mapAsync). Each machine's state carries copies of its TX head / RX tail (S.TXH, S.RXT), so the
// host fetches console bytes only from machines that printed something, and writes only words it owns
// (TX_TAIL, RX_HEAD, RX data): no word is written by both sides. The per-dispatch budget is tuned so one
// dispatch stays near `targetMs` (well under the Windows 2 s TDR).
import { GpuMachines } from './machines.ts';
import { S, IO, IO_WORDS, TX_BYTES, RX_BYTES } from '../ref/layout.ts';


export class Runner {
  readonly g: GpuMachines;
  budget = 20_000;
  dispatches = 4;
  targetMs = 8;
  maxBudget = 100_000;                // ~30-45 ms of busy work per dispatch on the RTX 4050 Laptop
  autotune = true;                    // off: fixed budget, so a run is a pure function of its input schedule
  pipeline = false;                   // on: the next batch is queued before this one's state is read back
  private inflight: Promise<Uint32Array> | null = null;
  private current: Promise<void> = Promise.resolve();   // the frame in progress
  private held: Promise<void> | null = null;           // set while hold() runs
  readonly input: number[][];
  onOutput?: (machine: number, bytes: Uint8Array) => void;
  lastFrameMs = 0;
  st: Uint32Array = new Uint32Array(0); // state of all machines after the last frame
  private txTail: Uint32Array;
  private rxHead: Uint32Array;
  private rxData = new Map<number, Uint32Array>();
  private io0: Uint32Array;           // IO rings at creation (a restored snapshot may hold unread RX bytes)

  private constructor(g: GpuMachines, io: Uint32Array) {
    this.g = g;
    this.io0 = io;
    this.input = Array.from({ length: g.count }, () => []);
    this.txTail = new Uint32Array(g.count);
    this.rxHead = new Uint32Array(g.count);
    for (let m = 0; m < g.count; m++) { this.txTail[m] = io[m * IO_WORDS + IO.TX_TAIL]; this.rxHead[m] = io[m * IO_WORDS + IO.RX_HEAD]; }
  }

  static async create(g: GpuMachines): Promise<Runner> {
    const r = new Runner(g, await g.readIo());
    r.st = await g.readState();
    return r;
  }

  type(machine: number, text: string | Uint8Array) {
    const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
    for (const b of bytes) this.input[machine].push(b);
  }

  /** Run `fn` with no frame in progress and nothing queued on the GPU (e.g. to take a consistent snapshot). */
  async hold<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.held;
    this.held = new Promise((r) => { release = r; });
    await prev;
    await this.current;
    if (this.inflight) await this.inflight;
    try { return await fn(); } finally { release(); }
  }

  frame(): Promise<void> {
    const p = (async () => { while (this.held) { const h = this.held; await h; if (this.held === h) this.held = null; } await this.step(); })();
    this.current = p.catch(() => {});
    return p;
  }

  private async step(): Promise<void> {
    const t0 = performance.now();
    const { g } = this, q = g.device.queue;
    let st: Uint32Array;
    if (this.pipeline) {
      // Keep one batch queued behind the one being read, so the GPU never waits for the host. Host writes made
      // while handling batch N reach the GPU before batch N+2.
      const cur = this.inflight ?? this.kick();
      this.inflight = this.kick();
      st = this.st = await cur;
    } else {
      this.inflight = null;
      st = this.st = await this.kick();
    }
    this.lastFrameMs = performance.now() - t0;

    // Console output: only machines whose TX head moved.
    const busy: number[] = [];
    for (let m = 0; m < g.count; m++) if (st[m * S.WORDS + S.TXH] !== this.txTail[m]) busy.push(m);
    if (busy.length) {
      const W = TX_BYTES / 4;
      const staging = g.device.createBuffer({ size: busy.length * W * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const enc = g.device.createCommandEncoder();
      busy.forEach((m, k) => enc.copyBufferToBuffer(g.io, (m * IO_WORDS + IO.DATA) * 4, staging, k * W * 4, W * 4));
      q.submit([enc.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const data = new Uint32Array(staging.getMappedRange());
      busy.forEach((m, k) => {
        const head = st[m * S.WORDS + S.TXH], tail = this.txTail[m], n = (head - tail) >>> 0;
        const out = new Uint8Array(n);
        for (let i = 0; i < n; i++) { const p = (tail + i) & (TX_BYTES - 1); out[i] = (data[k * W + (p >>> 2)] >>> ((p & 3) * 8)) & 0xff; }
        this.txTail[m] = head;
        q.writeBuffer(g.io, (m * IO_WORDS + IO.TX_TAIL) * 4, new Uint32Array([head]));
        this.onOutput?.(m, out);
      });
      staging.unmap(); staging.destroy();
    }

    // Keyboard input: as many queued bytes as the RX ring has room for.
    for (let m = 0; m < g.count; m++) {
      const inq = this.input[m];
      if (!inq.length) continue;
      let head = this.rxHead[m];
      const free = RX_BYTES - ((head - st[m * S.WORDS + S.RXT]) >>> 0);
      if (free <= 0) continue;
      let rx = this.rxData.get(m);
      if (!rx) { const o = m * IO_WORDS + IO.DATA + TX_BYTES / 4; rx = this.io0.slice(o, o + RX_BYTES / 4); this.rxData.set(m, rx); }
      const k = Math.min(free, inq.length);
      for (let i = 0; i < k; i++, head++) { const p = head & (RX_BYTES - 1), sh = (p & 3) * 8; rx[p >>> 2] = (rx[p >>> 2] & ~(0xff << sh)) | (inq[i] << sh); }
      inq.splice(0, k);
      this.rxHead[m] = head;
      q.writeBuffer(g.io, (m * IO_WORDS + IO.DATA + TX_BYTES / 4) * 4, rx);
      q.writeBuffer(g.io, (m * IO_WORDS + IO.RX_HEAD) * 4, new Uint32Array([head]));
    }

    if (!this.autotune) return;
    // Proportional: shrink at once to the budget that would have met the target, grow by at most 25% a frame.
    // Capped, because an idle guest (WFI fast-forward) makes steps look free: when it wakes up, a budget learned
    // while idle must still fit in one dispatch (and stay far from the 2 s Windows GPU timeout).
    const per = this.lastFrameMs / this.dispatches;
    const ideal = this.budget * this.targetMs / Math.max(per, 0.05);
    this.budget = Math.round(Math.min(this.maxBudget, Math.max(1000, Math.min(ideal, this.budget * 1.25))));
  }

  private kick(): Promise<Uint32Array> {
    this.g.run(this.budget, this.dispatches);
    return this.g.readState();
  }

  /** Bytes still queued for a machine's RX ring. */
  pending(machine: number): number { return this.input[machine].length; }
}

export const instret = (st: Uint32Array, m = 0) => st[m * S.WORDS + S.INSTRET_LO] + st[m * S.WORDS + S.INSTRET_HI] * 2 ** 32;
export const cycles = (st: Uint32Array, m = 0) => st[m * S.WORDS + S.CYCLE_LO] + st[m * S.WORDS + S.CYCLE_HI] * 2 ** 32;

