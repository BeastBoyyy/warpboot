// Host side of the GPU machines: buffers, pipeline, dispatch. N machines share one state buffer, one RAM
// buffer and one IO buffer; each machine's state words say where its RAM and IO live.
import core from './core.wgsl?raw';
import { S, IO_WORDS, wgslConsts } from '../ref/layout.ts';
import { readBuffer } from './device.ts';

export class GpuMachines {
  readonly state: GPUBuffer;
  readonly ram: GPUBuffer;
  readonly io: GPUBuffer;
  private params: GPUBuffer;
  private pipeline!: GPUComputePipeline;
  private bind!: GPUBindGroup;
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
  static async create(device: GPUDevice, count: number, ramWords: number): Promise<GpuMachines> {
    const g = new GpuMachines(device, count, ramWords);
    const module = device.createShaderModule({ code: wgslConsts() + core });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === 'error');
    if (errors.length) throw new Error('WGSL: ' + errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'));
    g.pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'run' } });
    g.bind = device.createBindGroup({
      layout: g.pipeline.getBindGroupLayout(0),
      entries: [g.state, g.ram, g.io, g.params].map((buffer, binding) => ({ binding, resource: { buffer } })),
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

  readState(): Promise<Uint32Array> { return readBuffer(this.device, this.state); }
  readIo(): Promise<Uint32Array> { return readBuffer(this.device, this.io); }
  readRam(wordOffset: number, words: number): Promise<Uint32Array> { return readBuffer(this.device, this.ram, words * 4, wordOffset * 4); }
}
