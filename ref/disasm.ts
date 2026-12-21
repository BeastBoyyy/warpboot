// RV32IMA + Zicsr + privileged instruction disassembler, for mismatch reports.
const R = ['zero', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2', 's0', 's1', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7',
  's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11', 't3', 't4', 't5', 't6'];
const hex = (v: number) => '0x' + (v >>> 0).toString(16);

export function disasm(inst: number, pc = 0): string {
  const op = inst & 0x7f, rd = R[(inst >>> 7) & 31], f3 = (inst >>> 12) & 7, rs1 = R[(inst >>> 15) & 31], rs2 = R[(inst >>> 20) & 31];
  const f7 = inst >>> 25, immi = inst >> 20, imms = ((inst >> 20) & ~31) | ((inst >>> 7) & 31);
  switch (op) {
    case 0x37: return `lui ${rd}, ${hex(inst >>> 12)}`;
    case 0x17: return `auipc ${rd}, ${hex(inst >>> 12)}`;
    case 0x6f: {
      const imm = ((inst >> 11) & 0xfff00000) | (inst & 0xff000) | ((inst >>> 9) & 0x800) | ((inst >>> 20) & 0x7fe);
      return `jal ${rd}, ${hex(pc + imm)}`;
    }
    case 0x67: return `jalr ${rd}, ${immi}(${rs1})`;
    case 0x63: {
      const imm = ((inst >> 19) & 0xfffff000) | ((inst << 4) & 0x800) | ((inst >>> 20) & 0x7e0) | ((inst >>> 7) & 0x1e);
      const n = ['beq', 'bne', '?', '?', 'blt', 'bge', 'bltu', 'bgeu'][f3];
      return `${n} ${rs1}, ${rs2}, ${hex(pc + imm)}`;
    }
    case 0x03: return `${['lb', 'lh', 'lw', '?', 'lbu', 'lhu', '?', '?'][f3]} ${rd}, ${immi}(${rs1})`;
    case 0x23: return `${['sb', 'sh', 'sw', '?', '?', '?', '?', '?'][f3]} ${rs2}, ${imms}(${rs1})`;
    case 0x13: {
      if (f3 === 1) return `slli ${rd}, ${rs1}, ${(inst >>> 20) & 31}`;
      if (f3 === 5) return `${f7 === 0x20 ? 'srai' : 'srli'} ${rd}, ${rs1}, ${(inst >>> 20) & 31}`;
      return `${['addi', '?', 'slti', 'sltiu', 'xori', '?', 'ori', 'andi'][f3]} ${rd}, ${rs1}, ${immi}`;
    }
    case 0x33: {
      const n = f7 === 1 ? ['mul', 'mulh', 'mulhsu', 'mulhu', 'div', 'divu', 'rem', 'remu'][f3]
        : f7 === 0x20 ? (f3 === 0 ? 'sub' : f3 === 5 ? 'sra' : '?') : ['add', 'sll', 'slt', 'sltu', 'xor', 'srl', 'or', 'and'][f3];
      return `${n} ${rd}, ${rs1}, ${rs2}`;
    }
    case 0x0f: return f3 === 1 ? 'fence.i' : 'fence';
    case 0x73: {
      if (f3 === 0) {
        if (inst === 0x73) return 'ecall';
        if (inst === 0x100073) return 'ebreak';
        if (inst === 0x30200073) return 'mret';
        if (inst === 0x10200073) return 'sret';
        if (inst === 0x10500073) return 'wfi';
        if (f7 === 9) return `sfence.vma ${rs1}, ${rs2}`;
        return `unknown ${hex(inst)}`;
      }
      const n = ['?', 'csrrw', 'csrrs', 'csrrc', '?', 'csrrwi', 'csrrsi', 'csrrci'][f3];
      return `${n} ${rd}, ${hex(inst >>> 20)}, ${f3 & 4 ? (inst >>> 15) & 31 : rs1}`;
    }
    case 0x2f: {
      const n: Record<number, string> = { 2: 'lr.w', 3: 'sc.w', 1: 'amoswap.w', 0: 'amoadd.w', 4: 'amoxor.w', 12: 'amoand.w', 8: 'amoor.w', 16: 'amomin.w', 20: 'amomax.w', 24: 'amominu.w', 28: 'amomaxu.w' };
      return `${n[inst >>> 27] ?? '?'} ${rd}, ${rs2}, (${rs1})`;
    }
  }
  return `illegal ${hex(inst)}`;
}
