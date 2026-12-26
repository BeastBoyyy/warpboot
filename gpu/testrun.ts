// Runs riscv-tests ELFs on GPU machines, one test per machine, all in the same dispatches.
import { GpuMachines, type Core } from './machines.ts';
import { testMachine, TEST_RAM } from '../ref/boot.ts';
import { S, F_RVC, IO_WORDS } from '../ref/layout.ts';

export async function runTestsOnGpu(device: GPUDevice, elfs: Uint8Array[], budget: number, dispatches: number, core?: Core, ramBytes = TEST_RAM, flags = 0): Promise<{ halt: number[]; pc: number[] }> {
  const words = ramBytes / 4;
  const g = await GpuMachines.create(device, elfs.length, elfs.length * words, { core, rvc: !!(flags & F_RVC) });
  elfs.forEach((bytes, i) => {
    const m = testMachine(bytes, ramBytes, flags);
    m.s[S.RAM_BASE] = i * words;
    m.s[S.IO_BASE] = i * IO_WORDS;
    g.writeState(i, m.s);
    g.writeRam(i * words, m.ram);
  });
  g.run(budget, dispatches);
  const st = await g.readState();
  g.destroy();
  return { halt: elfs.map((_, i) => st[i * S.WORDS + S.HALT]), pc: elfs.map((_, i) => st[i * S.WORDS + S.PC]) };
}
