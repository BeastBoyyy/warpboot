// M6 with Linux. (a) boot: N machines boot Linux from scratch at once (copy-on-write over the kernel image);
// reports time until every machine shows the shell prompt, pool pages per machine, and machines that ran out
// of pool (HALT_OOM). (b) clones: N machines cloned from one booted snapshot (build/guest/booted.snap, made
// by `node bench/linux-wall.ts snap`) each run `hello`; reports time and pages per machine.
// Usage: node bench/linux-wall.ts snap | boot 64,256,1024 | clones 1024,4096
import { writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { openApp } from '../tests/browser.ts';

const [mode = 'boot', list = '256'] = process.argv.slice(2);
mkdirSync('bench/results', { recursive: true });
const log = (l: string) => { console.log(l); appendFileSync('bench/results/linux-wall.log', `${new Date().toISOString()} ${l}\n`); };

if (mode === 'snap') {
  const { page, close } = await openApp('?boot');
  await page.waitForFunction(() => (window as any).warpboot?.output?.includes('root@warpboot'), null, { timeout: 3_600_000, polling: 1000 });
  await page.waitForTimeout(2000);
  const snap = await page.evaluate(async () => Array.from(await (window as any).warpboot.snapshot()) as number[]);
  writeFileSync('build/guest/booted.snap', new Uint8Array(snap));
  log(`snap: build/guest/booted.snap ${snap.length} bytes`);
  await close();
} else {
  for (const n of list.split(',').map(Number)) {
    const q = mode === 'boot' ? `?wall=${n}` : `?wall=${n}&snapshot=./booted.snap`;
    const { page, close } = await openApp(q);
    try {
      await page.setViewportSize({ width: 1400, height: 860 });
      await page.waitForFunction(() => (window as any).warpboot?.runner, null, { timeout: 120_000 });
      const t0 = Date.now();
      const want = mode === 'boot' ? 'root@warpboot' : 'sum 21171191';
      if (mode === 'clones') await page.evaluate((n) => { const r = (window as any).warpboot.runner; for (let m = 0; m < n; m++) r.type(m, 'hello\n'); }, n);
      const res = await page.waitForFunction(({ n, want }) => {
        const w = (window as any).warpboot, st: Uint32Array = w.runner.st;
        let done = 0, oom = 0;
        for (let m = 0; m < n; m++) { if (w.outputs[m]?.includes(want)) done++; else if (st[m * 96 + 60] === 0x4f4f4d) oom++; }
        return done + oom === n ? { done, oom } : false;
      }, { n, want }, { timeout: 7_200_000, polling: 2000 });
      const { done, oom } = await res.jsonValue() as { done: number; oom: number };
      const secs = (Date.now() - t0) / 1000;
      const [pages, pool, info] = await page.evaluate(async () => [await (window as any).warpboot.allocated(), (window as any).warpboot.pool, document.querySelector('.wallinfo')!.textContent]);
      await page.screenshot({ path: `docs/media/wall-linux-${mode}-${n}.png` });
      log(`${mode} machines=${n} done=${done} oom=${oom} seconds=${secs.toFixed(0)} pool_pages_used=${pages}/${pool} KiB_per_machine=${(pages * 4 / n).toFixed(0)} | ${info}`);
    } finally {
      await close();
    }
  }
}
