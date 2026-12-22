// Reruns every benchmark from a clean build and records what ran in bench/results/clean-rerun.md:
// deletes node_modules, dist and the built test programs, runs npm ci, type-checks, builds the web app and the
// bare-metal and riscv-tests ELFs, then runs each benchmark. The Linux image and booted snapshot in
// build/guest come from the release (npm run fetch-guest) and are not rebuilt here.
// Usage: node bench/all.ts
import { execSync } from 'node:child_process';
import { rmSync, writeFileSync, readFileSync } from 'node:fs';

const rows: string[] = [];
const t00 = Date.now();
function step(cmd: string, env: Record<string, string> = {}) {
  const t0 = Date.now();
  console.log(`\n=== ${cmd}`);
  let ok = 'ok';
  try { execSync(cmd, { stdio: 'inherit', env: { ...process.env, ...env } }); } catch { ok = 'FAILED'; }
  rows.push(`| \`${Object.entries(env).map(([k, v]) => `${k}=${v} `).join('')}${cmd}\` | ${ok} | ${((Date.now() - t0) / 1000).toFixed(0)} s |`);
  if (ok !== 'ok') console.error(`step failed: ${cmd}`);
}
for (const p of ['node_modules', 'dist', 'build/riscv-tests', 'build/video']) rmSync(p, { recursive: true, force: true });
for (const f of ['hello', 'warpmark', 'warpmark-loop', 'rsh']) rmSync(`build/guest/${f}.elf`, { force: true });
step('npm ci');
step('npx tsc -p .');
step('npm run build');
step('node baremetal/build.mjs');
step('node tests/build-riscv-tests.mjs');
step('node bench/boot-ref.ts');
step('node --test tests/m4-linux.test.ts');
step('node bench/mips.ts clean 1,64,256,1024');
step('node bench/scaling.ts');
step('node bench/compile.ts');
step('node bench/linux-boot-ab.ts base');
step('node bench/linux-wall.ts clones 64,256,1024,4096');
step('node bench/linux-wall.ts boot 64,256,320');
step('node bench/browser-matrix.ts');
const commit = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
const dirty = execSync('git status --porcelain -- gpu ref web', { encoding: 'utf8' }).trim() ? ' (with uncommitted changes in gpu/ref/web)' : '';
writeFileSync('bench/results/clean-rerun.md', `# Benchmarks rerun from a clean build\n\n${new Date().toISOString()}, commit ${commit}${dirty}, Windows 11,
RTX 4050 Laptop GPU (driver ${readFileSync('bench/results/browser-matrix.md', 'utf8').match(/driver ([\d.]+)/)?.[1] ?? '?'}), Node ${process.version}. Total ${((Date.now() - t00) / 60000).toFixed(0)} min.\n
node_modules, dist, build/riscv-tests and the bare-metal ELFs were deleted first. Results are in the files each
benchmark writes (bench/results/*.log, *.tsv, *.csv, browser-matrix.md).\n
| Step | Result | Time |\n|---|---|---|\n${rows.join('\n')}\n`);
console.log(readFileSync('bench/results/clean-rerun.md', 'utf8'));
