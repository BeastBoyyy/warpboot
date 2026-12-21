// Downloads the guest files the page loads (Linux Image, bare-metal ELFs, booted snapshot) from the latest
// GitHub release into build/guest/, and checks them against the release's SHA256SUMS. Uses `gh` when it is
// installed and signed in (works while the repo is private), plain HTTPS otherwise.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const REPO = 'BeastBoyyy/warpboot';
const FILES = ['Image', 'hello.elf', 'warpmark.elf', 'warpmark-loop.elf', 'rsh.elf', 'booted.snap', 'SHA256SUMS'];
mkdirSync('build/guest', { recursive: true });

let viaGh = false;
try { execFileSync('gh', ['auth', 'status'], { stdio: 'ignore' }); viaGh = true; } catch {}
if (viaGh) {
  execFileSync('gh', ['release', 'download', '-R', REPO, '-D', 'build/guest', '--clobber', ...FILES.flatMap((f) => ['-p', f])], { stdio: 'inherit' });
} else {
  for (const f of FILES) {
    const r = await fetch(`https://github.com/${REPO}/releases/latest/download/${f}`);
    if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
    writeFileSync(`build/guest/${f}`, new Uint8Array(await r.arrayBuffer()));
  }
}
const sums = Object.fromEntries(readFileSync('build/guest/SHA256SUMS', 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/).map((l) => l.trim().split(/\s+/).reverse()));
for (const f of FILES.filter((f) => f !== 'SHA256SUMS')) {
  if (!existsSync(`build/guest/${f}`)) throw new Error(`missing ${f}`);
  const h = createHash('sha256').update(readFileSync(`build/guest/${f}`)).digest('hex');
  if (sums[f] && sums[f] !== h) throw new Error(`${f}: checksum mismatch`);
  console.log(`build/guest/${f} ok`);
}
