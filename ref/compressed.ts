// The C extension: every 16-bit instruction stands for one 32-bit instruction, so the engines expand it and go on as usual.
// The same function is in native/src/machine.rs and, for the GPU cores, below.

const jal = (rd: number, i: number) => ((i & 0x100000) << 11) | ((i & 0x7fe) << 20) | ((i & 0x800) << 9) | (i & 0xff000) | (rd << 7) | 0x6f;
const branch = (f3: number, rs1: number, i: number) => ((i & 0x1000) << 19) | ((i & 0x7e0) << 20) | ((i & 0x1e) << 7) | ((i & 0x800) >> 4) | (rs1 << 15) | (f3 << 12) | 0x63;
const op = (f7: number, rs2: number, rs1: number, f3: number, rd: number, code: number) => (f7 << 25) | (rs2 << 20) | (rs1 << 15) | (f3 << 12) | (rd << 7) | code;
const store = (imm: number, rs2: number, rs1: number) => op(imm >> 5, rs2, rs1, 2, imm & 31, 0x23);

/** The 32-bit form of the 16-bit instruction `h` (RV32, no floating point); 0 if it is illegal or reserved. */
export function expand(h: number): number {
  h &= 0xffff;
  const r = h >> 7 & 31, r2 = h >> 2 & 31, p1 = 8 + (h >> 7 & 7), p2 = 8 + (h >> 2 & 7), b12 = h >> 12 & 1;
  const imm = r2 - (b12 << 5);                                                    // 6 bits, signed
  const wide = h >> 7 & 0x38 | h >> 4 & 4 | h << 1 & 0x40;                        // offset of C.LW and C.SW
  switch ((h & 3) << 3 | h >> 13) {
    case 0: { const n = h >> 7 & 0x30 | h >> 1 & 0x3c0 | h >> 4 & 4 | h >> 2 & 8; return n ? op(0, n, 2, 0, p2, 0x13) >>> 0 : 0; } // C.ADDI4SPN
    case 2: return op(0, wide, p1, 2, p2, 0x03) >>> 0;                            // C.LW
    case 6: return store(wide, p2, p1) >>> 0;                                     // C.SW
    case 8: return op(0, imm, r, 0, r, 0x13) >>> 0;                               // C.ADDI, C.NOP
    case 9: case 13: {                                                            // C.JAL, C.J
      const i = h >> 1 & 0x800 | h >> 7 & 0x10 | h >> 1 & 0x300 | h << 2 & 0x400 | h >> 1 & 0x40 | h << 1 & 0x80 | h >> 2 & 0xe | h << 3 & 0x20;
      return jal(h >> 15 ? 0 : 1, i << 20 >> 20) >>> 0;
    }
    case 10: return op(0, imm, 0, 0, r, 0x13) >>> 0;                              // C.LI
    case 11: {
      if ((h & 0x107c) === 0) return 0;
      if (r !== 2) return (imm << 12 | r << 7 | 0x37) >>> 0;                      // C.LUI
      return op(0, h >> 2 & 0x10 | h << 1 & 0x40 | h << 4 & 0x180 | h << 3 & 0x20 | -b12 << 9, 2, 0, 2, 0x13) >>> 0; // C.ADDI16SP
    }
    case 12: {
      const k = h >> 10 & 3;
      if (k === 2) return op(0, imm, p1, 7, p1, 0x13) >>> 0;                      // C.ANDI
      if (b12) return 0;
      if (k < 2) return op(k << 5, r2, p1, 5, p1, 0x13) >>> 0;                    // C.SRLI, C.SRAI
      const f = h >> 5 & 3;                                                       // C.SUB, C.XOR, C.OR, C.AND
      return op(f ? 0 : 0x20, p2, p1, f ? (f === 1 ? 4 : f + 4) : 0, p1, 0x33) >>> 0;
    }
    case 14: case 15: return branch(h >> 13 & 1, p1, h >> 7 & 0x18 | h << 1 & 0xc0 | h >> 2 & 6 | h << 3 & 0x20 | -b12 << 8) >>> 0; // C.BEQZ, C.BNEZ
    case 16: return b12 ? 0 : op(0, r2, r, 1, r, 0x13) >>> 0;                     // C.SLLI
    case 18: return r ? op(0, h >> 7 & 0x20 | h >> 2 & 0x1c | h << 4 & 0xc0, 2, 2, r, 0x03) >>> 0 : 0; // C.LWSP
    case 20:
      if (r2) return op(0, r2, b12 ? r : 0, 0, r, 0x33) >>> 0;                    // C.MV, C.ADD
      if (r) return op(0, 0, r, 0, b12, 0x67) >>> 0;                              // C.JR, C.JALR
      return b12 ? 0x00100073 : 0;                                                // C.EBREAK
    case 22: return store(h >> 7 & 0x3c | h >> 1 & 0xc0, r2, 2) >>> 0;            // C.SWSP
    default: return 0;                                                            // floating point, RV64, or 32 bits long
  }
}

export const EXPAND_WGSL = `
fn c_op(f7: u32, rs2: u32, rs1: u32, f3: u32, rd: u32, code: u32) -> u32 { return (f7 << 25u) | (rs2 << 20u) | (rs1 << 15u) | (f3 << 12u) | (rd << 7u) | code; }
fn c_store(imm: u32, rs2: u32, rs1: u32) -> u32 { return c_op(imm >> 5u, rs2, rs1, 2u, imm & 31u, 0x23u); }
fn expand(h: u32) -> u32 {
  let r = (h >> 7u) & 31u; let r2 = (h >> 2u) & 31u; let p1 = 8u + ((h >> 7u) & 7u); let p2 = 8u + ((h >> 2u) & 7u); let b12 = (h >> 12u) & 1u;
  let imm = r2 - (b12 << 5u);
  let wide = ((h >> 7u) & 0x38u) | ((h >> 4u) & 4u) | ((h << 1u) & 0x40u);
  switch (((h & 3u) << 3u) | ((h >> 13u) & 7u)) {
    case 0u: { let n = ((h >> 7u) & 0x30u) | ((h >> 1u) & 0x3c0u) | ((h >> 4u) & 4u) | ((h >> 2u) & 8u); return select(0u, c_op(0u, n, 2u, 0u, p2, 0x13u), n != 0u); }
    case 2u: { return c_op(0u, wide, p1, 2u, p2, 0x03u); }
    case 6u: { return c_store(wide, p2, p1); }
    case 8u: { return c_op(0u, imm, r, 0u, r, 0x13u); }
    case 9u, 13u: {
      let j = ((h >> 1u) & 0x800u) | ((h >> 7u) & 0x10u) | ((h >> 1u) & 0x300u) | ((h << 2u) & 0x400u) | ((h >> 1u) & 0x40u) | ((h << 1u) & 0x80u) | ((h >> 2u) & 0xeu) | ((h << 3u) & 0x20u);
      let i = u32(bitcast<i32>(j << 20u) >> 20u);
      return ((i & 0x100000u) << 11u) | ((i & 0x7feu) << 20u) | ((i & 0x800u) << 9u) | (i & 0xff000u) | ((1u - ((h >> 15u) & 1u)) << 7u) | 0x6fu;
    }
    case 10u: { return c_op(0u, imm, 0u, 0u, r, 0x13u); }
    case 11u: {
      if ((h & 0x107cu) == 0u) { return 0u; }
      if (r != 2u) { return (imm << 12u) | (r << 7u) | 0x37u; }
      return c_op(0u, ((h >> 2u) & 0x10u) | ((h << 1u) & 0x40u) | ((h << 4u) & 0x180u) | ((h << 3u) & 0x20u) | ((0u - b12) << 9u), 2u, 0u, 2u, 0x13u);
    }
    case 12u: {
      let k = (h >> 10u) & 3u;
      if (k == 2u) { return c_op(0u, imm, p1, 7u, p1, 0x13u); }
      if (b12 != 0u) { return 0u; }
      if (k < 2u) { return c_op(k << 5u, r2, p1, 5u, p1, 0x13u); }
      let f = (h >> 5u) & 3u;
      return c_op(select(0u, 0x20u, f == 0u), p2, p1, select(select(f + 4u, 4u, f == 1u), 0u, f == 0u), p1, 0x33u);
    }
    case 14u, 15u: {
      let i = ((h >> 7u) & 0x18u) | ((h << 1u) & 0xc0u) | ((h >> 2u) & 6u) | ((h << 3u) & 0x20u) | ((0u - b12) << 8u);
      return ((i & 0x1000u) << 19u) | ((i & 0x7e0u) << 20u) | ((i & 0x1eu) << 7u) | ((i & 0x800u) >> 4u) | (p1 << 15u) | (((h >> 13u) & 1u) << 12u) | 0x63u;
    }
    case 16u: { return select(c_op(0u, r2, r, 1u, r, 0x13u), 0u, b12 != 0u); }
    case 18u: { return select(0u, c_op(0u, ((h >> 7u) & 0x20u) | ((h >> 2u) & 0x1cu) | ((h << 4u) & 0xc0u), 2u, 2u, r, 0x03u), r != 0u); }
    case 20u: {
      if (r2 != 0u) { return c_op(0u, r2, r * b12, 0u, r, 0x33u); }
      if (r != 0u) { return c_op(0u, 0u, r, 0u, b12, 0x67u); }
      return b12 * 0x100073u;
    }
    case 22u: { return c_store(((h >> 7u) & 0x3cu) | ((h >> 1u) & 0xc0u), r2, 2u); }
    default: { return 0u; }
  }
}
`;
