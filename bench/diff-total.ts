// The differential total for §9: runs the random-program differential in batches (plain, paging, copy-on-
// write) plus the Linux boot differential, all against the current core, and writes the sum to
// bench/results/diff-total.md together with the hash of the core sources it ran.
// Usage: node bench/diff-total.ts [random batches per core, default 8]
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const batches = Number(process.argv[2] ?? 8);
const coreHash = createHash('sha256').update(['gpu/core.wgsl', 'gpu/core-campaign.wgsl', 'ref/machine.ts', 'ref/layout.ts'].map((f) => readFileSync(f)).join('\0')).digest('hex').slice(0, 16);
const rows: string[] = [];
let total = 0, bad = 0, busy = 0;
function run(file: string, env: Record<string, string>) {
  const out = execFileSync(process.execPath, ['--test', file], { env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 26 });
  const line = out.split('\n').find((l) => / (random|linux)-diff /.test(l))!;
  const steps = Number(/steps=(\d+)/.exec(line)![1]), mm = Number(/mismatches=(\d+)/.exec(line)![1]);
  total += steps; bad += mm; busy += Number(/busy_steps=(\d+)/.exec(line)?.[1] ?? 0);
  const row = `| ${file.replace('tests/', '')} | ${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ')} | ${steps.toLocaleString('en')} | ${mm} |`;
  console.log(row); rows.push(row);
}
for (const CORE of ['general', 'campaign']) for (let b = 0; b < batches; b++) {
  const kind = b % 4;
  run('tests/m2-diff.test.ts', { CORE, DIFF_SEED: String(1 + b * 1024), DIFF_PAGING: kind === 1 || kind === 3 ? '1' : '0', DIFF_COW: kind >= 2 ? '1' : '0', DIFF_MACHINES: kind >= 2 ? '512' : '1024', DIFF_CHUNKS: kind >= 2 ? '20' : '10' });
}
if (process.env.SKIP_LINUX !== '1') for (const CORE of ['general', 'campaign']) run('tests/m4-linux-diff.test.ts', { CORE });
const md = `# Differential total\n\nRun ${new Date().toISOString()}, core sources sha256/16 \`${coreHash}\` (gpu/core.wgsl, gpu/core-campaign.wgsl, ref/machine.ts, ref/layout.ts),
RTX 4050 Laptop, Chromium 161 headless. Each row compares GPU and reference after every chunk (state, IO, RAM hash).\n
| Test | Settings | Steps | Mismatches |\n|---|---|---|---|\n${rows.join('\n')}\n| **total** | | **${total.toLocaleString('en')}** | **${bad}** |\n\nThe Linux guest was busy (not asleep waiting for input) in ${busy.toLocaleString('en')} of its steps.\n`;
writeFileSync('bench/results/diff-total.md', md);
appendFileSync('bench/results/diff-total.log', `${new Date().toISOString()} core=${coreHash} total=${total} mismatches=${bad}\n`);
console.log(md);
