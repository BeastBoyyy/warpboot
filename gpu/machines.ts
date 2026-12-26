// Host side of the GPU machines: buffers, pipeline, dispatch. N machines share one state buffer, one RAM
// buffer and one IO buffer; each machine's state words say where its RAM image (S.RAM_BASE), its IO rings
// (S.IO_BASE) and, with copy-on-write, its page map (S.PMAP_BASE) live. The RAM buffer holds the base images
// first and the copy-on-write page pool after them.
import general from './core.wgsl?raw';
import campaign from './core-campaign.wgsl?raw';
import hashSrc from './hash.wgsl?raw';
import { S, F_RVC, IO_WORDS, wgslConsts, wgslPrivateState } from '../ref/layout.ts';
import { EXPAND_WGSL } from '../ref/compressed.ts';
import { HASH_CHUNK, fnvWords } from '../ref/hash.ts';
import { readBuffer } from './device.ts';
import type { Machine } from '../ref/machine.ts';

export async function compile(device: GPUDevice, code: string, entryPoint: string, constants?: Record<string, number>): Promise<GPUComputePipeline> {
  const module = device.createShaderModule({ code: wgslConsts() + code });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length) throw new Error('WGSL: ' + errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'));
  return device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint, constants } });
}

/** The campaign core without translated code. */
const NOT_HOT = 'const HOT = false; const HOT_PAGES = 0u; const HOT_PATHS = 0u; const PATH = 1u; const TBL = array<u32, 1>(0u); fn hot(id: u32) {}\n';

/** Two cores run the same machine. `general` is fastest for one machine and for machines in step; `campaign` for machines at
 *  different points of one program, and it can flip bits and recycle pages (gpu/campaign.ts). */
export type Core = 'general' | 'campaign';

export interface GpuOptions {
  core?: Core;                       // default: campaign for campaigns, general otherwise
  poolPages?: number;                // copy-on-write pool size in 4 KiB pages (0: no COW)
  pmapWords?: number;                // total page-map entries (all machines)
  campaign?: { sharedPages: number }; // fault-injection campaign: the first pool pages are shared, read-only
  hot?: { wgsl: string; table: Uint32Array };  // translated code for the campaign core (gpu/translate.ts)
  rvc?: boolean;                     // general core: machines may have the C extension (load and cloneShared see for themselves)
  patch?: (wgsl: string) => string;  // rewrite the core's WGSL (used to plant bugs for the harness self-test)
}

export class GpuMachines {
  readonly device: GPUDevice;
  readonly count: number;
  readonly baseWords: number;        // words of base images; the pool starts here
  readonly poolPages: number;
  readonly state: GPUBuffer;
  readonly ram: GPUBuffer;
  readonly io: GPUBuffer;
  readonly pmap: GPUBuffer;
  readonly alloc: GPUBuffer;
  readonly order: GPUBuffer;         // campaign only: which machine each invocation runs
  private rvc: boolean;
  private cowEnd: number;
  private params: GPUBuffer;
  private pipeline!: GPUComputePipeline;
  private bind!: GPUBindGroup;
  private hashPipeline?: GPUComputePipeline;

  private constructor(device: GPUDevice, count: number, baseWords: number, o: GpuOptions) {
    this.device = device;
    this.count = count;
    this.baseWords = baseWords;
    this.poolPages = o.poolPages ?? 0;
    this.rvc = !!o.rvc || (o.core ?? (o.campaign ? 'campaign' : 'general')) === 'campaign';
    const U = GPUBufferUsage;
    this.state = device.createBuffer({ size: count * S.WORDS * 4, usage: U.STORAGE | U.COPY_SRC | U.COPY_DST });
    this.ram = device.createBuffer({ size: (baseWords + this.poolPages * 1024) * 4, usage: U.STORAGE | U.COPY_SRC | U.COPY_DST });
    this.io = device.createBuffer({ size: count * IO_WORDS * 4, usage: U.STORAGE | U.COPY_SRC | U.COPY_DST });
    this.pmap = device.createBuffer({ size: Math.max(1, o.pmapWords ?? 0) * 4, usage: U.STORAGE | U.COPY_SRC | U.COPY_DST });
    const shared = o.campaign?.sharedPages ?? 0;
    this.cowEnd = baseWords + shared * 1024;
    this.order = device.createBuffer({ size: (o.campaign ? count * 5 : 1) * 4, usage: U.STORAGE | U.COPY_DST });
    this.alloc = device.createBuffer({ size: 16 + (o.campaign ? (this.poolPages - shared) * 4 : 0), usage: U.STORAGE | U.COPY_SRC | U.COPY_DST });
    this.params = device.createBuffer({ size: 32, usage: U.UNIFORM | U.COPY_DST });
  }

  static async create(device: GPUDevice, count: number, baseWords: number, o: GpuOptions = {}): Promise<GpuMachines> {
    const g = new GpuMachines(device, count, baseWords, o);
    const forCampaign = (o.core ?? (o.campaign ? 'campaign' : 'general')) === 'campaign';
    const src = wgslPrivateState() + EXPAND_WGSL + (forCampaign ? campaign + (o.hot?.wgsl ?? NOT_HOT) : general);
    const table = o.hot && device.createBuffer({ size: o.hot.table.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    if (table) device.queue.writeBuffer(table, 0, o.hot!.table as Uint32Array<ArrayBuffer>);
    g.pipeline = await compile(device, o.patch ? o.patch(src) : src, 'run', forCampaign ? { CAMPAIGN: o.campaign ? 1 : 0 } : src.includes('override RVC') ? { RVC: o.rvc ? 1 : 0 } : undefined);
    g.bind = device.createBindGroup({
      layout: g.pipeline.getBindGroupLayout(0),
      entries: [g.state, g.ram, g.io, g.params, g.pmap, g.alloc, ...(forCampaign ? [g.order] : []), ...(table ? [table] : [])].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    return g;
  }

  /** GPU copies of reference machines, each with its own base image; with `cow`, writes go to pool pages. */
  static async load(device: GPUDevice, refs: Pick<Machine, 's' | 'io' | 'ram'>[], o: GpuOptions & { cow?: boolean } = {}): Promise<GpuMachines> {
    const words = refs[0].ram.length, pages = words / 1024;
    o = { rvc: refs.some((m) => m.s[S.FLAGS] & F_RVC), ...o };
    const g = await GpuMachines.create(device, refs.length, refs.length * words, o.cow ? { pmapWords: refs.length * pages, ...o } : o);
    refs.forEach((m, i) => {
      m.s[S.RAM_BASE] = i * words; m.s[S.IO_BASE] = i * IO_WORDS;
      if (o.cow) m.s[S.PMAP_BASE] = i * pages;
      g.writeState(i, m.s); g.writeIo(i, m.io); g.writeRam(i * words, m.ram);
    });
    return g;
  }

  /** `count` machines that all start as copies of `template` and share its RAM as a copy-on-write base. */
  static async cloneShared(device: GPUDevice, template: Pick<Machine, 's' | 'io' | 'ram'>, count: number, poolPages: number, patch?: (w: string) => string, core?: Core): Promise<GpuMachines> {
    const words = template.ram.length, pages = words / 1024;
    const g = await GpuMachines.create(device, count, words, { poolPages, pmapWords: count * pages, patch, core, rvc: !!(template.s[S.FLAGS] & F_RVC) });
    g.writeRam(0, template.ram);
    const s = template.s.slice();
    s[S.RAM_BASE] = 0;
    const states = new Uint32Array(count * S.WORDS), ios = new Uint32Array(count * IO_WORDS);
    for (let i = 0; i < count; i++) {
      s[S.IO_BASE] = i * IO_WORDS; s[S.PMAP_BASE] = i * pages;
      states.set(s, i * S.WORDS); ios.set(template.io, i * IO_WORDS);
    }
    device.queue.writeBuffer(g.state, 0, states);
    device.queue.writeBuffer(g.io, 0, ios);
    return g;
  }

  writeState(machine: number, s: Uint32Array) {
    if (s[S.FLAGS] & F_RVC && !this.rvc) throw new Error('machine with the C extension: create the GPU machines with `rvc`');
    this.device.queue.writeBuffer(this.state, machine * S.WORDS * 4, s);
  }
  writeRam(wordOffset: number, data: Uint32Array) { this.device.queue.writeBuffer(this.ram, wordOffset * 4, data); }
  writeIo(machine: number, data: Uint32Array) { this.device.queue.writeBuffer(this.io, machine * IO_WORDS * 4, data); }

  /** Queue `dispatches` passes of up to `budget` steps per machine (campaign: the first `count` of `order`). */
  run(budget: number, dispatches = 1, count = this.count) {
    this.device.queue.writeBuffer(this.params, 0, new Uint32Array([budget, count, this.baseWords, this.poolPages, this.cowEnd]));
    const enc = this.device.createCommandEncoder();
    for (let i = 0; i < dispatches; i++) {
      const pass = enc.beginComputePass();
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, this.bind);
      pass.dispatchWorkgroups(Math.ceil(count / 64));
      pass.end();
    }
    this.device.queue.submit([enc.finish()]);
  }

  /** ref/hash.ts ramHash of every machine's RAM, computed on the GPU. `ramWordsPer` = largest machine RAM. */
  async ramHashes(ramWordsPer: number): Promise<number[]> {
    const d = this.device, chunks = Math.ceil(ramWordsPer / HASH_CHUNK);
    this.hashPipeline ??= await compile(d, hashSrc, 'hash');
    const out = d.createBuffer({ size: this.count * chunks * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const hp = d.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(hp, 0, new Uint32Array([chunks, HASH_CHUNK, this.baseWords, 0]));
    const bind = d.createBindGroup({ layout: this.hashPipeline.getBindGroupLayout(0),
      entries: [this.state, this.ram, out, hp, this.pmap].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    const enc = d.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.hashPipeline); pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(Math.ceil(chunks / 64), this.count);
    pass.end();
    d.queue.submit([enc.finish()]);
    const h = await readBuffer(d, out);
    out.destroy(); hp.destroy();
    const st = await this.readState();
    return Array.from({ length: this.count }, (_, m) => fnvWords(h.subarray(m * chunks, m * chunks + Math.ceil(st[m * S.WORDS + S.RAM_SIZE] / 4 / HASH_CHUNK))));
  }

  /** One machine's RAM as it sees it (copy-on-write pages resolved). */
  async readMachineRam(machine: number): Promise<Uint32Array> {
    const st = (await this.readState()).subarray(machine * S.WORDS, (machine + 1) * S.WORDS);
    const words = st[S.RAM_SIZE] / 4;
    const ram = await readBuffer(this.device, this.ram, words * 4, st[S.RAM_BASE] * 4);
    if (st[S.PMAP_BASE] !== 0xffffffff) {
      const pm = await readBuffer(this.device, this.pmap, (words / 1024) * 4, st[S.PMAP_BASE] * 4);
      for (let p = 0; p < pm.length; p++) if (pm[p]) ram.set(await readBuffer(this.device, this.ram, 4096, (this.baseWords + (pm[p] - 1) * 1024) * 4), p * 1024);
    }
    return ram;
  }

  /** Copy-on-write pages handed out so far. */
  async allocated(): Promise<number> { return (await readBuffer(this.device, this.alloc, 4))[0]; }

  destroy() { for (const b of [this.state, this.ram, this.io, this.pmap, this.alloc, this.order, this.params]) b.destroy(); }

  readState(): Promise<Uint32Array> { return readBuffer(this.device, this.state); }
  readIo(): Promise<Uint32Array> { return readBuffer(this.device, this.io); }
}
