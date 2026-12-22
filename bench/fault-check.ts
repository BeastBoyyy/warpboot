// Two checks of the campaign engines that need no GPU.
//   node bench/fault-check.ts replay [names|all] [per workload=20]   random faults (half registers, half memory) replayed on
//        the TypeScript reference from the golden checkpoint: same state hash and console at the step native/ reports.
//   node bench/fault-check.ts early [names|all] [faults=1024]        steps with and without the early stop (hypothesis H3)
// -> bench/results/faults/{replay,early}.tsv
import { readFileSync, writeFileSync } from 'node:fs';
import { WORKLOADS } from './workloads.ts';
import { goldenHead, registerFaults, memoryFaults, prune, nativeCampaign, rng } from './faultlib.ts';
import { Machine } from '../ref/machine.ts';
import { S, IO, IO_WORDS } from '../ref/layout.ts';
import { drainTx } from '../ref/io.ts';
import { fnvWords } from '../ref/hash.ts';

const mode = process.argv[2], names = !process.argv[3] || process.argv[3] === 'all' ? Object.keys(WORKLOADS) : process.argv[3].split(',');
const n = Number(process.argv[4] ?? (mode === 'early' ? 1024 : 20)), rows: string[] = [];
let bad = 0;
for (const name of names) {
  const h = goldenHead(name), limit = Math.ceil(h.total * 2 / h.c) * h.c;
  if (mode === 'early') {
    const f = registerFaults(n, h.total, 11), a = nativeCampaign(name, f, limit), b = nativeCampaign(name, f, limit, 16, false);
    const p = prune(name, f), c = nativeCampaign(name, p.run, limit);
    rows.push([name, n, b.steps, a.steps, c.steps, (b.steps / a.steps).toFixed(2), (b.steps / c.steps).toFixed(2)].join('\t'));
    console.log(rows[rows.length - 1]);
    continue;
  }
  const pick = rng(77), mem = prune(name, memoryFaults(200_000, h, 21)).run;
  const f = [...registerFaults(n >> 1, h.total, 22), ...Array.from({ length: n - (n >> 1) }, () => mem[Math.floor(pick() * mem.length)])];
  const out = nativeCampaign(name, f, limit).outcomes, b = readFileSync(`build/native/${name}.gold`), w = new Uint32Array(b.buffer, b.byteOffset, b.length / 4);
  const maps = 6 + h.k * S.WORDS, io = maps + h.k * h.pages, pool = io + IO_WORDS, base = pool + h.pool * 1024;
  let steps = 0;
  f.forEach(([at, target, mask], i) => {
    const k = Math.floor(at / h.c), m = new Machine(h.pages * 4096);
    m.s.set(w.subarray(6 + k * S.WORDS, 6 + (k + 1) * S.WORDS));
    for (let p = 0; p < h.pages; p++) { const e = w[maps + k * h.pages + p], from = e ? pool + (e - 1) * 1024 : base + p * 1024; m.ram.set(w.subarray(from, from + 1024), p * 1024); }
    m.io.set(w.subarray(io, io + IO_WORDS)); m.io[IO.TX_HEAD] = m.s[S.TXH]; m.io[IO.TX_TAIL] = 0; m.io[IO.RX_TAIL] = m.s[S.RXT];
    m.run(at % h.c);
    if (target < 64) m.s[target] = (m.s[target] ^ mask) >>> 0; else m.ram[target - 64] ^= mask;
    m.run(out[i].step - at);
    if (out[i].cls === 6) m.s[S.HALT] = 0x4c4f4f50;   // the trap-loop proof is a feature of the campaign engines
    const hash = fnvWords(m.s.subarray(0, 79)), text = String.fromCharCode(...drainTx(m.io));
    steps += out[i].step - k * h.c;
    if (hash !== out[i].hash || (out[i].cls >= 2 && text !== out[i].out)) { bad++; console.log('MISMATCH', name, f[i], out[i]); }
  });
  rows.push([name, f.length, steps, bad].join('\t'));
  console.log(rows[rows.length - 1]);
}
if (names.length === Object.keys(WORKLOADS).length) writeFileSync(`bench/results/faults/${mode}.tsv`, (mode === 'early' ? 'workload\tfaults\tsteps_full\tsteps_early_stop\tsteps_early_stop_and_pruning\tcut\tcut_with_pruning\n' : 'workload\tfaults_replayed\treference_steps\tmismatches_so_far\n') + rows.join('\n') + '\n');
process.exit(bad ? 1 : 0);
