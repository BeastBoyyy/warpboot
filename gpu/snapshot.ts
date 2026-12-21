// Snapshots of GPU machines: read one machine's state, IO rings and RAM (copy-on-write pages resolved) and
// store them with ref/snapshot.ts; restore into a fresh single machine. `base` is the boot-time RAM image the
// machine started from (the template's RAM), rebuilt the same way on restore.
import { GpuMachines } from './machines.ts';
import { readBuffer } from './device.ts';
import { saveSnapshot, loadSnapshot } from '../ref/snapshot.ts';
import { S, IO_WORDS } from '../ref/layout.ts';

export async function snapshotGpu(g: GpuMachines, machine: number, base: Uint32Array): Promise<Uint8Array> {
  const s = await readBuffer(g.device, g.state, S.WORDS * 4, machine * S.WORDS * 4);
  const io = await readBuffer(g.device, g.io, IO_WORDS * 4, s[S.IO_BASE] * 4);
  return saveSnapshot({ s, io, ram: await g.readMachineRam(machine) }, base);
}

export async function restoreGpu(device: GPUDevice, file: Uint8Array, base: Uint32Array): Promise<GpuMachines> {
  const snap = await loadSnapshot(file, base);
  snap.s[S.PMAP_BASE] = 0xffffffff; // restored as a plain (non copy-on-write) machine
  return GpuMachines.load(device, [snap]);
}
