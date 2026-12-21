// M1 exit check: every rv32ui/um/ua/mi/si "p" test passes on the reference interpreter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { testElfs, TEST_DIR } from './riscv-tests.ts';
import { testMachine } from '../ref/boot.ts';
import { S } from '../ref/layout.ts';

for (const name of testElfs()) {
  test(`ref ${name}`, () => {
    const m = testMachine(readFileSync(`${TEST_DIR}/${name}`));
    m.run(2_000_000);
    const h = m.s[S.HALT];
    assert.equal(h, 1, h === 0 ? `no result, pc=0x${m.s[S.PC].toString(16)}` : `failed test #${h >>> 1}`);
  });
}
