// Differential run of a Linux boot: the same machine boots on the GPU and on the reference in lockstep,
// compared (state, IO rings, RAM hash) every LINUX_DIFF_CHUNK steps; after the shell prompt a command script
// is typed one byte per chunk: a few commands, then a loop that keeps the guest busy (compression, hashing, sorting,
// awk, fork and exec) to the end. The log line says how many steps were busy: a sleeping guest jumps to the next timer,
// so a chunk counts as busy when guest time advanced by less than twice its steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { openPage } from './browser.ts';
import { haveImage } from './linux.ts';

const alpine = process.env.ALPINE === '1';  // the machine with the C extension boots Alpine (scripts/fetch-alpine.mjs) and types this instead:
const python = `python3 -c "import hashlib,json;print(json.dumps([hashlib.sha256(bytes(1000)).hexdigest()[:8],2**70]))"\n`;

const core: 'general' | 'campaign' = process.env.CORE === 'campaign' ? 'campaign' : 'general';  // which GPU core
const chunk = Number(process.env.LINUX_DIFF_CHUNK ?? 1_000_000), chunks = Number(process.env.LINUX_DIFF_CHUNKS ?? 600);
const script = alpine ? python : 'uname -a\nhello\nwhile :;do gzip -c /bin/busybox|gunzip|sha256sum;ls -R /proc|sort|md5sum;awk "BEGIN{while(i<9999)s+=i++*3;print s}";done\n';

test(`Linux boot differential${alpine ? ', Alpine' : ''}, ${core} core (${chunks} x ${chunk} steps)`, { skip: !haveImage() && 'no build/guest/Image', timeout: 7_200_000 }, async () => {
  const { browser, page } = await openPage({ quiet: true });
  try {
    const r = await page.evaluate(async ({ chunk, chunks, script, core, alpine }) => {
      const { getDevice } = await import('/gpu/device.ts');
      const { diffRun } = await import('/gpu/diff.ts');
      const { linuxMachine } = await import('/ref/boot.ts');
      const { S } = await import('/ref/layout.ts');
      const image = new Uint8Array(await (await fetch('/build/guest/Image')).arrayBuffer());
      const initrd = alpine ? new Uint8Array(await (await fetch('/build/guest/alpine.cpio')).arrayBuffer()) : undefined;
      const m = alpine ? linuxMachine(image, 256 << 20, undefined, initrd, true) : linuxMachine(image), time = () => m.s[S.CYCLE_LO] + m.s[S.CYCLE_HI] * 2 ** 32;
      let out = '', promptAt = -1, typed = 0, before = time(), busy = 0;
      const res = await diffRun(await getDevice(), [m], {
        chunk, chunks, core,
        onTx: (_m, b) => { out += new TextDecoder().decode(b); },
        rx: (c) => {
          const now = time(); if (now - before > 0 && now - before < 2 * chunk) busy += chunk; before = now;
          if (promptAt < 0 && /root@warpboot|warpboot:|\/ # /.test(out)) promptAt = c;
          return promptAt >= 0 && typed < script.length ? script.charCodeAt(typed++) : -1;
        },
      });
      return { ...res, out, promptAt, busy };
    }, { chunk, chunks, script, core, alpine });
    const line = `${new Date().toISOString()} linux-diff${alpine ? ' alpine' : ''} core=${core} machines=1 steps=${r.steps} busy_steps=${r.busy} chunk=${chunk} chunks=${r.chunks} prompt_at_chunk=${r.promptAt} mismatches=${r.mismatch ? 1 : 0} ms=${r.ms.toFixed(0)}`;
    console.log(line);
    console.log(r.out.slice(-1500));
    mkdirSync('bench/results', { recursive: true });
    writeFileSync('bench/results/diff-linux.log', line + '\n' + (r.mismatch ?? '') + '\n', { flag: 'a' });
    if (r.mismatch) console.log(r.mismatch);
    assert.equal(r.mismatch, undefined);
    assert.ok(r.promptAt >= 0, 'no shell prompt during the run');
    if (alpine) assert.match(r.out, /\["541b3e9d", 1180591620717411303424\]/);
  } finally {
    await browser.close();
  }
});
