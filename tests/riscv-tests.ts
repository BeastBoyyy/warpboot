// Shared helpers for running riscv-tests ELFs on any machine implementation.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { parseElf, loadInto } from '../ref/elf.ts';
import { Machine } from '../ref/machine.ts';
import { S, MAP } from '../ref/layout.ts';

export const TEST_DIR = 'build/riscv-tests';
export const TEST_RAM = 1 << 20;

export function testElfs(): string[] {
  if (!existsSync(TEST_DIR)) throw new Error(`${TEST_DIR} missing: run node tests/build-riscv-tests.mjs`);
  return readdirSync(TEST_DIR).filter((f) => f.endsWith('.elf')).sort();
}

/** A fresh reference machine with the test loaded: pc at entry, tohost watched. */
export function testMachine(name: string): Machine {
  const elf = parseElf(readFileSync(`${TEST_DIR}/${name}`));
  const m = new Machine(TEST_RAM);
  loadInto(elf, m.ram, MAP.RAM);
  m.s[S.PC] = elf.entry;
  m.s[S.TOHOST] = elf.symbols.get('tohost') ?? 0;
  return m;
}
