// The fault model here against gem5's out-of-order CPU, on the 19 Embench programs (.github/workflows/gem5.yml).
//   node bench/gem5.ts build <dir>   the programs, as RV32IMA Linux binaries
//   node bench/gem5.ts wires         the sample of defects: bench/gem5/wires.txt
import { mkdirSync, writeFileSync } from 'node:fs';
import { EMBENCH, compile, embenchSources } from './workloads.ts';
import { UNITS, wires } from '../ref/defect.ts';
import { rng } from './faultlib.ts';

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'build') {
  mkdirSync(arg, { recursive: true });
  for (const n of EMBENCH) await compile(embenchSources(n), `${arg}/${n}`);
} else if (cmd === 'wires') {
  const r = rng(1), PER_UNIT = 100;
  const pick = UNITS.flatMap((_, u) => { const all = wires(u); return Array.from({ length: PER_UNIT }, () => all.splice(Math.floor(r() * all.length), 1)[0]); });
  writeFileSync('bench/gem5/wires.txt', pick.join('\n') + '\n');
  console.log(UNITS.map((n, u) => `${n}: ${wires(u).length} faults`).join(', '));
}
