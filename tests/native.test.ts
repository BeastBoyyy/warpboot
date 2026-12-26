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
test('native = reference, two interrupts at the same time', { skip }, () => check('interrupts', interruptMachines(), 1, 4));
test('native = reference, Linux boot', { skip: skip || (!existsSync('build/guest/Image') && 'no Image') }, () => check('linux', [linuxMachine(readFileSync('build/guest/Image'))], 1_000_000, 50));
// 16-bit instructions of real programs: Alpine starts and runs Python instead of a shell.
test('native = reference, Python on Alpine Linux', { skip: skip || (!existsSync('build/guest/alpine.cpio') && 'no Alpine: node scripts/fetch-alpine.mjs') }, () => {
  const m = guest({ alpine: true, files: [{ path: '../etc/inittab', data: ALPINE_INITTAB('/usr/bin/python3 -c "import json,hashlib;print(json.dumps([hashlib.sha256(bytes(1000)).hexdigest(),sum(i*i%7 for i in range(9999))]))"') }] });
  check('alpine', [m], 40_000_000, 10);
  assert.match(new TextDecoder().decode(drainTx(m.io)), /\["541b3e9daa09b20bf85fa273e5cbd3e80185aa4ec298e765db87742b70138a53", 19997\]/);
});
