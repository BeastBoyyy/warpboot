// Translates the hot code of a golden run to WGSL for the campaign core. The golden run is executed once on the reference
// machine to count where it goes; from the most executed instructions on, traces are built that follow the most frequent
// path (one entry, many exits) and become the cases of one `switch`. Whatever a trace does not cover, and every
// unusual case inside one (TLB miss, misaligned access), is left to the core's interpreter at that very instruction, so
// a machine's state after n steps is the same with and without translation.
// A trace belongs to the contents of a page: it is used only while a machine fetches from an unchanged golden page.
import { S, F_RVC, IO, MAP } from '../ref/layout.ts';
import { FETCH, Machine } from '../ref/machine.ts';
import type { Golden } from '../ref/golden.ts';

export interface Translation {
  wgsl: string;            // fn hot(id) and its helpers
  /** [page of golden RAM] -> start of its 1024 entries in here (0: none), then [page] -> its virtual page, then pc at every
   *  PATH-th step of the golden run, then the entries, one per instruction: trace that starts there | its steps << 16. */
  table: Uint32Array;
  traces: number; instructions: number;
  coverage: number;        // share of the golden run's steps at translated instructions
}
export const PATH = 8192;  // steps between two checks that a machine is still on the golden control flow
const MAX = 64;            // instructions per trace
const sx = (v: number, bits: number) => (v << (32 - bits)) >> (32 - bits);
const u = (v: number) => `${v >>> 0}u`;

interface Site { pc: number; word: number; page: number; count: number; next: Map<number, number> }
interface Trace { head: Site; body: Site[]; loops: boolean }

const known = (i: number): boolean => {
  const op = i & 127, f3 = i >>> 12 & 7, f7 = i >>> 25;
  switch (op) {
    case 0x37: case 0x17: return true;
    case 0x6f: return (i >>> 21 & 1) === 0;                        // a misaligned target traps
    case 0x67: return f3 === 0;
    case 0x63: return f3 !== 2 && f3 !== 3 && (i >>> 8 & 1) === 0;
    case 0x03: return f3 !== 3 && f3 < 6;
    case 0x23: return f3 < 3;
    case 0x13: return (f3 !== 1 || f7 === 0) && (f3 !== 5 || f7 === 0 || f7 === 32);
    case 0x33: return f7 === 0 || f7 === 1 || f7 === 32 && (f3 === 0 || f3 === 5);
    case 0x0f: return f3 < 2;
    default: return false;
  }
};

/** One trace as a `case`. Registers are read once, results are written back right before an exit that could need them. */
function emit(t: Trace, id: number): string {
  const val = new Map<number, string>(), konst = new Map<string, number>(), dirty = new Set<number>(), based = new Map<string, { lo: number; hi: number; load: boolean; store: boolean }>();
  let o = '', names = 0, k = 0;
  const reg = (r: number) => { if (!r) return '0u'; let v = val.get(r); if (!v) { v = `r${r}`; o += `let ${v} = XW[${r * 64}u + LID];\n`; val.set(r, v); } return v; };
  const set = (r: number, e: string, c?: number) => {
    if (!r) return;
    const v = `v${names++}`; o += `let ${v} = ${c === undefined ? e : u(c)};\n`; if (c !== undefined) konst.set(v, c >>> 0);
    val.set(r, v); dirty.add(r);
  };
  const flush = () => { for (const r of dirty) o += `XW[${r * 64}u + LID] = ${val.get(r)};\n`; dirty.clear(); };
  const exit = (pc: string, steps: number) => `s_PC = ${pc}; fuel -= ${steps}u; break;`;
  const giveUp = (pc: number, steps: number) => `gave_up = true; ${exit(u(pc), steps)}`;  // the interpreter does the instruction at pc
  const num = (e: string) => e === '0u' ? 0 : konst.get(e);

  // Memory accesses with the same base value share one TLB lookup: find each base's range of offsets first.
  const plan: ({ key: string; off: number } | undefined)[] = [], version = new Uint32Array(32);
  t.body.forEach(({ word: i }) => {
    const op = i & 127, a = i >>> 15 & 31, rd = i >>> 7 & 31, f3 = i >>> 12 & 7, store = op === 0x23;
    if (op === 0x03 || store) {
      const off = store ? (i >> 25) << 5 | rd : i >> 20, key = `${a}.${version[a]}.${f3 & 3}.${off & ((1 << (f3 & 3)) - 1)}`, end = off + (1 << (f3 & 3)) - 1;
      const p = based.get(key) ?? { lo: off, hi: end, load: false, store: false };
      p.lo = Math.min(p.lo, off); p.hi = Math.max(p.hi, end); if (store) p.store = true; else p.load = true;
      based.set(key, p); plan.push({ key, off });
    } else plan.push(undefined);
    if (op !== 0x63 && !store && op !== 0x0f) version[rd]++;
  });
  const ready = new Map<string, string>();

  t.body.forEach((site, n) => {
    const { pc, word: i } = site, op = i & 127, rd = i >>> 7 & 31, f3 = i >>> 12 & 7, ra = i >>> 15 & 31, rb = i >>> 20 & 31, f7 = i >>> 25;
    const next = n + 1 < t.body.length ? t.body[n + 1].pc : t.loops ? t.head.pc : undefined;
    if (op === 0x37) set(rd, '', i & 0xfffff000);
    else if (op === 0x17) set(rd, '', pc + (i & 0xfffff000));
    else if (op === 0x13 || op === 0x33) {
      const R = op === 0x33, a = reg(ra), y = R ? reg(rb) : u(i >> 20), sh = R ? `(${y} & 31u)` : u(rb), s = (e: string) => `bitcast<i32>(${e})`, ca = num(a);
      if (R && f7 === 1) set(rd, [`${a} * ${y}`, `mulhu(${a}, ${y}) - (${a} >> 31u) * ${y} - (${y} >> 31u) * ${a}`, `mulhu(${a}, ${y}) - (${a} >> 31u) * ${y}`, `mulhu(${a}, ${y})`, `h_div(${a}, ${y})`, `h_divu(${a}, ${y})`, `h_rem(${a}, ${y})`, `h_remu(${a}, ${y})`][f3]);
      else if (!R && f3 === 0 && ca !== undefined) set(rd, '', ca + (i >> 20));
      else if (!R && f3 === 0 && i >> 20 === 0) { if (rd) { val.set(rd, a); dirty.add(rd); } }
      else set(rd, [R && f7 ? `${a} - ${y}` : `${a} + ${y}`, `${a} << ${sh}`, `u32(${s(a)} < ${s(y)})`, `u32(${a} < ${y})`, `${a} ^ ${y}`, f7 ? `bitcast<u32>(${s(a)} >> ${sh})` : `${a} >> ${sh}`, `${a} | ${y}`, `${a} & ${y}`][f3]);
    } else if (op === 0x03 || op === 0x23) {
      const store = op === 0x23, { key, off } = plan[n]!, p = based.get(key)!, a = reg(ra), b = store ? reg(rb) : '';
      let page = ready.get(key);
      if (!page) {   // look the page up once; anything but an aligned hit for the whole range goes to the interpreter
        flush();
        page = `p${names++}`; ready.set(key, page);
        const al = (1 << (f3 & 3)) - 1;
        o += `let ${page}a = ${a} + ${u(p.lo)}; let ${page}v = ${page}a >> 12u; let ${page}t = ${page}v | CTXD;\n`;
        const bad = [`((${page}a & 4095u) + ${u(p.hi - p.lo)}) > 4095u`];
        if (al) bad.push(`((${a} + ${u(off)}) & ${u(al)}) != 0u`);
        if (p.load) { o += `let ${page}l = (TLB_LOAD + (${page}v & TLB_LM)) * 64u + LID;\n`; bad.push(`TT[${page}l] != ${page}t`); }
        if (p.store) { o += `let ${page}s = (TLB_STORE + (${page}v & TLB_SM)) * 64u + LID;\n`; bad.push(`TT[${page}s] != ${page}t`); }
        o += `if (${bad.join(' || ')}) { ${giveUp(pc, k)} }\n`;
        // byte offset in the page, and the page's place in `ram`
        o += `let ${page}o = ${page}a & 4095u;\n` + (p.load ? `let ${page}r = TB[${page}l];\n` : '') + (p.store ? `let ${page}w = TB[${page}s];\n` : '');
      }
      const at = off === p.lo ? `${page}o` : `(${page}o + ${u(off - p.lo)})`, ix = `[${page}r + (${at} >> 2u)]`, w = f3 & 3;
      if (store) {
        // The loop detector must know whether a store changed anything; in user mode it already assumes that.
        const q = `q${names++}`, to = w === 2 ? b : `insertBits(ram[${q}], ${b}, (${at} & 3u) * 8u, ${8 << w}u)`;
        o += `let ${q} = ${page}w + (${at} >> 2u);\n` + (t.head.pc >>> 31 ? `if (ram[${q}] != ${to}) { LL_DIRTY = true; ram[${q}] = ${to}; }\n` : `ram[${q}] = ${to};\n`);
      } else if (w === 2) set(rd, `ram${ix}`);
      else set(rd, f3 & 4 ? `extractBits(ram${ix}, (${at} & 3u) * 8u, ${8 << w}u)` : `bitcast<u32>(extractBits(bitcast<i32>(ram${ix}), (${at} & 3u) * 8u, ${8 << w}u))`);
    } else if (op === 0x63) {
      const t = pc + sx((i >>> 31) << 12 | (i >>> 7 & 1) << 11 | (i >>> 25 & 63) << 5 | (i >>> 8 & 15) << 1, 13), a = reg(ra), b = reg(rb), s = (e: string) => `bitcast<i32>(${e})`;
      const taken = next === t >>> 0 && next !== pc + 4;
      flush();
      const c = f3 < 2 ? `${a} ${(f3 === 0) !== taken ? '==' : '!='} ${b}` : `${f3 & 2 ? a : s(a)} ${(f3 & 1) === 0 !== taken ? '<' : '>='} ${f3 & 2 ? b : s(b)}`;
      if (next !== undefined) o += `if (${c}) { ${exit(u(taken ? pc + 4 : t), k + 1)} }\n`;
      else { k++; o += `s_PC = select(${u(pc + 4)}, ${u(t)}, ${c}); fuel -= ${k}u; break;\n`; return; }
    } else if (op === 0x6f) set(rd, '', pc + 4);
    else if (op === 0x67) {
      const t = `t${names++}`, a = reg(ra);
      o += `let ${t} = (${a} + ${u(i >> 20)}) & 0xfffffffeu;\n`;
      flush();
      if (next !== undefined) { o += `if (${t} != ${u(next)}) { ${giveUp(pc, k)} }\n`; set(rd, '', pc + 4); }
      else { o += `if ((${t} & 2u) != 0u) { ${giveUp(pc, k)} }\n`; set(rd, '', pc + 4); flush(); k++; o += `s_PC = ${t}; fuel -= ${k}u; break;\n`; return; }
    }
    k++;
    if (n + 1 === t.body.length) {
      flush();
      if (t.loops) o += `fuel -= ${k}u;\nif (fuel < ${k}u) { s_PC = ${u(t.head.pc)}; break; }\n`;
      else { const j = op === 0x6f ? pc + sx((i >>> 31) << 20 | (i >>> 12 & 255) << 12 | (i >>> 20 & 1) << 11 | (i >>> 21 & 1023) << 1, 21) : pc + 4; o += `s_PC = ${u(j)}; fuel -= ${k}u; break;\n`; }
    }
  });
  return `case ${id}u: { ${t.loops ? 'loop {' : ''}\n${o}${t.loops ? '}' : ''} }\n`;
}

const HELPERS = `
fn h_divu(a: u32, b: u32) -> u32 { return select(a / max(b, 1u), 0xffffffffu, b == 0u); }
fn h_remu(a: u32, b: u32) -> u32 { return a - (a / max(b, 1u)) * b; }
fn h_div(a: u32, b: u32) -> u32 { let q = u32(abs(sx(a))) / max(u32(abs(sx(b))), 1u); return select(select(q, 0u - q, ((a ^ b) >> 31u) != 0u), 0xffffffffu, b == 0u); }
fn h_rem(a: u32, b: u32) -> u32 { let d = u32(abs(sx(b))); let n = u32(abs(sx(a))); let m = n - (n / max(d, 1u)) * d; return select(m, 0u - m, (a >> 31u) != 0u); }
`;

/** Runs the golden run once and translates about `budget` instructions of its hottest code. */
export function translate(g: Golden, budget: number): Translation {
  if (g.states[S.FLAGS] & F_RVC) throw new Error('no GPU translation of 16-bit instructions');
  const m = new Machine(g.pages * 4096), s = m.s;
  s.set(g.states.subarray(0, S.WORDS)); m.ram.set(g.base); m.io.set(g.io);
  m.io[IO.TX_HEAD] = s[S.TXH]; m.io[IO.RX_TAIL] = s[S.RXT];
  s[S.RAM_BASE] = 0; s[S.PMAP_BASE] = 0xffffffff;
  // Count every step by (virtual address, physical page).
  const sites = new Map<number, Site>(), path: number[] = [], entries = new Set<Site>();
  let at = -1, satp = 0, priv = 0, page = -1, last: Site | undefined;
  for (let n = 0; n < g.total; n++) {
    const pc = s[S.PC];
    if (n % PATH === 0) path.push(pc);
    let q: Site | undefined;
    if (!s[S.WFI]) {
      if (pc >>> 12 !== at || s[S.SATP] !== satp || s[S.PRIV] !== priv) { at = pc >>> 12; satp = s[S.SATP]; priv = s[S.PRIV]; const pa = m.translate(pc, FETCH) - MAP.RAM; page = pa >= 0 && pa < g.pages * 4096 ? pa >>> 12 : -1; }
      if (page >= 0) {
        const key = page * 0x100000000 + pc, word = m.ram[(page << 10) + ((pc & 4095) >>> 2)];
        q = sites.get(key);
        if (!q) sites.set(key, q = { pc, word, page, count: 0, next: new Map() });
        q.count++;
        if (!last || pc !== last.pc + 4 || !known(last.word)) entries.add(q);
      }
    }
    if (last && q) last.next.set(q.pc, (last.next.get(q.pc) ?? 0) + 1);
    last = q;
    m.run(1);
  }
  const site = (page: number, pc: number) => sites.get(page * 0x100000000 + pc);
  // Traces, hottest entry first. Exits and what follows an untranslatable instruction are entries too.
  const heap = [...entries].filter((e) => known(e.word)).sort((a, b) => b.count - a.count), traces: Trace[] = [], heads = new Set<Site>(), covered = new Set<Site>();
  let instructions = 0;
  for (const head of heap) {
    if (instructions >= budget) break;
    if (heads.has(head)) continue;
    const body: Site[] = [], inside = new Set<Site>();
    let q: Site | undefined = head, loops = false;
    while (q && body.length < MAX && known(q.word) && !inside.has(q)) {
      if (body.length >= 8 && heads.has(q)) break;
      body.push(q); inside.add(q); covered.add(q);
      let to = -1, best = 0;
      for (const [pc, c] of q.next) if (c > best) { best = c; to = pc; }
      if (to >>> 12 !== head.pc >>> 12) break;
      if (to === head.pc) { loops = true; break; }
      const n = site(head.page, to);
      if (!n || n.count * 8 < head.count) break;
      q = n;
    }
    heads.add(head); instructions += body.length;
    traces.push({ head, body, loops });
  }
  // Which pages (base or pool) hold a trace's instructions? A physical page can have several golden versions.
  const np = g.pages + g.pool.length / 1024, of = new Map<number, Trace[]>();
  for (const t of traces) of.set(t.head.page, [...(of.get(t.head.page) ?? []), t]);
  const table = [...new Array<number>(np * 2).fill(0), ...path], ids = new Map(traces.map((t, i) => [t, i + 1]));
  for (const [p, ts] of of) {
    const versions = new Set<number>([0]);
    for (let k = 0; k < g.k; k++) versions.add(g.pmaps[k * g.pages + p]);
    for (const e of versions) {
      const words = e ? g.pool.subarray((e - 1) * 1024, e * 1024) : g.base.subarray(p * 1024, (p + 1) * 1024), at = e ? g.pages + e - 1 : p;
      // One virtual address per page: the one with the most steps.
      const sum = new Map<number, number>();
      for (const t of ts) if (t.body.every((q) => words[(q.pc & 4095) >>> 2] === q.word)) sum.set(t.head.pc >>> 12, (sum.get(t.head.pc >>> 12) ?? 0) + t.head.count);
      const vpn = [...sum].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (vpn === undefined) continue;
      table[at] = table.length; table[np + at] = vpn;
      const row = new Array(1024).fill(0);
      for (const t of ts) if (t.head.pc >>> 12 === vpn && t.body.every((q) => words[(q.pc & 4095) >>> 2] === q.word)) row[(t.head.pc & 4095) >>> 2] = ids.get(t)! | t.body.length << 16;
      for (const x of row) table.push(x);
    }
  }
  let steps = 0;
  for (const q of covered) steps += q.count;
  return {
    wgsl: `${HELPERS}const HOT: bool = true;\nconst HOT_PAGES: u32 = ${np}u;\nconst HOT_PATHS: u32 = ${path.length}u;\nconst PATH: u32 = ${PATH}u;\n@group(0) @binding(7) var<storage, read> TBL: array<u32>;\nfn hot(id: u32) {\nswitch (id) {\n${traces.map((t) => emit(t, ids.get(t)!)).join('')}default: {} }\n}\n`,
    table: Uint32Array.from(table), traces: traces.length, instructions, coverage: steps / g.total,
  };
}
