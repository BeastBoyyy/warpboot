// The machine's architectural state is one flat array of u32 words with these offsets. The TS reference
// interpreter and the WGSL core use the very same layout (gpu/ prepends these as WGSL consts), so state
// comparison, hashing and snapshots are plain array operations.

export const S = {
  X: 0,            // x0..x31
  PC: 32,
  PRIV: 33,        // 0 U, 1 S, 3 M
  MSTATUS: 34,
  MEDELEG: 35, MIDELEG: 36, MIE: 37, MIP: 38,
  MTVEC: 39, MSCRATCH: 40, MEPC: 41, MCAUSE: 42, MTVAL: 43,
  STVEC: 44, SSCRATCH: 45, SEPC: 46, SCAUSE: 47, STVAL: 48, SATP: 49,
  MCOUNTEREN: 50, SCOUNTEREN: 51,
  CYCLE_LO: 52, CYCLE_HI: 53,      // also mtime: time is the step count (+ WFI skips), never wall-clock
  INSTRET_LO: 54, INSTRET_HI: 55,
  MTIMECMP_LO: 56, MTIMECMP_HI: 57,
  RES_ADDR: 58, RES_VALID: 59,     // LR/SC reservation
  HALT: 60,        // 0 running; else halt code (tohost value, or SBI shutdown 0x5555)
  WFI: 61,         // 1 while waiting for an interrupt
  FLAGS: 62,       // config, F_* bits below
  TOHOST: 63,      // physical address whose store halts the machine (riscv-tests); 0 = none
  UART_IER: 64, UART_LCR: 65, UART_MCR: 66, UART_SCR: 67, UART_DLL: 68, UART_DLM: 69, UART_FCR: 70,
  EXTRA: 71,       // bit 0 menvcfg.FIOM, bit 1 senvcfg.FIOM (no effect: every fence is a full one), bit 9 mip.SEIP as written by software
  PLIC_PRIO: 72, PLIC_EN0: 73, PLIC_EN1: 74, PLIC_TH0: 75, PLIC_TH1: 76, PLIC_CLAIMED: 77,
  RAM_SIZE: 78,    // bytes
  RAM_BASE: 79,    // word offset of this machine's RAM inside the RAM buffer (GPU); 0 on the reference
  IO_BASE: 80,     // word offset of this machine's IO rings inside the IO buffer
  PMPCFG0: 81, PMPADDR0: 82,   // stored but not enforced (one PMP entry, G=0), enough for software that probes PMP
  LAST_STEPS: 83,  // steps done by the last run() call (not architectural)
  PMAP_BASE: 84,   // GPU copy-on-write: word offset of this machine's page map, 0xffffffff = private RAM (no COW)
  TXH: 85, RXT: 86, // copies of IO TX_HEAD / RX_TAIL at the end of each run, so hosts find pending output in the state
  // Fault-injection campaigns (gpu/campaign.ts): when STEPS reaches INJ_AT, INJ_MASK is xored into INJ_REG
  // (0..31 register, 32 pc, 64+n RAM word n). STEPS counts every step since the start of the golden run.
  INJ_AT: 87, INJ_REG: 88, INJ_MASK: 89, STEPS: 90,
  CK_CYCLE: 91, IDLE: 92,  // campaign: guest time at the last checkpoint, checkpoints in a row spent asleep
  // 93, 94: a defective arithmetic unit (ref/defect.ts), not on the GPU
  WORDS: 96,       // stride per machine (room to grow without re-layout)
} as const;

export const F_SBI = 1;   // S-mode ECALLs are SBI calls served by the machine (Linux mode, no firmware)
export const F_RVC = 2;   // the C extension: 16-bit instructions too, and all of them start at any even address

// IO rings, per machine, at IO_BASE in the IO buffer: byte counters (wrap at 2^32) and packed bytes.
export const IO = { TX_HEAD: 0, TX_TAIL: 1, RX_HEAD: 2, RX_TAIL: 3, DATA: 4 } as const;
export const TX_BYTES = 8192;  // power of two
export const RX_BYTES = 1024;  // power of two
export const IO_WORDS = IO.DATA + TX_BYTES / 4 + RX_BYTES / 4;

// Physical memory map (virt-like).
export const MAP = {
  CLINT: 0x02000000, CLINT_SIZE: 0x10000,
  PLIC: 0x0c000000, PLIC_SIZE: 0x4000000,
  UART: 0x10000000, UART_SIZE: 0x100,
  RAM: 0x80000000,
} as const;
export const UART_IRQ = 10;

export const MISA = 0x40141101; // RV32 I M A S U; with F_RVC also C (4)

/** WGSL `const` declarations for every offset above, prepended to the shader source. */
export function wgslConsts(): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(S)) lines.push(`const S_${k}: u32 = ${v}u;`);
  for (const [k, v] of Object.entries(IO)) lines.push(`const IO_${k}: u32 = ${v}u;`);
  for (const [k, v] of Object.entries(MAP)) lines.push(`const MAP_${k}: u32 = ${v >>> 0}u;`);
  lines.push(`const F_SBI: u32 = ${F_SBI}u;`, `const F_RVC: u32 = ${F_RVC}u;`, `const TX_BYTES: u32 = ${TX_BYTES}u;`, `const RX_BYTES: u32 = ${RX_BYTES}u;`,
    `const UART_IRQ: u32 = ${UART_IRQ}u;`, `const MISA: u32 = ${MISA}u;`);
  return lines.join('\n') + '\n';
}

/** The core's private copy of one machine's state (s_* per word, X registers) and its load/save. */
export function wgslPrivateState(): string {
  const lines: string[] = [];
  const fields = Object.entries(S).filter(([k]) => k !== 'X' && k !== 'WORDS');
  // Registers live in workgroup memory, [reg * 64 + lane] (a dynamically indexed private array would be
  // local memory); LID is the lane. Measured faster: bench/results/optimizations.md.
  lines.push('var<workgroup> XW: array<u32, 2048>;', 'var<private> LID: u32;', ...fields.map(([k]) => `var<private> s_${k}: u32;`));
  lines.push('fn load_state(b: u32) {', '  for (var i = 0u; i < 32u; i++) { XW[i * 64u + LID] = st[b + i]; }', ...fields.map(([k, v]) => `  s_${k} = st[b + ${v}u];`), '}');
  lines.push('fn save_state(b: u32) {', '  for (var i = 1u; i < 32u; i++) { st[b + i] = XW[i * 64u + LID]; }', ...fields.map(([k, v]) => `  st[b + ${v}u] = s_${k};`), '}');
  return lines.join('\n') + '\n';
}
