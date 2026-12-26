// The official RISC-V tests (ACT 4: self-checking, expected results from the Sail reference model) on all four engines.
//   gh workflow run act4; node scripts/fetch-act4.mjs; node --test tests/act4.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { testMachine } from '../ref/boot.ts';
import { S, F_RVC } from '../ref/layout.ts';
import { drainTx } from '../ref/io.ts';
import { machineFile } from '../ref/machinefile.ts';
import { fnvWords, ramHash } from '../ref/hash.ts';
import { NATIVE } from '../bench/workloads.ts';
import { openPage } from './browser.ts';

const DIR = 'build/act4', skip = !existsSync(`${DIR}/list.txt`) && 'no tests: node scripts/fetch-act4.mjs', RAM = 4 << 20, STEPS = 4_000_000;
const names = skip ? [] : readFileSync(`${DIR}/list.txt`, 'utf8').trim().split('\n').map((l) => l.trim().replace(/^\.\//, ''));
const report = (engine: string, failed: string[]) => {
  console.log(`act4 ${engine}: ${names.length - failed.length} of ${names.length} pass`);
  assert.deepEqual(failed, []);
};

// ima/ holds the tests for the machine without, imac/ those for the machine with the C extension.
const flags = (n: string) => n.startsWith('imac/') ? F_RVC : 0;
const load = (n: string) => testMachine(readFileSync(`${DIR}/${n}`), RAM, flags(n));
test('ACT 4 on the reference machine', { skip }, () => {
  const failed: string[] = [];
  for (const n of names) {
    const m = load(n);
    m.run(STEPS);
    if (m.s[S.HALT] !== 1) failed.push(`${n}: ${m.s[S.HALT] ? 'failed' : 'no result'} at ${m.s[S.PC].toString(16)}: ${new TextDecoder().decode(drainTx(m.io)).trim().slice(0, 300)}`);
  }
  report('reference', failed);
});
test('ACT 4 on the native engine', { skip: skip || !existsSync(NATIVE) && 'native/ not built' }, () => {
  const failed: string[] = [], f = 'build/native/act4.bin', hex = (v: number) => (v >>> 0).toString(16).padStart(8, '0');
  mkdirSync('build/native', { recursive: true });
  for (let i = 0; i < names.length; i += 64) {
    const part = names.slice(i, i + 64), ms = part.map(load);
    writeFileSync(f, machineFile(ms));
    const got = execFileSync(NATIVE, ['hash', f, String(STEPS), '1'], { encoding: 'utf8' }).trim().split(/\r?\n/);
    ms.forEach((m, j) => { m.run(STEPS); if (m.s[S.HALT] !== 1 || got[j] !== `${j} 0 ${hex(fnvWords(m.s))} ${hex(fnvWords(m.io))} ${hex(ramHash(m.ram))}`) failed.push(part[j]); });
  }
  rmSync(f);
  report('native', failed);
});
for (const core of ['general', 'campaign'] as const) test(`ACT 4 on the GPU, ${core} core`, { skip }, async () => {
  const sets = [0, F_RVC].map((f) => ({ flags: f, names: names.filter((n) => flags(n) === f) }));
  const { browser, page } = await openPage({ quiet: true });
  try {
    const halt = await page.evaluate(async ({ sets, dir, core, ram }) => {
      const { getDevice } = await import('/gpu/device.ts' as string), { runTestsOnGpu } = await import('/gpu/testrun.ts' as string), device = await getDevice(), halt: number[] = [];
      for (const { names, flags } of sets) for (let i = 0; i < names.length; i += 256) {
        const elfs = await Promise.all(names.slice(i, i + 256).map(async (n) => new Uint8Array(await (await fetch(`/${dir}/${n}`)).arrayBuffer())));
        halt.push(...(await runTestsOnGpu(device, elfs, 20000, 200, core, ram, flags)).halt);
      }
      return halt;
    }, { sets, dir: DIR, core, ram: RAM });
    report(`GPU ${core} core`, sets.flatMap((s) => s.names).filter((_, i) => halt[i] !== 1));
  } finally { await browser.close(); }
});
