// Boot the guest on the reference interpreter until the shell prompt (or a step limit), printing the console.
// Usage: node bench/boot-ref.ts [Image] [maxSteps] [bootargs]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { linuxMachine, DEFAULT_BOOTARGS } from '../ref/boot.ts';
import { drainTx } from '../ref/io.ts';
import { fnvWords } from '../ref/hash.ts';
import { S } from '../ref/layout.ts';
import { parseElf } from '../ref/elf.ts';
import { existsSync } from 'node:fs';

// Progress every 50M steps: PC and the kernel symbol it is in (from vmlinux, if present). Kernel virtual
// addresses are 0xc0000000-based; the machine starts at its physical load address before the MMU is on.
const syms = existsSync('build/guest/vmlinux') ? [...parseElf(readFileSync('build/guest/vmlinux')).symbols].filter(([, a]) => a >= 0xc0000000).sort((a, b) => a[1] - b[1]) : [];
function sym(pc: number): string {
  let lo = 0, hi = syms.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (syms[mid][1] <= pc) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  return best < 0 ? '?' : `${syms[best][0]}+0x${(pc - syms[best][1]).toString(16)}`;
}

const image = readFileSync(process.argv[2] ?? 'build/guest/Image');
const maxSteps = Number(process.argv[3] ?? 2e9);
const m = linuxMachine(image, undefined, process.argv[4] ?? DEFAULT_BOOTARGS);
const PROMPT = 'root@warpboot';
let out = '', steps = 0;
const t0 = performance.now();
while (steps < maxSteps && m.s[S.HALT] === 0) {
  const n = m.run(1_000_000);
  steps += n;
  const b = drainTx(m.io);
  if (b.length) { const t = new TextDecoder().decode(b); out += t; process.stdout.write(t); }
  if (out.includes(PROMPT)) break;
  if (n === 0) { console.log('\n[machine asleep with nothing pending]'); break; }
  if (steps % 50_000_000 < 1_000_000) console.error(`[${(steps / 1e6).toFixed(0)}M steps, ${((performance.now() - t0) / 1000).toFixed(0)} s] pc=0x${(m.s[S.PC] >>> 0).toString(16)} priv=${m.s[S.PRIV]} ${sym(m.s[S.PC] >>> 0)}`);
}
const s = (performance.now() - t0) / 1000;
const instret = m.s[S.INSTRET_LO] + m.s[S.INSTRET_HI] * 2 ** 32;
const line = `${new Date().toISOString()} ref-boot steps=${steps} instret=${instret} prompt=${out.includes(PROMPT)} halt=0x${m.s[S.HALT].toString(16)} pc=0x${m.s[S.PC].toString(16)} seconds=${s.toFixed(1)} MIPS=${(instret / s / 1e6).toFixed(1)} consoleHash=0x${fnvWords(new TextEncoder().encode(out)).toString(16)}`;
console.log('\n' + line);
mkdirSync('bench/results', { recursive: true });
writeFileSync('bench/results/boot-ref.log', line + '\n', { flag: 'a' });
writeFileSync('bench/results/boot-ref-console.txt', out);
