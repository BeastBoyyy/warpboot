// Builds riscv-tests (rv32ui/um/ua/mi/si, "p" environment) into build/riscv-tests/*.elf without make.
// Compiler: $RISCV_GCC, else the xPack toolchain in tools/, else riscv64-unknown-elf-gcc on PATH (CI).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const src = process.env.RISCV_TESTS ?? 'tools/src/riscv-tests';
const out = 'build/riscv-tests';
const xpack = readdirSync('tools', { withFileTypes: true }).find((d) => d.name.startsWith('xpack-riscv'));
const gcc = process.env.RISCV_GCC ?? (xpack ? join('tools', xpack.name, 'bin', 'riscv-none-elf-gcc.exe') : 'riscv64-unknown-elf-gcc');
mkdirSync(out, { recursive: true });

let n = 0;
for (const suite of ['rv32ui', 'rv32um', 'rv32ua', 'rv32mi', 'rv32si']) {
  const frag = readFileSync(join(src, 'isa', suite, 'Makefrag'), 'utf8');
  const list = frag.match(new RegExp(`${suite}_sc_tests = \\\\([\\s\\S]*?)\\r?\\n\\s*\\r?\\n`))[1].replace(/\\/g, ' ').split(/\s+/).filter(Boolean);
  for (const t of list) {
    const elf = join(out, `${suite}-p-${t}.elf`);
    if (existsSync(elf)) continue;
    execFileSync(gcc, ['-march=rv32ima_zicsr_zifencei', '-mabi=ilp32', '-static', '-mcmodel=medany', '-fvisibility=hidden',
      '-nostdlib', '-nostartfiles', `-I${src}/env/p`, `-I${src}/isa/macros/scalar`, `-T${src}/env/p/link.ld`,
      join(src, 'isa', suite, `${t}.S`), '-o', elf], { stdio: 'inherit' });
    n++;
  }
}
console.log(`built ${n} new test ELFs into ${out}`);
