// M7 exit check: boot -> snapshot -> restore in a fresh page -> same console hash (and the same state words
// and RAM hash) after the same input script. Also: a fresh boot with the same schedule reproduces the run.
// GUEST=linux uses build/guest/Image (default: the bare-metal line monitor rsh.elf).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { openPage } from './browser.ts';

const linux = process.env.GUEST === 'linux';
const guest = linux
  ? { url: '/build/guest/Image', kind: 'linux', ramMiB: 64, budget: 200_000 }
  : { url: '/build/guest/rsh.elf', kind: 'elf', ramMiB: 1, budget: 5_000 };
const prompt = linux ? 'root@warpboot' : '> ';
const script: [number, string][] = linux
  ? [[0, 'uname -a\n'], [5, 'echo $((6*7)) > /tmp/x; cat /tmp/x\n'], [40, 'hello\n']]
  : [[0, 'hello\n'], [3, 'snapshot test\n'], [4, 'x\n'], [20, 'last line\n']];
const until = linux ? 'sum 21171191' : 'line 4 ';

test(`snapshot restore + determinism (${linux ? 'Linux' : 'bare metal'})`, { timeout: 3_600_000 }, async () => {
  const inPage = async <T>(fn: (a: any) => Promise<T>, arg: any): Promise<T> => {
    const { browser, page } = await openPage({ quiet: true });
    try { return await page.evaluate(fn, arg); } finally { await browser.close(); }
  };
  const a = await inPage(async ({ guest, prompt, script, until }) => {
    const d = await import('/tests/snap-driver.ts');
    return d.bootSnapshotPlay(guest, prompt, script, 200_000, until);
  }, { guest, prompt, script, until });
  console.log(`page A: boot ${a.boot.frames} frames, snapshot ${a.snapshot.length} bytes, script ${a.after.frames} frames, console ${a.after.consoleHash}, RAM ${a.after.ramHash}`);
  console.log(a.after.console.trim());
  assert.ok(a.after.console.includes(until.trim()), 'script output missing');

  const b = await inPage(async ({ guest, snapshot, script, frames }) => {
    const d = await import('/tests/snap-driver.ts');
    return d.restorePlay(guest, snapshot, script, frames);
  }, { guest, snapshot: a.snapshot, script, frames: a.after.frames });
  console.log(`page B (fresh, restored): console ${b.consoleHash}, RAM ${b.ramHash}`);

  const c = await inPage(async ({ guest, bootFrames, script, frames }) => {
    const d = await import('/tests/snap-driver.ts');
    return d.bootPlay(guest, bootFrames, script, frames);
  }, { guest, bootFrames: a.boot.frames, script, frames: a.after.frames });
  console.log(`page C (fresh boot, same schedule): console ${c.after.consoleHash}, RAM ${c.after.ramHash}`);

  assert.equal(b.console, a.after.console);
  assert.deepEqual(b.state, a.after.state);
  assert.equal(b.ramHash, a.after.ramHash);
  assert.equal(c.boot.console, a.boot.console);
  assert.equal(c.after.console, a.after.console);
  assert.deepEqual(c.after.state, a.after.state);
  assert.equal(c.after.ramHash, a.after.ramHash);
  mkdirSync('bench/results', { recursive: true });
  writeFileSync('bench/results/m7-snapshot.log', `${new Date().toISOString()} ${linux ? 'linux' : 'rsh'}: snapshot ${a.snapshot.length} B; A/B/C console ${a.after.consoleHash}/${b.consoleHash}/${c.after.consoleHash}; RAM ${a.after.ramHash}/${b.ramHash}/${c.after.ramHash}; state equal\n`, { flag: 'a' });
});
