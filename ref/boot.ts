// Building machines for the programs we run: riscv-tests ELFs (M-mode, tohost) and, later, Linux.
import { parseElf, loadInto } from './elf.ts';
import { Machine } from './machine.ts';
import { S, MAP } from './layout.ts';

export const TEST_RAM = 1 << 20;

/** A reference machine with a riscv-tests ELF loaded: pc at entry, tohost watched. */
export function testMachine(elfBytes: Uint8Array, ramBytes = TEST_RAM): Machine {
  const elf = parseElf(elfBytes);
  const m = new Machine(ramBytes);
  loadInto(elf, m.ram, MAP.RAM);
  m.s[S.PC] = elf.entry;
  m.s[S.TOHOST] = elf.symbols.get('tohost') ?? 0;
  return m;
}
