// Two interrupts at the same time. The privileged spec: those that go to M-mode are taken before those that are delegated to
// S-mode, whatever their number. Only within one mode the order MEI, MSI, MTI, SEI, SSI, STI counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S } from '../ref/layout.ts';
import { interruptMachines } from '../ref/randprog.ts';

const SSI = 0x2, STI = 0x20;
for (const [name, deleg, priv, cause] of [
  ['both go to M: SSI first', 0, 3, 1],
  ['both go to S: SSI first', SSI | STI, 1, 1],
  ['SSI goes to M, STI to S: SSI first', STI, 3, 1],
  ['STI goes to M, SSI to S: STI first', SSI, 3, 5],
] as const) test(`interrupt order: ${name}`, () => {
  const m = interruptMachines().find(({ s }) => s[S.PRIV] === 1 && s[S.MSTATUS] === 0x2 && s[S.MIDELEG] === deleg && s[S.MIP] === (SSI | STI))!;
  m.run(1);
  assert.deepEqual({ mode: m.s[S.PRIV], cause: m.s[priv === 3 ? S.MCAUSE : S.SCAUSE] & 31 }, { mode: priv, cause });
});
