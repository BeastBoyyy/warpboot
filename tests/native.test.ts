// The native interpreter (native/) must match the reference bit for bit: random programs (plain and paging) and
// a Linux boot, compared by state, IO and RAM hash after every chunk. Skipped when the binary is not built
// (`cargo build --release` in native/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { interruptMachines, randomProgram } from '../ref/randprog.ts';
import { linuxMachine } from '../ref/boot.ts';
import { machineFile } from '../ref/machinefile.ts';
import { drainTx } from '../ref/io.ts';
import { fnvWords, ramHash } from '../ref/hash.ts';
import type { Machine } from '../ref/machine.ts';
import { DEFECT, UNITS, decode, defective, encode, wires } from '../ref/defect.ts';
import { guest } from '../native/session.ts';
import { ALPINE_INITTAB } from '../ref/boot.ts';

const exe = `native/target/release/warpboot-native${process.platform === 'win32' ? '.exe' : ''}`;
const skip = !existsSync(exe) && 'native/ not built';
const hex = (v: number) => (v >>> 0).toString(16).padStart(8, '0');

function check(name: string, ms: Machine[], chunk: number, chunks: number) {
  mkdirSync('build/native', { recursive: true });
  const f = `build/native/${name}.bin`;
  writeFileSync(f, machineFile(ms));
  const [got, interpreted] = [[], ['interpret']].map((mode) => execFileSync(exe, ['hash', f, String(chunk), String(chunks), ...mode], { encoding: 'utf8', maxBuffer: 1 << 28 }).trim().split(/\r?\n/));
  assert.deepEqual(got, interpreted, `${name}: translated = interpreted`);
  rmSync(f);
  let k = 0, steps = 0;
  ms.forEach((m, i) => { for (let j = 0; j < chunks; j++) { steps += m.run(chunk); assert.equal(got[k++], `${i} ${j} ${hex(fnvWords(m.s))} ${hex(fnvWords(m.io))} ${hex(ramHash(m.ram))}`, `${name}: machine ${i}, chunk ${j}`); } });
  console.log(`native ${name}: ${steps} steps, 0 mismatches`);
}
for (const paging of [false, true]) test(`native = reference, random programs, paging=${paging}`, { skip }, () => check(`rand-${paging}`, Array.from({ length: 150 }, (_, i) => randomProgram(9000 + i, 3000, { paging })), 5000, 20));
for (const paging of [false, true]) test(`native = reference, random programs with 16-bit instructions, paging=${paging}`, { skip }, () => check(`rvc-${paging}`, Array.from({ length: 150 }, (_, i) => randomProgram(700 + i, 3000, { paging, rvc: true })), 5000, 20));
test('native = reference, odd slices', { skip }, () => check('odd', Array.from({ length: 30 }, (_, i) => randomProgram(500 + i, 3000, { paging: true, rvc: i % 2 === 1 })), 997, 100));
// Defective arithmetic units (ref/defect.ts).
test('native = reference, random programs on defective units', { skip }, () => check('defect', Array.from({ length: 200 }, (_, i) => {
  const m = randomProgram(1300 + i, 3000, { paging: i % 4 > 1, rvc: i % 2 === 1 }), w = wires(i % UNITS.length);
  m.s[DEFECT] = w[i * 7919 % w.length];
  return m;
}), 5000, 20));
test('the circuits of the arithmetic units are right, and every unit has wires that matter', () => {
  let seed = 1;
  const rnd = () => { seed = Math.imul(seed, 1664525) + 1013904223 | 0; const x = seed >>> 0; return x >>> 28 === 0 ? 0 : x >>> 28 === 1 ? 0xffffffff : x >>> 28 === 2 ? 1 << (x >>> 5 & 31) >>> 0 : (x ^ x << 7) >>> 0; };
  const OPS: [number, number, (a: number, b: number) => number][] = [ // unit, instruction bits, right result
    [0, 0x33, (a, b) => a + b], [0, 0x40000033, (a, b) => a - b], [0, 0x13, (a, b) => a + b], [2, 0x4033, (a, b) => a ^ b], [2, 0x6033, (a, b) => a | b], [2, 0x7033, (a, b) => a & b],
    [1, 0x1033, (a, b) => a << b], [1, 0x5033, (a, b) => a >>> b], [1, 0x40005033, (a, b) => a >> b], [3, 0x2000033, Math.imul],
    [3, 0x2001033, (a, b) => Number(BigInt(a | 0) * BigInt(b | 0) >> 32n)], [3, 0x2002033, (a, b) => Number(BigInt(a | 0) * BigInt(b >>> 0) >> 32n)], [3, 0x2003033, (a, b) => Number(BigInt(a >>> 0) * BigInt(b >>> 0) >> 32n)],
  ];
  const wrong = [0, 0, 0, 0];
  for (const [unit, inst, f] of OPS) for (let i = 0; i < 3000; i++) {
    const a = rnd(), b = rnd(), v = f(a, b) >>> 0, none = encode({ unit, stage: 127, bit: 0, kind: 0, value: 1 }), all = wires(unit), d = all[i * 7 % all.length];
    assert.equal(defective(none, inst, a, b, v) >>> 0, v, `inst ${inst.toString(16)} ${a} ${b}`);
    if (defective(d, inst, a, b, v) >>> 0 !== v) wrong[unit]++;
    assert.equal(encode(decode(d)), d);
  }
  assert.ok(wrong.every((n) => n > 500), `wrong results by unit: ${wrong}`);
});
test('native = reference, two interrupts at the same time', { skip }, () => check('interrupts', interruptMachines(), 1, 4));
test('native = reference, Linux boot', { skip: skip || (!existsSync('build/guest/Image') && 'no Image') }, () => check('linux', [linuxMachine(readFileSync('build/guest/Image'))], 1_000_000, 50));
// 16-bit instructions of real programs: Alpine starts and runs Python instead of a shell.
test('native = reference, Python on Alpine Linux', { skip: skip || (!existsSync('build/guest/alpine.cpio') && 'no Alpine: node scripts/fetch-alpine.mjs') }, () => {
  const m = guest({ alpine: true, files: [{ path: '../etc/inittab', data: ALPINE_INITTAB('/usr/bin/python3 -c "import json,hashlib;print(json.dumps([hashlib.sha256(bytes(1000)).hexdigest(),sum(i*i%7 for i in range(9999))]))"') }] });
  check('alpine', [m], 40_000_000, 10);
  assert.match(new TextDecoder().decode(drainTx(m.io)), /\["541b3e9daa09b20bf85fa273e5cbd3e80185aa4ec298e765db87742b70138a53", 19997\]/);
});
