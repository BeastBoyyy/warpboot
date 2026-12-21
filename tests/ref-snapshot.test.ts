// Snapshot round trip on the reference: run, snapshot, restore into a fresh machine, both continue
// identically (state, IO, RAM) — determinism of time = steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomProgram } from '../ref/randprog.ts';
import { saveSnapshot, loadSnapshot } from '../ref/snapshot.ts';
import { Machine } from '../ref/machine.ts';
import { ramHash } from '../ref/hash.ts';

test('snapshot -> restore -> identical continuation', async () => {
  const a = randomProgram(42);
  const base = a.ram.slice();
  a.run(300_000);
  const file = await saveSnapshot({ s: a.s, io: a.io, ram: a.ram }, base);
  const snap = await loadSnapshot(file, randomProgram(42).ram);
  const b = new Machine(a.ram.byteLength);
  b.s.set(snap.s); b.io.set(snap.io); b.ram.set(snap.ram);
  a.run(500_000); b.run(500_000);
  assert.deepEqual(b.s, a.s);
  assert.deepEqual(b.io, a.io);
  assert.equal(ramHash(b.ram), ramHash(a.ram));
  console.log(`snapshot ${file.length} bytes for a ${a.ram.byteLength} byte machine`);
});
