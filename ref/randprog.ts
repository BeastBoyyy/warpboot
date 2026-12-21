// Generator of valid random RV32IMA(+Zicsr, privileged) programs for differential testing. Each program
// loops forever over a random body; traps go to a handler that skips the faulting instruction, so the
// stream keeps going through illegal instructions, misaligned jumps, privilege changes, timer interrupts,
// UART/CLINT/PLIC accesses and CSR churn. Deterministic per seed.
import { Machine } from './machine.ts';
import { S, MAP } from './layout.ts';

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

export function randomProgram(seed: number, bodyLen = 3000): Machine {
  const r = rng(seed);
  const pick = <T>(a: T[]) => a[r(a.length)];
  const reg = () => r(32);
  const dst = () => 1 + r(29); // x1..x29; x30 = data base, x31 = trap handlers' scratch
  const w: number[] = [];

  // Prologue: trap vectors, data base, sepc, random registers.
  const handlerAt = 3 + 3 + 2 + 3 + 29 * 2 + 1;  // index of the M handler: after the prologue below
  w.push(...li(31, MAP.RAM + handlerAt * 4)); w.push(itype(0x305, 31, 1, 0, 0x73));            // csrw mtvec
  w.push(...li(31, MAP.RAM + (handlerAt + 9) * 4)); w.push(itype(0x105, 31, 1, 0, 0x73));      // csrw stvec
  w.push(...li(30, DATA));
  const bodyAt = handlerAt + 9 + 4;
  w.push(...li(31, MAP.RAM + bodyAt * 4)); w.push(itype(0x141, 31, 1, 0, 0x73));               // csrw sepc
  for (let i = 1; i <= 29; i++) w.push(...li(i, r(3) ? pick(INTERESTING) : r(0x7fffffff) * (r(2) ? 1 : -1)));
  w.push(jtype((bodyAt - w.length) * 4, 0));
  if (w.length !== handlerAt) throw new Error('prologue layout');
  // M handler: skip the instruction, return to M.
  w.push(itype(0x341, 0, 2, 31, 0x73), itype(4, 31, 0, 31, 0x13), itype(0x341, 31, 1, 0, 0x73),
    utype(2, 31, 0x37), itype(-0x800, 31, 0, 31, 0x13), itype(0x300, 31, 2, 0, 0x73), 0x30200073, 0, 0);
  // S handler: skip the instruction, return.
  w.push(itype(0x141, 0, 2, 31, 0x73), itype(4, 31, 0, 31, 0x13), itype(0x141, 31, 1, 0, 0x73), 0x10200073);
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
    else if (k < 55) w.push(itype(r(4096), 30, pick([0, 1, 2, 4, 5]), dst(), 0x03));
    else if (k < 63) w.push(stype(r(4096) - 2048, reg(), 30, r(3)));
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
  while (w.length < end) w.push(itype(0, 0, 0, 0, 0x13));
  w.push(jtype((bodyAt - w.length) * 4, 0));
  if (w.length > CODE_MAX_WORDS) throw new Error('program too long');

  const m = new Machine(RAND_RAM);
  m.ram.set(w);
  for (let i = 0; i < 4096; i++) m.ram[(DATA - MAP.RAM - 2048) / 4 + i] = r(0xffffffff) ^ (r(0x10000) << 16);
  m.s[S.PC] = MAP.RAM;
  return m;
}
