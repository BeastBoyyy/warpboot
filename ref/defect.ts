// A defective arithmetic unit: one wire of its circuit is stuck at 0 or 1, in every instruction that uses the unit.
// The circuits are written out gate by gate, one word of wires at a time: a 32-bit Kogge-Stone adder (ADD, SUB, ADDI), a
// right shifter of five stages with bit reversal for left shifts, a logic unit (XOR, OR, AND) and a 32 x 32 carry-save array
// multiplier (its final addition and the sign correction are free of faults). Address, branch and compare logic has its
// own circuits here, without faults. Only this reference and native/src/defect.rs know defects; the GPU cores do not.

/** State words (free ones in ref/layout.ts): the defect, 0 = none, and if not 0 the satp value of the one process that suffers from it. */
export const DEFECT = 93, DEFECT_SATP = 94;
/** Fault targets of a campaign: from this step on the mask is the defect, for the whole machine or for the process now running. */
export const T_DEFECT = 33, T_DEFECT_PROCESS = 34;

export const UNITS = ['adder', 'shifter', 'logic', 'multiplier'] as const;
export interface Wire { unit: number; stage: number; bit: number; kind: number; value: number }
export const encode = (w: Wire) => (w.unit + 1 | w.stage << 3 | w.bit << 10 | w.kind << 16 | w.value << 18) >>> 0;
export const decode = (d: number): Wire => ({ unit: (d & 7) - 1, stage: d >>> 3 & 127, bit: d >>> 10 & 63, kind: d >>> 16 & 3, value: d >>> 18 & 1 });
/** Every wire of a unit, stuck at 0 and at 1. */
export function wires(unit: number): number[] {
  const w: number[] = [], add = (stage: number, bit: number, kind: number) => { for (const value of [0, 1]) w.push(encode({ unit, stage, bit, kind, value })); };
  for (let b = 0; b < 32; b++) {
    if (unit === 0) { for (let s = 0; s < 6; s++) { if (s < 5) add(s, b, 0); add(s, b, 1); } add(6, b, 0); }  // kind 0 propagate, 1 generate; stage 6: sum
    if (unit === 1) for (let s = 0; s < 7; s++) add(s, b, 0);                                                // input, five stages, output
    if (unit === 2) for (let s = 0; s < 4; s++) add(s, b, 0);                                                // XOR, OR, AND, output
    if (unit === 3) for (let r = 0; r < 32; r++) for (let k = 0; k < 3; k++) add(r, r + b + (k === 2 ? 1 : 0), k);  // row r: partial product, sum, carry
  }
  return w.filter((d) => decode(d).bit < 64);
}

const reverse = (x: number) => { let r = 0; for (let i = 0; i < 32; i++) r |= (x >>> i & 1) << (31 - i); return r; };

/** The result of register-register or register-immediate instruction `inst` with operands a and y, whose right result is v. */
export function defective(d: number, inst: number, a: number, y: number, v: number): number {
  const w = decode(d), f3 = inst >>> 12 & 7, reg = (inst & 0x7f) === 0x33, f7 = reg ? inst >>> 25 : 0;
  const stuck = (x: number, stage: number, kind = 0) => (stage !== w.stage || kind !== w.kind ? x : w.value ? x | 1 << w.bit : x & ~(1 << w.bit));
  if (reg && f7 === 1) return w.unit === 3 && f3 < 4 ? multiply(w, a, y, f3) : v;
  switch (w.unit) {
    case 0: {
      if (f3 !== 0) return v;
      const sub = reg && f7 === 0x20 ? 1 : 0, b = sub ? ~y : y;
      const p = stuck(a ^ b, 0, 0);
      let G = stuck(a & b, 0, 1) | p & sub, P = p;
      for (let l = 0; l < 5; l++) { const s = 1 << l; G |= P & G << s; P &= P << s; P = stuck(P, l + 1, 0); G = stuck(G, l + 1, 1); }
      return stuck(p ^ (G << 1 | sub), 6) >>> 0;
    }
    case 1: {
      if (f3 !== 1 && f3 !== 5) return v;
      const fill = f3 === 5 && inst >>> 30 & 1 && a >>> 31 ? -1 : 0;
      let x = stuck(f3 === 1 ? reverse(a) : a, 0);
      for (let k = 0; k < 5; k++) { if (y >>> k & 1) x = x >>> (1 << k) | fill << (32 - (1 << k)); x = stuck(x, k + 1); }
      return stuck(f3 === 1 ? reverse(x) : x, 6) >>> 0;
    }
    case 2: {
      if (f3 !== 4 && f3 !== 6 && f3 !== 7) return v;
      return stuck(stuck(v, f3 === 4 ? 0 : f3 === 6 ? 1 : 2), 3) >>> 0;
    }
    default: return v;
  }
}
function multiply(w: Wire, a: number, b: number, f3: number): number {
  const M = (1n << 64n) - 1n, one = 1n << BigInt(w.bit), x = BigInt(a >>> 0);
  const stuck = (v: bigint, row: number, kind: number) => (row !== w.stage || kind !== w.kind ? v : w.value ? v | one : v & (M ^ one));
  let s = 0n, c = 0n;
  for (let r = 0; r < 32; r++) {
    const pp = stuck(b >>> r & 1 ? x << BigInt(r) : 0n, r, 0), t = s ^ c ^ pp;
    c = stuck((s & c | s & pp | c & pp) << 1n & M, r, 2);
    s = stuck(t, r, 1);
  }
  const p = s + c & M;
  if (f3 === 0) return Number(p & 0xffffffffn);
  return (Number(p >> 32n) - (f3 < 3 && a >>> 31 ? b : 0) - (f3 === 1 && b >>> 31 ? a : 0)) >>> 0;
}
