// Lists the built riscv-tests ELFs (build them with: node tests/build-riscv-tests.mjs).
import { readdirSync, existsSync } from 'node:fs';

export const TEST_DIR = 'build/riscv-tests';

export function testElfs(): string[] {
  if (!existsSync(TEST_DIR)) throw new Error(`${TEST_DIR} missing: run node tests/build-riscv-tests.mjs`);
  return readdirSync(TEST_DIR).filter((f) => f.endsWith('.elf')).sort();
}
