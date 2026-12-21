// The random program generator produces programs that keep running (no early sleep/halt) on the reference.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomProgram } from '../ref/randprog.ts';
import { S } from '../ref/layout.ts';

test('random programs run for the whole budget', () => {
  const t0 = performance.now();
  let steps = 0, idle = 0;
  for (let seed = 1; seed <= 50; seed++) {
    const m = randomProgram(seed);
    const n = m.run(200_000);
    steps += n;
    if (n < 200_000) idle++;
    assert.equal(m.s[S.HALT], 0);
  }
  const s = (performance.now() - t0) / 1000;
  console.log(`${steps} steps in ${s.toFixed(2)} s = ${(steps / s / 1e6).toFixed(1)} M steps/s on the reference; ${idle} programs stopped early`);
  assert.ok(idle <= 5, `${idle} programs stopped early`);
});
