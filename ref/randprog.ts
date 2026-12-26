// Generator of valid random RV32IMA(+Zicsr, privileged) programs for differential testing. Each program
// loops forever over a random body; traps go to a handler that skips the faulting instruction, so the
// stream keeps going through illegal instructions, misaligned jumps, privilege changes, timer interrupts,
// UART/CLINT/PLIC accesses and CSR churn. Deterministic per seed.
import { Machine } from './machine.ts';
import { S, MAP, F_RVC } from './layout.ts';
import { expand } from './compressed.ts';

export const RAND_RAM = 64 * 1024;
const DATA = 0x8000c000;      // x30: data base, loads/stores use x30 ± 2 KiB
const CODE_MAX_WORDS = 0x2c00; // code stays below the data window (0x8000b000)

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return (n: number) => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % n; };
}

const rtype = (f7: number, rs2: number, rs1: number, f3: number, rd: number, op: number) =>
  ((f7 << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | op) >>> 0;
const itype = (imm: number, rs1: number, f3: number, rd: number, op: number) => (((imm & 0xfff) << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | op) >>> 0;
const stype = (imm: number, rs2: number, rs1: number, f3: number) =>
  ((((imm >> 5) & 0x7f) << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) | ((imm & 31) << 7) | 0x23) >>> 0;
const btype = (off: number, rs2: number, rs1: number, f3: number) =>
  ((((off >> 12) & 1) << 31) | (((off >> 5) & 0x3f) << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) | (((off >> 1) & 0xf) << 8) | (((off >> 11) & 1) << 7) | 0x63) >>> 0;
const jtype = (off: number, rd: number) =>
  ((((off >> 20) & 1) << 31) | (((off >> 1) & 0x3ff) << 21) | (((off >> 11) & 1) << 20) | (((off >> 12) & 0xff) << 12) | (rd << 7) | 0x6f) >>> 0;
const utype = (imm20: number, rd: number, op: number) => (((imm20 & 0xfffff) << 12) | (rd << 7) | op) >>> 0;

/** li rd, v as lui+addi. */
function li(rd: number, v: number): number[] {
  const lo = (v << 20) >> 20, hi = ((v - lo) >>> 12) & 0xfffff;
  return [utype(hi, rd, 0x37), itype(lo, rd, 0, rd, 0x13)];
}

const INTERESTING = [0, 1, -1, 0x7fffffff, 0x80000000, 0xffff, 0x8000, 0x7ff, 0xfffff800, 2, 31, 32];
const CSRS_RW = [0x340, 0x140, 0x343, 0x143, 0x142, 0x342, 0x180, 0x302, 0x303, 0x304, 0x344, 0x104, 0x144, 0x106, 0x306,
  0x300, 0x100, 0xb00, 0xb02, 0xb80, 0xb82, 0x3a0, 0x3b0, 0x3a1, 0x7a0];
const CSRS_RO = [0xc00, 0xc01, 0xc02, 0xc80, 0xc81, 0xc82, 0x301, 0xf14, 0xf11, 0xc03, 0x123, 0x7c0];

// Paging mode: Sv32 tables at L1 = 0x8000b000, L0 = 0x8000c000, both inside the x30 data window, so ordinary
// stores rewrite live PTEs: L0 entries, and L1[0x200] (at x30 - 2048), the superpage the code runs from.
// Identity superpages cover RAM and the devices; VA 0x40000000..0x4000ffff goes through L0 entries with random
// flags, some of which map the page tables themselves. x27 = satp value, x26 = the code superpage's PTE,
// x25 = VA base for paged accesses.
const L1 = 0x8000b000, L0 = 0x8000c000, PAGED_VA = 0x40000000;
const SATP_ON = (0x80000000 | (L1 >>> 12)) >>> 0;

/** Trap handler of programs with 16-bit instructions: skips two bytes, so that the second half of an instruction runs too as
 *  whatever it looks like. After a jump to nowhere it goes on somewhere in the body (the
 *  cycle counter says where), with the reserved registers restored by `fix`. */
function handlerC(cause: number, epc: number, scratch: number, body: number, fix: number[], rest: number[]): number[] {
  const again = [...li(30, body), itype(0xc00, 0, 2, 31, 0x73), itype(0x7fe, 31, 7, 31, 0x13), itype(2, 31, 1, 31, 0x13), rtype(0, 30, 31, 0, 30, 0x33), itype(scratch, 30, 1, 0, 0x73), ...fix, itype(scratch, 0, 2, 31, 0x73)];
  return [itype(cause, 0, 2, 31, 0x73), itype(-12, 31, 0, 31, 0x13), btype(6 * 4, 0, 31, 0), itype(11, 31, 0, 31, 0x13), btype(4 * 4, 0, 31, 0),
    itype(epc, 0, 2, 31, 0x73), itype(2, 31, 0, 31, 0x13), jtype((again.length + 1) * 4, 0), ...again, itype(epc, 31, 1, 0, 0x73), ...rest];
}

/** Jumps back or anywhere: in the wrong place it would shorten the program to a small loop. */
const strays = (i: number) => (i & 0x7f) === 0x67 || ((i & 0x7f) === 0x6f && (i >>> 31 === 1 || i >>> 12 === 0)) || ((i & 0x7f) === 0x63 && (i >>> 31 === 1 || (i & 0xfe000f80) === 0));

/** A random 16-bit instruction that keeps the reserved registers (dst < `limit`) and jumps only forward, not far. */
function randomC(r: (n: number) => number, limit: number): number {
  for (;;) {
    const h = r(0x10000), i = expand(h), op = i & 0x7f, rd = i >>> 7 & 31;
    if ((h & 3) === 3 || (i === 0 && r(8))) continue;
    if (strays(i) || (op === 0x6f && ((i >>> 21 & 0x3ff) > 32 || i >>> 20 & 1))) continue;
    if (op !== 0x63 && op !== 0x23 && rd >= limit) continue;
    return h;
  }
}

export function randomProgram(seed: number, bodyLen = 3000, opts: { paging?: boolean; rvc?: boolean } = {}): Machine {
  const r = rng(seed);
  const pick = <T>(a: T[]) => a[r(a.length)];
  const reg = () => r(32);
  const paging = !!opts.paging, rvc = !!opts.rvc;
  // x1..x29 (paging: x1..x24); x30 = data base, x31 = trap handlers' scratch, paging: x25..x27 reserved
  const dst = () => 1 + r(paging ? 24 : 29);
  const w: number[] = [];
  const codePte = ((((MAP.RAM >>> 12) << 10) | 0xcf | (paging && r(2) ? 0x10 : 0)) >>> 0);

  // Prologue: trap vectors, data base, sepc, random registers.
  const handlerAt = 3 + 3 + 2 + 3 + 29 * 2 + 1;  // index of the M handler: after the prologue below
  w.push(...li(31, MAP.RAM + handlerAt * 4)); w.push(itype(0x305, 31, 1, 0, 0x73));            // csrw mtvec
  const mLen = rvc ? 40 : 9, sLen = rvc ? 32 : 4;
  w.push(...li(31, MAP.RAM + (handlerAt + mLen) * 4)); w.push(itype(0x105, 31, 1, 0, 0x73));   // csrw stvec
  w.push(...li(30, DATA));
  const bodyAt = handlerAt + mLen + sLen;
  w.push(...li(31, MAP.RAM + bodyAt * 4)); w.push(itype(0x141, 31, 1, 0, 0x73));               // csrw sepc
  for (let i = 1; i <= 29; i++) {
    const v = paging && i === 27 ? SATP_ON : paging && i === 26 ? codePte : paging && i === 25 ? PAGED_VA + (r(16) << 12) : r(3) ? pick(INTERESTING) : r(0x7fffffff) * (r(2) ? 1 : -1);
    w.push(...li(i, v));
  }
  w.push(jtype((bodyAt - w.length) * 4, 0));
  if (w.length !== handlerAt) throw new Error('prologue layout');
  // M handler: skip the instruction, return to M (paging mode: clear MPP[1], i.e. return to S, or U if from U).
  if (rvc) {
    const body = MAP.RAM + bodyAt * 4, fix = [...li(30, DATA), ...(paging ? [...li(27, SATP_ON), ...li(26, codePte), ...li(25, PAGED_VA)] : [])];
    const calm = [itype(0x180, 0, 1, 0, 0x73), utype(1, 31, 0x37), itype(-0x800, 31, 0, 31, 0x13), itype(0x300, 31, 2, 0, 0x73)];  // paging off, return to S-mode
    const pad = (h: number[], n: number) => { if (h.length > n) throw new Error('handler too long'); return [...h, ...Array(n - h.length).fill(0)]; };
    w.push(...pad(handlerC(0x342, 0x341, 0x340, body, [...fix, ...(paging ? calm : [])], paging ? [utype(1, 31, 0x37), itype(0x300, 31, 3, 0, 0x73), 0x30200073]
      : [utype(2, 31, 0x37), itype(-0x800, 31, 0, 31, 0x13), itype(0x300, 31, 2, 0, 0x73), 0x30200073]), mLen));
    w.push(...pad(handlerC(0x142, 0x141, 0x140, body, fix, [0x10200073]), sLen));
  } else if (paging) w.push(itype(0x341, 0, 2, 31, 0x73), itype(4, 31, 0, 31, 0x13), itype(0x341, 31, 1, 0, 0x73),
    utype(1, 31, 0x37), itype(0x300, 31, 3, 0, 0x73), 0x30200073, 0, 0, 0);
  else w.push(itype(0x341, 0, 2, 31, 0x73), itype(4, 31, 0, 31, 0x13), itype(0x341, 31, 1, 0, 0x73),
    utype(2, 31, 0x37), itype(-0x800, 31, 0, 31, 0x13), itype(0x300, 31, 2, 0, 0x73), 0x30200073, 0, 0);
  // S handler: skip the instruction, return.
  if (!rvc) w.push(itype(0x141, 0, 2, 31, 0x73), itype(4, 31, 0, 31, 0x13), itype(0x141, 31, 1, 0, 0x73), 0x10200073);
  if (w.length !== bodyAt) throw new Error('handler layout');

  const end = bodyAt + bodyLen;
  const fwd = () => { const k = 1 + r(8); return Math.min(k, end - w.length) * 4 + (r(16) === 0 ? 2 : 0); };
  while (w.length < end - 4) {
    const k = r(100);
    if (k < 20) w.push(rtype(pick([0, 0, 0x20]), reg(), reg(), r(8), dst(), 0x33) & (r(2) ? 0xffffffff : 0xbfffffff));
    else if (k < 30) w.push(rtype(1, reg(), reg(), r(8), dst(), 0x33));
    else if (k < 42) {
      const f3 = pick([0, 2, 3, 4, 6, 7, 1, 5]);
      const imm = f3 === 1 ? r(32) : f3 === 5 ? r(32) | (r(2) << 10) : r(4096);
      w.push(itype(imm, reg(), f3, dst(), 0x13));
    } else if (k < 45) w.push(utype(r(1 << 20), dst(), r(2) ? 0x37 : 0x17));
    else if (k < 55) {
      if (paging && r(2)) { if (r(3) === 0) w.push(utype((PAGED_VA >>> 12) + r(16), 25, 0x37)); w.push(itype(r(4096), 25, pick([0, 1, 2, 4, 5]), dst(), 0x03)); }
      else w.push(itype(r(4096), 30, pick([0, 1, 2, 4, 5]), dst(), 0x03));
    } else if (k < 63) {
      if (paging && r(3) === 0) w.push(stype(r(4) ? r(16) * 4 : r(4096) - 2048, reg(), r(2) ? 30 : 25, r(4) ? 2 : r(2)));  // PTE words / paged page
      else w.push(stype(r(4096) - 2048, reg(), 30, r(3)));
    }
    else if (paging && k < 66 && r(2)) { // paged access: move x25 to one of the 16 L0 pages, then load or store
      w.push(utype((PAGED_VA >>> 12) + r(16), 25, 0x37));
      if (r(2)) w.push(stype(r(4096) - 2048, reg(), 25, r(3))); else w.push(itype(r(4096), 25, pick([0, 1, 2, 4, 5]), dst(), 0x03));
    } else if (paging && k < 68 && r(2)) w.push(itype(0x180, r(4) ? 27 : 0, 1, 0, 0x73)); // csrw satp, x27 / x0
    else if (paging && k < 68) w.push(stype(-2048, r(4) ? 26 : reg(), 30, 2));                // rewrite the code superpage PTE
    else if (k < 66) { // AMO
      w.push(itype((r(4096) - 2048) & ~3, 30, 0, 29, 0x13));
      w.push(rtype((pick([1, 0, 4, 12, 8, 16, 20, 24, 28]) << 2) | r(4), reg(), 29, 2, dst(), 0x2f));
    } else if (k < 68) { // LR/SC pair
      w.push(itype((r(4096) - 2048) & ~3, 30, 0, 29, 0x13));
      w.push(rtype(2 << 2, 0, 29, 2, dst(), 0x2f));
      if (r(2)) w.push(itype(r(4096), 30, 2, dst(), 0x03));
      w.push(rtype(3 << 2, reg(), 29, 2, dst(), 0x2f));
    } else if (k < 76) w.push(btype(fwd(), reg(), reg(), pick([0, 1, 4, 5, 6, 7])));
    else if (k < 78) w.push(jtype(fwd(), r(4) ? dst() : 0));
    else if (k < 79) { w.push(utype(0, 28, 0x17)); w.push(itype(fwd() + 4, 28, 0, dst(), 0x67)); }
    else if (k < 86) { // CSR
      const f3 = pick([1, 2, 3, 5, 6, 7]);
      const csr = r(3) ? pick(CSRS_RW) : pick(CSRS_RO);
      w.push(itype(csr, f3 & 4 ? r(32) : reg(), f3, r(4) ? dst() : 0, 0x73));
    } else if (k < 88) w.push(pick([0x00000073, 0x00100073, 0x0000000f, 0x0000100f, 0x12000073]));       // ecall ebreak fence fence.i sfence
    else if (k < 89) w.push(pick([0x30200073, 0x10200073]));                                               // mret / sret
    else if (k < 91) w.push(r(2) ? (r(0xffffffff) & ~3) | r(3) : itype(r(4096), reg(), r(8), dst(), pick([0x07, 0x27, 0x53, 0x0b])));
    else if (k < 94) { // UART: THR writes and register reads
      w.push(utype(MAP.UART >>> 12, 29, 0x37));
      if (r(2)) w.push(stype(r(8), reg(), 29, 0)); else w.push(itype(r(8), 29, 4, dst(), 0x03));
    } else if (k < 96) { // CLINT: timer compare / msip
      w.push(utype(MAP.CLINT >>> 12, 29, 0x37));
      w.push(utype(4, 28, 0x37)); w.push(rtype(0, 28, 29, 0, 29, 0x33));               // x29 = CLINT + 0x4000
      w.push(stype(r(2) * 4, reg(), 29, 2));
    } else if (k < 98) { // PLIC regs
      w.push(utype(MAP.PLIC >>> 12, 29, 0x37));
      const off = pick([40, 0x1000, 0x2000, 0x2080]);
      w.push(utype(off >>> 12, 28, 0x37)); w.push(rtype(0, 28, 29, 0, 29, 0x33));
      if (r(2)) w.push(stype(off & 0xfff, reg(), 29, 2)); else w.push(itype(off & 0xfff, 29, 2, dst(), 0x03));
    } else w.push(...li(dst(), pick(INTERESTING)));
  }
  if (rvc) {
    // About as many 16-bit instructions in between: half of the 32-bit ones now start in the middle of a word.
    let jump = 0;
    const h: number[] = [], max = (Math.min(CODE_MAX_WORDS, end + bodyLen) - bodyAt - 8) * 2;
    // Leaves an instruction out if its second half, taken as the start of an instruction, would stray.
    const put = (...n: number[]) => {
      const t = [...h, ...n], at = h.length;
      for (let p = Math.max(0, at - 1); p < t.length; p++) if (p !== at && strays((t[p] & 3) !== 3 ? expand(t[p]) : (t[p] | (t[p + 1] ?? 0) << 16) >>> 0)) return;
      h.push(...n);
    };
    for (const i of w.splice(bodyAt)) {
      if (h.length > max) break;
      put(i & 0xffff, i >>> 16);
      while (r(2)) {
        if (r(8) || h.length - jump < 16) { put(randomC(r, paging ? 25 : 30)); continue; }
        jump = h.length;                 // auipc x28, 0; c.addi x28, 8 to 28; c.jr or c.jalr x28: never onto the next of these
        const at = utype(0, 28, 0x17);
        h.push(at & 0xffff, at >>> 16, 0x0e01 | (8 + 2 * r(11)) << 2, 0x8e02 | r(2) << 12);
      }
    }
    if (h.length & 1) h.push(0x0001);
    for (let i = 0; i < h.length; i += 2) w.push((h[i] | h[i + 1] << 16) >>> 0);
  } else while (w.length < end) w.push(itype(0, 0, 0, 0, 0x13));
  w.push(jtype((bodyAt - w.length) * 4, 0));
  if (w.length > CODE_MAX_WORDS) throw new Error('program too long');

  const m = new Machine(RAND_RAM, rvc ? F_RVC : 0);
  m.ram.set(w);
  for (let i = 0; i < 4096; i++) m.ram[(DATA - MAP.RAM - 2048) / 4 + i] = r(0xffffffff) ^ (r(0x10000) << 16);
  if (paging) {
    const pte = (pa: number, f: number) => (((pa >>> 12) << 10) | f) >>> 0;
    const l1 = (L1 - MAP.RAM) / 4, l0 = (L0 - MAP.RAM) / 4;
    m.ram.fill(0, l1, l1 + 1024); m.ram.fill(0, l0 + 16, l0 + 1024);
    for (const pa of [MAP.UART, MAP.CLINT, MAP.PLIC]) m.ram[l1 + (pa >>> 22)] = pte(pa, 0xcf | (r(2) * 0x10));
    m.ram[l1 + (MAP.RAM >>> 22)] = codePte;
    m.ram[l1 + (PAGED_VA >>> 22)] = pte(L0, 1);
    for (let i = 0; i < 16; i++) {
      const page = r(4) ? 11 + r(5) : r(16);                     // mostly data / page-table pages
      m.ram[l0 + i] = pte(MAP.RAM + page * 4096, r(8) ? (0xc1 | (r(8) << 1) | (r(2) << 4)) : r(256));
    }
  }
  m.s[S.PC] = MAP.RAM;
  return m;
}

/** One machine for every way that two software-set interrupts can meet: who may take them (mideleg), in which mode, with interrupts on or off. */
export function interruptMachines(): Machine[] {
  const out: Machine[] = [];
  for (const priv of [0, 1, 3]) for (const deleg of [0, 0x2, 0x20, 0x22]) for (const on of [0, 0x2, 0x8, 0xa]) for (const pend of [0x2, 0x20, 0x22]) {
    const m = new Machine(0x10000), s = m.s;
    m.ram.fill(0x13);  // nop
    s[S.PC] = 0x80000000; s[S.PRIV] = priv; s[S.MSTATUS] = on; s[S.MIDELEG] = deleg; s[S.MIE] = 0x22; s[S.MIP] = pend;
    s[S.MTVEC] = 0x80001000; s[S.STVEC] = 0x80002000;
    out.push(m);
  }
  return out;
}
