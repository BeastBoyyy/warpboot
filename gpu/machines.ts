// Host side of the GPU machines: buffers, pipeline, dispatch. N machines share one state buffer, one RAM
// buffer and one IO buffer; each machine's state words say where its RAM and IO live.
import core from './core.wgsl?raw';
import hashSrc from './hash.wgsl?raw';
import { S, IO_WORDS, wgslConsts, wgslPrivateState } from '../ref/layout.ts';
import { HASH_CHUNK, fnvWords } from '../ref/hash.ts';
import { readBuffer } from './device.ts';
import type { Machine } from '../ref/machine.ts';

async function compile(device: GPUDevice, code: string, entryPoint: string): Promise<GPUComputePipeline> {
  const module = device.createShaderModule({ code: wgslConsts() + code });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length) throw new Error('WGSL: ' + errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'));
  return device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint } });
}

export class GpuMachines {
  readonly state: GPUBuffer;
  readonly ram: GPUBuffer;
  readonly io: GPUBuffer;
  private params: GPUBuffer;
  private pipeline!: GPUComputePipeline;
  private bind!: GPUBindGroup;
  private hashPipeline?: GPUComputePipeline;
  readonly device: GPUDevice;
  readonly count: number;

  private constructor(device: GPUDevice, count: number, ramWords: number) {
    this.device = device;
    this.count = count;
    const U = GPUBufferUsage;
    this.state = device.createBuffer({ size: count * S.WORDS * 4, usage: U.STORAGE | U.COPY_SRC | U.COPY_DST });
    this.ram = device.createBuffer({ size: ramWords * 4, usage: U.STORAGE | U.COPY_SRC | U.COPY_DST });
    this.io = device.createBuffer({ size: count * IO_WORDS * 4, usage: U.STORAGE | U.COPY_SRC | U.COPY_DST });
    this.params = device.createBuffer({ size: 16, usage: U.UNIFORM | U.COPY_DST });
  }

  /** `ramWords` is the total RAM buffer size; machines' S.RAM_BASE/S.IO_BASE must be set by the caller. */
  /** `patch` may rewrite the core's WGSL (used to plant bugs for the harness self-test). */
  static async create(device: GPUDevice, count: number, ramWords: number, patch?: (wgsl: string) => string): Promise<GpuMachines> {
    const g = new GpuMachines(device, count, ramWords);
    g.pipeline = await compile(device, wgslPrivateState() + (patch ? patch(core) : core), 'run');
    g.bind = device.createBindGroup({
      layout: g.pipeline.getBindGroupLayout(0),
      entries: [g.state, g.ram, g.io, g.params].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    return g;
  }

  /** GPU copies of reference machines (each with its own RAM; their RAM_BASE/IO_BASE are set here). */
  static async load(device: GPUDevice, refs: Machine[], patch?: (wgsl: string) => string): Promise<GpuMachines> {
    const words = refs[0].ram.length;
    const g = await GpuMachines.create(device, refs.length, refs.length * words, patch);
    refs.forEach((m, i) => {
      m.s[S.RAM_BASE] = i * words; m.s[S.IO_BASE] = i * IO_WORDS;
      g.writeState(i, m.s); g.writeIo(i, m.io); g.writeRam(i * words, m.ram);
    });
    return g;
  }

  writeState(machine: number, s: Uint32Array) { this.device.queue.writeBuffer(this.state, machine * S.WORDS * 4, s); }
  writeRam(wordOffset: number, data: Uint32Array) { this.device.queue.writeBuffer(this.ram, wordOffset * 4, data); }
  writeIo(machine: number, data: Uint32Array) { this.device.queue.writeBuffer(this.io, machine * IO_WORDS * 4, data); }

  /** Queue `dispatches` passes of up to `budget` steps per machine. */
  run(budget: number, dispatches = 1) {
    this.device.queue.writeBuffer(this.params, 0, new Uint32Array([budget, this.count, 0, 0]));
    const enc = this.device.createCommandEncoder();
    for (let i = 0; i < dispatches; i++) {
      const pass = enc.beginComputePass();
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, this.bind);
      pass.dispatchWorkgroups(Math.ceil(this.count / 64));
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
    d.queue.writeBuffer(hp, 0, new Uint32Array([chunks, HASH_CHUNK, 0, 0]));
    const bind = d.createBindGroup({ layout: this.hashPipeline.getBindGroupLayout(0),
      entries: [this.state, this.ram, out, hp].map((buffer, binding) => ({ binding, resource: { buffer } })) });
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

  readState(): Promise<Uint32Array> { return readBuffer(this.device, this.state); }
  readIo(): Promise<Uint32Array> { return readBuffer(this.device, this.io); }
  readRam(wordOffset: number, words: number): Promise<Uint32Array> { return readBuffer(this.device, this.ram, words * 4, wordOffset * 4); }
}
