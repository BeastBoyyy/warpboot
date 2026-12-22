// Verifies the README quickstart on a fresh clone: clone into a new temp folder, run the README's commands
// word for word (npm ci, npm run fetch-guest, npm run dev), open the page in Edge (default flags) and wait for
// the Linux shell prompt, then type a command. Appends the result to bench/results/quickstart.log.
// Usage: node bench/quickstart.ts [repo url, default: this repo's origin]
import { execSync, spawn } from 'node:child_process';
import { mkdtempSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const url = process.argv[2] ?? execSync('git remote get-url origin', { encoding: 'utf8' }).trim();
const dir = join(mkdtempSync(join(tmpdir(), 'warpboot-qs-')), 'warpboot');
const log = (line: string) => {
  const l = line.replaceAll(tmpdir(), '%TEMP%'); // the log is published: no user name in it
  console.log(l); appendFileSync('bench/results/quickstart.log', `${new Date().toISOString()} ${l}\n`); };
const sh = (cmd: string, cwd = dir) => { log(`$ ${cmd}`); execSync(cmd, { cwd, stdio: 'inherit' }); };

// The commands, as written in the README's quickstart block.
const readme = readFileSync('README.md', 'utf8');
const block = /## Quickstart[\s\S]*?```sh\n([\s\S]*?)```/.exec(readme)![1];
const cmds = block.split('\n').map((l) => l.replace(/\s+#.*$/, '').trim()).filter(Boolean);
log(`quickstart commands: ${JSON.stringify(cmds)}`);
const [clone, ...rest] = cmds;
sh(clone.replace(/ && cd warpboot$/, '').replace('git clone ' + url.replace(/\.git$/, ''), `git clone ${url}`) + ` "${dir}"`, tmpdir());
const dev = rest.pop()!;
for (const c of rest) sh(c);
if (dev !== 'npm run dev') throw new Error('expected npm run dev last, got ' + dev);
log(`$ ${dev}`);
const server = spawn('npm', ['run', 'dev', '--', '--port', '5199', '--strictPort'], { cwd: dir, shell: true });
let out = '';
server.stdout.on('data', (d) => { out += d; });
await new Promise<void>((res, rej) => { const t = setInterval(() => { if (/Local:.*5199/.test(out.replace(/\x1b\[[0-9;]*m/g, ''))) { clearInterval(t); res(); } }, 200); setTimeout(() => rej(new Error('dev server did not start:\n' + out)), 60_000); });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage();
  await page.goto('http://localhost:5199/?boot');
  const t0 = Date.now();
  await page.waitForFunction(() => (window as any).warpboot?.output?.includes('root@warpboot'), null, { timeout: 1_800_000, polling: 1000 });
  log(`shell prompt after ${((Date.now() - t0) / 1000).toFixed(0)} s (Edge ${browser.version()}, default flags)`);
  await page.locator('.xterm').click();
  await page.keyboard.type('uname -a\n');
  await page.waitForFunction(() => /Linux warpboot/.test((window as any).warpboot.output), null, { timeout: 120_000 });
  log('quickstart OK: fresh clone boots Linux and runs uname -a');
} finally {
  await browser.close();
  if (process.platform === 'win32') execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' }); else server.kill();
}
