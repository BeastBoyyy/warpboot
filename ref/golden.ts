// Records a golden run with the reference interpreter, in the form gpu/campaign.ts takes (native/ `record` writes the
// same thing to a file; this one runs in a browser page).
import { S } from './layout.ts';
import type { Machine } from './machine.ts';
import { drainTx, pushRx } from './io.ts';

export interface Golden { c: number; total: number; pages: number; k: number; states: Uint32Array; pmaps: Uint32Array; io: Uint32Array; pool: Uint32Array; base: Uint32Array }

/** Runs `m` until its console shows `prompt`; drops the output so far. */
export async function runTo(m: Machine, prompt: string, onOutput: (s: string) => void, maxSteps = 200e6): Promise<void> {
  let out = '';
  for (let n = 0; !out.endsWith(prompt); n += 200_000) {
    if (m.s[S.HALT] !== 0 || n > maxSteps) throw new Error('no prompt:\n' + out.slice(-500));
    m.run(200_000);
    const s = new TextDecoder().decode(drainTx(m.io));
    out += s;
    if (s) { onOutput(s); await new Promise((r) => setTimeout(r)); }
  }
}

/** Empties the console rings and types `command`. The run's output is then one block from the start of the ring. */
export function typeCommand(m: Machine, command: string): void {
  const line = new TextEncoder().encode(command + '\n');
  m.io.fill(0);
  if (pushRx(m.io, line) !== line.length) throw new Error('command too long');
  m.run(0);
}

/** Records the machine every `c` steps until it powers off. */
export async function recordGolden(m: Machine, c: number, onProgress: (steps: number) => void = () => {}, maxSteps = 100e6): Promise<Golden> {
  const pages = m.ram.length / 1024, base = m.ram.slice(), prev = m.ram.slice(), cur = new Uint32Array(pages);
  const states: Uint32Array[] = [], pmaps: Uint32Array[] = [], pool: Uint32Array[] = [];
  let total = 0;
  for (;;) {
    states.push(m.s.slice()); pmaps.push(cur.slice());
    if (m.s[S.HALT] !== 0) break;
    const n = m.run(c);
    total += n;
    if (n < c && m.s[S.HALT] === 0 || total > maxSteps) throw new Error('the golden run does not end');
    for (let p = 0; p < pages; p++) {
      const o = p * 1024;
      for (let i = o; i < o + 1024; i++) if (m.ram[i] !== prev[i]) {
        const page = m.ram.slice(o, o + 1024);
        prev.set(page, o); pool.push(page); cur[p] = pool.length;
        break;
      }
    }
    if (states.length % 5 === 0) { onProgress(total); await new Promise((r) => setTimeout(r)); }
  }
  const join = (a: Uint32Array[], words: number) => { const r = new Uint32Array(a.length * words); a.forEach((x, i) => r.set(x, i * words)); return r; };
  return { c, total, pages, k: states.length, states: join(states, S.WORDS), pmaps: join(pmaps, pages), io: m.io.slice(), pool: join(pool, 1024), base };
}
