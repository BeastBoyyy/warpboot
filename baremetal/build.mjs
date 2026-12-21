// Builds the bare-metal programs with the xPack RISC-V GCC (or $RISCV_GCC) into build/guest/*.elf.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const xpack = readdirSync('tools', { withFileTypes: true }).find((d) => d.name.startsWith('xpack-riscv'));
const gcc = process.env.RISCV_GCC ?? (xpack ? join('tools', xpack.name, 'bin', 'riscv-none-elf-gcc.exe') : 'riscv64-unknown-elf-gcc');
mkdirSync('build/guest', { recursive: true });
for (const [out, src, ...defs] of [['hello', 'hello'], ['warpmark', 'warpmark'], ['warpmark-loop', 'warpmark', '-DFOREVER'], ['rsh', 'rsh']]) {
  execFileSync(gcc, ['-march=rv32ima_zicsr_zifencei', '-mabi=ilp32', '-O2', '-static', '-nostdlib', '-nostartfiles', '-ffreestanding', ...defs,
    '-T', 'baremetal/link.ld', 'baremetal/start.S', `baremetal/${src}.c`, '-o', `build/guest/${out}.elf`, '-lgcc', '-Wl,--no-warn-rwx-segments'], { stdio: 'inherit' });
  console.log(`build/guest/${out}.elf`);
}
