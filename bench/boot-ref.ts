// Boot the guest on the reference interpreter until the shell prompt (or a step limit), printing the console.
// Usage: node bench/boot-ref.ts [Image] [maxSteps] [bootargs]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { linuxMachine, DEFAULT_BOOTARGS } from '../ref/boot.ts';
import { drainTx } from '../ref/io.ts';
import { fnvWords } from '../ref/hash.ts';
import { S } from '../ref/layout.ts';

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
}
const s = (performance.now() - t0) / 1000;
const instret = m.s[S.INSTRET_LO] + m.s[S.INSTRET_HI] * 2 ** 32;
const line = `${new Date().toISOString()} ref-boot steps=${steps} instret=${instret} prompt=${out.includes(PROMPT)} halt=0x${m.s[S.HALT].toString(16)} pc=0x${m.s[S.PC].toString(16)} seconds=${s.toFixed(1)} MIPS=${(instret / s / 1e6).toFixed(1)} consoleHash=0x${fnvWords(new TextEncoder().encode(out)).toString(16)}`;
console.log('\n' + line);
mkdirSync('bench/results', { recursive: true });
writeFileSync('bench/results/boot-ref.log', line + '\n', { flag: 'a' });
writeFileSync('bench/results/boot-ref-console.txt', out);
