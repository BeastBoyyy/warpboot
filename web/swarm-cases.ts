// The problem of the agent swarm (swarm.ts): which of two version numbers is newer?
import text from './swarm-fixes.sh?raw';

export interface Fix { idea: string; script: string }
/** The scripts of the agents, by name. */
export const FIXES: Record<string, Fix> = Object.fromEntries(text.replace(/\r/g, '').split(/^### /m).slice(1).map((s) => {
  const [, name, idea, script] = /^([\w-]+): (.*)\n([^]*)$/.exec(s)!;
  return [name, { idea, script }];
}));

/** What each agent hands in, round by round. */
export const AGENTS: [name: string, fixes: string[]][] = [
  ['Ada', ['text', 'number', 'tool', 'tool-v']],
  ['Bo', ['number', 'loop', 'loop-0', 'no-rc']],
  ['Cy', ['tool', 'tool-v', 'rc-wrong', 'rc-awk']],
  ['Dee', ['loop', 'loop-0', 'loop-v', 'rc-loop']],
  ['Eli', ['parts', 'tool', 'tool-v', 'rc-wrong']],
  ['Fay', ['text', 'parts', 'octal', 'no-rc']],
  ['Gus', ['number', 'parts', 'loop-0', 'octal']],
  ['Hal', ['text', 'loop', 'loop-v', 'no-rc']],
];
export const ROUNDS = 4;

/** Numbers compare as numbers, a missing part is 0, a leading v and leading zeros do not count, 2.0-rc1 is older than 2.0. */
export function newer(a: string, b: string): number {
  const key = (v: string) => { const [main, rc] = v.replace(/^v/, '').split('-rc'), p = main.split('.').map(Number); return [p[0], p[1] ?? 0, p[2] ?? 0, p[3] ?? 0, rc ? Number(rc) : Infinity]; };
  const x = key(a), y = key(b), i = x.findIndex((n, i) => n !== y[i]);
  return i < 0 ? 0 : x[i] > y[i] ? 1 : -1;
}

export interface Case { a: string; b: string; want: string }
export function cases(n: number, seed: number): Case[] {
  let s = seed;
  const r = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1)), pick = <T>(x: T[]) => x[int(0, x.length - 1)];
  const show = (p: number[]) => (r() < 0.08 ? 'v' : '') + p.map((x) => (r() < 0.05 ? `0${x}` : `${x}`)).join('.') + (r() < 0.12 ? `-rc${int(1, 11)}` : '');
  const out: Case[] = [];
  while (out.length < n) {
    const p = Array.from({ length: pick([2, 3, 3, 4]) }, () => int(0, 12)), o = p.slice(), i = int(0, p.length - 1);
    let a: string, b: string;
    if (r() < 0.2) {  // one version, as a candidate and as the release, or as two candidates
      const v = p.join('.'), rc = int(1, 13);
      a = `${v}-rc${rc}`; b = r() < 0.5 ? v : `${v}-rc${(rc + int(1, 11)) % 13 + 1}`;
      if (r() < 0.5) [a, b] = [b, a];
    } else {
      o[i] = Math.max(0, o[i] + pick([-3, -1, 1, 1, 2, 9]));
      if (r() < 0.25) { if (o.length > 2) o.pop(); else o.push(int(1, 3)); }
      a = show(p); b = show(o);
    }
    const c = newer(a, b);
    if (c) out.push({ a, b, want: c > 0 ? a : b });
  }
  return out;
}
