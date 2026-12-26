// The fault model here against gem5's out-of-order CPU, on the 19 Embench programs (.github/workflows/gem5.yml).
//   node bench/gem5.ts build <dir>   the programs, as RV32IMA Linux binaries
//   node bench/gem5.ts wires         the sample of defects: bench/gem5/wires.txt
//   node bench/gem5.ts fetch         results of the last workflow run -> bench/results/gem5/gem5.tsv
//   node bench/gem5.ts here          the same on WarpBoot, under Linux -> bench/results/gem5/warpboot.tsv
//   node bench/gem5.ts compare       -> bench/results/gem5/summary.md
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { EMBENCH, NATIVE, build, compile, embenchSources } from './workloads.ts';
import { T_DEFECT_PROCESS, UNITS, decode, wires } from '../ref/defect.ts';
import { goldenHead, nativeCampaign, rng } from './faultlib.ts';
import type { Fault } from '../gpu/campaign.ts';

const DIR = 'bench/results/gem5', FLIPS = 4000;
const OUTCOMES = ['masked', 'wrong', 'crash', 'hang'] as const;
const sample = () => readFileSync('bench/gem5/wires.txt', 'utf8').trim().split('\n').map(Number);
const [cmd, arg] = process.argv.slice(2);

/** Outcome from the console: the program prints "result correct" or "result WRONG", then the shell prints "exit N". */
function outcome(cls: number, out: string): string {
  if (cls <= 1) return 'masked';
  const m = /([^\n]*)\nexit (\d+)/.exec(out.replace(/\r/g, ''));
  if (!m) return 'hang';
  return m[1] === 'result correct' && m[2] === '0' ? 'masked' : m[1] === 'result WRONG' ? 'wrong' : 'crash';
}

if (cmd === 'build') {
  mkdirSync(arg, { recursive: true });
  for (const n of EMBENCH) await compile(embenchSources(n), `${arg}/${n}`);
} else if (cmd === 'wires') {
  const r = rng(1), PER_UNIT = 100;
  const pick = UNITS.flatMap((_, u) => { const all = wires(u); return Array.from({ length: PER_UNIT }, () => all.splice(Math.floor(r() * all.length), 1)[0]); });
  writeFileSync('bench/gem5/wires.txt', pick.join('\n') + '\n');
  console.log(UNITS.map((n, u) => `${n}: ${wires(u).length} faults`).join(', '));
} else if (cmd === 'fetch') {
  const id = arg ?? execFileSync('gh', ['run', 'list', '--workflow', 'gem5.yml', '--status', 'success', '--limit', '1', '--json', 'databaseId', '--jq', '.[0].databaseId'], { encoding: 'utf8' }).trim();
  rmSync('build/gem5/results', { recursive: true, force: true });
  execFileSync('gh', ['run', 'download', id, '--pattern', 'result-*', '--dir', 'build/gem5/results']);
  mkdirSync(DIR, { recursive: true });
  const rows = EMBENCH.flatMap((n) => readFileSync(`build/gem5/results/result-${n}/${n}.tsv`, 'utf8').trim().split('\n').map((l) => `${n}\t${l}`));
  writeFileSync(`${DIR}/gem5.tsv`, 'program\tkind\tfault\toutcome\texit\tcycles\tinstructions\tnote\n' + rows.join('\n') + '\n');
  console.log(`run ${id}: ${rows.length} rows`);
} else if (cmd === 'here') {
  mkdirSync(DIR, { recursive: true });
  const rows: string[] = [];
  for (const n of arg ? arg.split(',') : EMBENCH) {
    const name = `e-${n}`, r = rng(1);
    await build(name);
    const h = goldenHead(name), limit = Math.ceil(h.total * 2 / h.c) * h.c;
    execFileSync(NATIVE, ['user', `build/native/${name}.gold`, `build/native/${name}.user`]);
    const w = new Uint32Array(new Uint8Array(readFileSync(`build/native/${name}.user`)).buffer), spans = Array.from({ length: w.length / 2 }, (_, i) => [w[i * 2], w[i * 2 + 1]]);
    const steps = spans.reduce((a, [, k]) => a + k, 0);
    const at = (k: number) => { for (const [from, len] of spans) { if (k < len) return from + k; k -= len; } throw new Error('past the end'); };
    const units = sample().map((d): Fault => [spans[0][0], T_DEFECT_PROCESS, d]);
    const flips = Array.from({ length: FLIPS }, (): Fault => [at(Math.floor(r() * steps)), 1 + Math.floor(r() * 31), 1 << Math.floor(r() * 32) >>> 0]);
    rows.push([n, 'golden', '', 'masked', steps].join('\t'));
    const { outcomes, seconds } = nativeCampaign(name, [...units, ...flips], limit), count = { unit: {} as Record<string, number>, reg: {} as Record<string, number> };
    [...units, ...flips].forEach((f, i) => {
      const kind = i < units.length ? 'unit' : 'reg', o = outcome(outcomes[i].cls, outcomes[i].out);
      count[kind][o] = (count[kind][o] ?? 0) + 1;
      rows.push([n, kind, kind === 'unit' ? `unit ${f[2]}` : `reg ${f[0]} ${f[1]} ${31 - Math.clz32(f[2])}`, o, outcomes[i].step].join('\t'));
    });
    console.log(`${n}: ${steps} instructions of the program, ${seconds} s, ${JSON.stringify(count)}`);
  }
  if (!arg) writeFileSync(`${DIR}/warpboot.tsv`, 'program\tkind\tfault\toutcome\tstep\n' + rows.join('\n') + '\n');
} else if (cmd === 'compare') {
  const read = (f: string) => readFileSync(`${DIR}/${f}.tsv`, 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t'));
  const g = read('gem5'), w = read('warpboot'), pct = (x: number) => (100 * x).toFixed(1);
  const ranks = (v: number[]) => v.map((x) => v.filter((y) => y < x).length + (v.filter((y) => y === x).length + 1) / 2);
  const pearson = (a: number[], b: number[]) => { const ma = a.reduce((x, y) => x + y) / a.length, mb = b.reduce((x, y) => x + y) / b.length; let s = 0, sa = 0, sb = 0; a.forEach((x, i) => { s += (x - ma) * (b[i] - mb); sa += (x - ma) ** 2; sb += (b[i] - mb) ** 2; }); return s / Math.sqrt(sa * sb); };
  const spearman = (a: number[], b: number[]) => pearson(ranks(a), ranks(b));
  /** 95% interval of the rank correlation: programs drawn again, with replacement. */
  const interval = (a: number[], b: number[]) => { const r = rng(1), v = Array.from({ length: 4000 }, () => { const i = a.map(() => Math.floor(r() * a.length)); return spearman(i.map((j) => a[j]), i.map((j) => b[j])); }).filter(Number.isFinite).sort((x, y) => x - y); return `${v[Math.floor(v.length * 0.025)].toFixed(2)} to ${v[Math.floor(v.length * 0.975)].toFixed(2)}`; };
  const rate = (rows: string[][], n: string, kind: string, what: string[]) => { const x = rows.filter((r) => r[0] === n && r[1] === kind); return [x.filter((r) => what.includes(r[3])).length / x.length, x.length]; };
  const out: string[] = ['<!-- Written by bench/gem5.ts compare -->', '# The fault model here and gem5', ''];
  // The same defects in both.
  const key = new Map(w.filter((r) => r[1] === 'unit').map((r) => [`${r[0]} ${r[2]}`, r[3]])), units = g.filter((r) => r[1] === 'unit');
  out.push('## The same defective units', '', `One stuck wire in an arithmetic unit, ${sample().length} defects in each of ${EMBENCH.length} programs. Rows: outcome in gem5; columns: outcome here.`, '', `| gem5 | ${OUTCOMES.join(' | ')} |`, `|---|${OUTCOMES.map(() => '---:|').join('')}`);
  for (const a of OUTCOMES) out.push(`| ${a} | ${OUTCOMES.map((b) => units.filter((r) => r[3] === a && key.get(`${r[0]} ${r[2]}`) === b).length).join(' | ')} |`);
  const same = units.filter((r) => key.get(`${r[0]} ${r[2]}`) === r[3]).length, same2 = units.filter((r) => (key.get(`${r[0]} ${r[2]}`) === 'masked') === (r[3] === 'masked')).length;
  out.push('', `Same outcome: ${same} of ${units.length} (${pct(same / units.length)}%). Agreement on "visible or not": ${same2} (${pct(same2 / units.length)}%).`, '');
  out.push('Visible defects by unit (gem5 / here), %:', '', '| unit | gem5 | here |', '|---|---:|---:|');
  UNITS.forEach((u, i) => { const f = (rows: string[][]) => { const x = rows.filter((r) => r[1] === 'unit' && decode(Number(r[2].slice(5))).unit === i); return pct(x.filter((r) => r[3] !== 'masked').length / x.length); }; out.push(`| ${u} | ${f(g)} | ${f(w)} |`); });
  // Rankings of the programs.
  out.push('', '## Rankings of the programs', '', 'Share of faults with a visible effect (wrong result, crash or hang), and with a wrong result only, %. "Register flips": here in x1..x31, uniform over the instructions of the program; in gem5 in the 256 physical registers, uniform over cycles.', '',
    '| program | instructions here | in gem5 | defects here | defects gem5 | flips here | flips gem5 | wrong, defects here | gem5 | wrong, flips here | gem5 |', '|---|' + '---:|'.repeat(10));
  const V = ['wrong', 'crash', 'hang'], col: number[][] = [];
  for (const n of EMBENCH) {
    const c = [rate(w, n, 'unit', V), rate(g, n, 'unit', V), rate(w, n, 'reg', V), rate(g, n, 'prf', V), rate(w, n, 'unit', ['wrong']), rate(g, n, 'unit', ['wrong']), rate(w, n, 'reg', ['wrong']), rate(g, n, 'prf', ['wrong'])];
    c.forEach((x, i) => (col[i] ??= []).push(x[0]));
    out.push(`| ${n} | ${w.find((r) => r[0] === n && r[1] === 'golden')![4]} | ${g.find((r) => r[0] === n && r[1] === 'golden')![6]} | ${c.map((x) => pct(x[0])).join(' | ')} |`);
  }
  const corr = (label: string, a: number, b: number) => out.push(`| ${label} | ${spearman(col[a], col[b]).toFixed(2)} | ${interval(col[a], col[b])} |`);
  out.push('', 'Rank correlation (Spearman) over the programs, with a 95% bootstrap interval:', '', '| | rho | 95% |', '|---|---:|---|');
  corr('defects here and in gem5, visible', 0, 1); corr('defects here and in gem5, wrong result', 4, 5);
  corr('register flips here and physical register flips in gem5, visible', 2, 3); corr('the same, wrong result', 6, 7);
  corr('register flips here and defects in gem5, visible', 2, 1); corr('physical register flips and defects, both in gem5, visible', 3, 1);
  // Pairs of programs: does the model here put the wrong one first?
  const pairs = (a: number, b: number, na: number, nb: number) => {
    let both = 0, opposite = 0;
    for (let i = 0; i < EMBENCH.length; i++) for (let j = 0; j < i; j++) {
      const z = (v: number[], n: number) => { const p = (v[i] + v[j]) / 2, e = Math.sqrt(2 * p * (1 - p) / n); return e ? (v[i] - v[j]) / e : 0; }, x = z(col[a], na), y = z(col[b], nb);
      if (Math.abs(x) > 1.96 && Math.abs(y) > 1.96) { both++; if (x * y < 0) opposite++; }
    }
    return `${opposite} of ${both}`;
  };
  const nf = rate(g, EMBENCH[0], 'prf', V)[1];
  out.push('', `Pairs of programs whose difference is significant (z > 1.96) in both models, and that the two models put in opposite order: register flips here against physical register flips in gem5 ${pairs(2, 3, FLIPS, nf)} (visible) and ${pairs(6, 7, FLIPS, nf)} (wrong result); defects here against gem5 ${pairs(0, 1, sample().length, sample().length)} (visible).`, '');
  writeFileSync(`${DIR}/summary.md`, out.join('\n'));
  console.log(out.join('\n'));
}
