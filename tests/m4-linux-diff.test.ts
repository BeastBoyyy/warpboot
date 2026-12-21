// Differential run of a Linux boot: the same machine boots on the GPU and on the reference in lockstep,
// compared (state, IO rings, RAM hash) every LINUX_DIFF_CHUNK steps; after the shell prompt a command script
// is typed one byte per chunk. Counts toward the 10^9-instruction differential total.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { openPage } from './browser.ts';
import { haveImage } from './linux.ts';

const chunk = Number(process.env.LINUX_DIFF_CHUNK ?? 1_000_000), chunks = Number(process.env.LINUX_DIFF_CHUNKS ?? 600);
const script = 'uname -a\nls /\nhello\ncat /proc/cpuinfo\n';

test(`Linux boot differential (${chunks} x ${chunk} steps)`, { skip: !haveImage() && 'no build/guest/Image', timeout: 7_200_000 }, async () => {
  const { browser, page } = await openPage({ quiet: true });
  try {
    const r = await page.evaluate(async ({ chunk, chunks, script }) => {
      const { getDevice } = await import('/gpu/device.ts');
      const { diffRun } = await import('/gpu/diff.ts');
      const { linuxMachine } = await import('/ref/boot.ts');
      const image = new Uint8Array(await (await fetch('/build/guest/Image')).arrayBuffer());
      let out = '', promptAt = -1, typed = 0;
      const res = await diffRun(await getDevice(), [linuxMachine(image)], {
        chunk, chunks,
        onTx: (_m, b) => { out += new TextDecoder().decode(b); },
        rx: (c) => {
          if (promptAt < 0 && out.includes('root@warpboot')) promptAt = c;
          return promptAt >= 0 && typed < script.length ? script.charCodeAt(typed++) : -1;
        },
      });
      return { ...res, out, promptAt };
    }, { chunk, chunks, script });
    const line = `${new Date().toISOString()} linux-diff machines=1 steps=${r.steps} chunk=${chunk} chunks=${r.chunks} prompt_at_chunk=${r.promptAt} mismatches=${r.mismatch ? 1 : 0} ms=${r.ms.toFixed(0)}`;
    console.log(line);
    console.log(r.out.slice(-1500));
    mkdirSync('bench/results', { recursive: true });
    writeFileSync('bench/results/diff-linux.log', line + '\n' + (r.mismatch ?? '') + '\n', { flag: 'a' });
    if (r.mismatch) console.log(r.mismatch);
    assert.equal(r.mismatch, undefined);
    assert.ok(r.promptAt >= 0, 'no shell prompt during the run');
  } finally {
    await browser.close();
  }
});
