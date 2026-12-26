// Reference interpreter: RV32IMA (with F_RVC: IMAC) + Zicsr + Zifencei, M/S/U, Sv32 (A/D bits faulted, Svade style),
// CLINT, PLIC-lite, 8250 UART, optional built-in SBI. It operates on the same flat state / IO layout as the
// WGSL core (ref/layout.ts) and is the oracle for differential testing, so clarity beats cleverness here.
import { expand } from './compressed.ts';
import { DEFECT, DEFECT_SATP, defective } from './defect.ts';
import { S, IO, MAP, F_SBI, F_RVC, TX_BYTES, RX_BYTES, IO_WORDS, MISA, UART_IRQ } from './layout.ts';

const MS_SIE = 1 << 1, MS_MIE = 1 << 3, MS_SPIE = 1 << 5, MS_MPIE = 1 << 7, MS_SPP = 1 << 8;
const MS_MPRV = 1 << 17, MS_SUM = 1 << 18, MS_MXR = 1 << 19, MS_TVM = 1 << 20, MS_TW = 1 << 21, MS_TSR = 1 << 22;
const MSTATUS_W = MS_SIE | MS_MIE | MS_SPIE | MS_MPIE | MS_SPP | (3 << 11) | MS_MPRV | MS_SUM | MS_MXR | MS_TVM | MS_TW | MS_TSR;
const SSTATUS_W = MS_SIE | MS_SPIE | MS_SPP | MS_SUM | MS_MXR;

export const FETCH = 0, LOAD = 1, STORE = 2;
const PF_CAUSE = [12, 13, 15], AF_CAUSE = [1, 5, 7];
const IRQ_ORDER = [11, 3, 7, 9, 1, 5]; // MEI MSI MTI SEI SSI STI

export const HALT_SHUTDOWN = 0x5555;
export const HALT_OOM = 0x4f4f4d; // GPU only: the copy-on-write page pool ran out

export class Machine {
  s: Uint32Array;
  ram: Uint32Array;
  io: Uint32Array;
  private exc = -1;      // exception raised by the current instruction (-1 none)
  private tval = 0;
  /** Address bits that must be 0 in a jump target. */
  private get unaligned() { return this.s[S.FLAGS] & F_RVC ? 1 : 3; }
  private stall = false; // TX ring full: the instruction is retried later, no state change

  constructor(ramBytes: number, flags = 0) {
    this.s = new Uint32Array(S.WORDS);
    this.ram = new Uint32Array(ramBytes >>> 2);
    this.io = new Uint32Array(IO_WORDS);
    const s = this.s;
    s[S.RAM_SIZE] = ramBytes;
    s[S.FLAGS] = flags;
    s[S.PRIV] = 3;
    s[S.PC] = MAP.RAM;
    s[S.MTIMECMP_LO] = 0xffffffff; s[S.MTIMECMP_HI] = 0xffffffff;
    s[S.PMAP_BASE] = 0xffffffff;
  }

  /** Run up to `budget` steps (instructions or traps). Returns the steps done; fewer if halted, asleep or stalled. */
  run(budget: number): number {
    const s = this.s;
    if (s[S.HALT] !== 0) { s[S.LAST_STEPS] = 0; s[S.TXH] = this.io[IO.TX_HEAD]; s[S.RXT] = this.io[IO.RX_TAIL]; return 0; }
    this.updateIrq();
    const tipBit = s[S.FLAGS] & F_SBI ? 1 << 5 : 1 << 7;
    let n = 0;
    while (n < budget && s[S.HALT] === 0) {
      const tip = s[S.CYCLE_HI] > s[S.MTIMECMP_HI] || (s[S.CYCLE_HI] === s[S.MTIMECMP_HI] && s[S.CYCLE_LO] >= s[S.MTIMECMP_LO]);
      s[S.MIP] = tip ? s[S.MIP] | tipBit : s[S.MIP] & ~tipBit;
      const pend = s[S.MIP] & s[S.MIE];
      if (s[S.WFI]) {
        if (pend === 0) {
          // Nothing can wake us but the timer: jump time forward to it (one step). Otherwise sleep.
          if (s[S.MIE] & tipBit && !(s[S.MTIMECMP_HI] === 0xffffffff && s[S.MTIMECMP_LO] === 0xffffffff)) {
            s[S.CYCLE_LO] = s[S.MTIMECMP_LO]; s[S.CYCLE_HI] = s[S.MTIMECMP_HI];
            n++;
            continue;
          }
          break;
        }
        s[S.WFI] = 0;
      }
      if (pend !== 0 && this.interrupt(pend)) { this.tick(); n++; continue; }
      if (!this.exec()) break;
      n++;
    }
    s[S.LAST_STEPS] = n;
    s[S.TXH] = this.io[IO.TX_HEAD]; s[S.RXT] = this.io[IO.RX_TAIL];
    return n;
  }

  private tick() {
    const s = this.s;
    s[S.CYCLE_LO] = s[S.CYCLE_LO] + 1;
    if (s[S.CYCLE_LO] === 0) s[S.CYCLE_HI]++;
  }

  private interrupt(pend: number): boolean {
    const s = this.s, priv = s[S.PRIV], ms = s[S.MSTATUS], deleg = s[S.MIDELEG];
    const mOn = priv < 3 || (ms & MS_MIE) !== 0;
    const sOn = priv < 1 || (priv === 1 && (ms & MS_SIE) !== 0);
    // The privileged spec: interrupts for M-mode come before all that are delegated to S-mode, so `||`, not `|`.
    const cand = (mOn ? pend & ~deleg : 0) || (sOn ? pend & deleg : 0);
    if (cand === 0) return false;
    for (const c of IRQ_ORDER) if (cand & (1 << c)) { this.trap((0x80000000 | c) >>> 0, 0); return true; }
    return false;
  }

  private trap(cause: number, tval: number) {
    const s = this.s, priv = s[S.PRIV], isInt = cause >>> 31, code = cause & 0x7fffffff;
    const deleg = priv <= 1 && (((isInt ? s[S.MIDELEG] : s[S.MEDELEG]) >>> code) & 1) === 1;
    let ms = s[S.MSTATUS];
    if (deleg) {
      s[S.SEPC] = s[S.PC]; s[S.SCAUSE] = cause; s[S.STVAL] = tval;
      ms = (ms & ~(MS_SPIE | MS_SIE | MS_SPP)) | ((ms & MS_SIE) << 4) | (priv << 8);
      s[S.PRIV] = 1;
      const tv = s[S.STVEC];
      s[S.PC] = (tv & ~3) + ((tv & 1) && isInt ? 4 * code : 0);
    } else {
      s[S.MEPC] = s[S.PC]; s[S.MCAUSE] = cause; s[S.MTVAL] = tval;
      ms = (ms & ~(MS_MPIE | MS_MIE | (3 << 11))) | ((ms & MS_MIE) << 4) | (priv << 11);
      s[S.PRIV] = 3;
      const tv = s[S.MTVEC];
      s[S.PC] = (tv & ~3) + ((tv & 1) && isInt ? 4 * code : 0);
    }
    s[S.MSTATUS] = ms;
    s[S.WFI] = 0;
  }

  private raise(cause: number, tval: number) { if (this.exc < 0) { this.exc = cause; this.tval = tval >>> 0; } }

  // ---- memory ----------------------------------------------------------------------------------

  /** Virtual → physical. On failure raises and returns 0. */
  translate(va: number, acc: number): number {
    const s = this.s, ms = s[S.MSTATUS];
    let priv = s[S.PRIV];
    if (acc !== FETCH && (ms & MS_MPRV) && priv === 3) priv = (ms >>> 11) & 3;
    const satp = s[S.SATP];
    if (priv === 3 || (satp >>> 31) === 0) return va >>> 0;
    let ppn = satp & 0x3fffff;
    let pte = 0, level = 1;
    for (; ; level--) {
      if (ppn >= 0x100000) { this.raise(AF_CAUSE[acc], va); return 0; }
      const pa = ((ppn << 12) >>> 0) + (((va >>> (level ? 22 : 12)) & 0x3ff) << 2);
      const off = (pa - MAP.RAM) >>> 0;
      if (off >= s[S.RAM_SIZE]) { this.raise(AF_CAUSE[acc], va); return 0; }
      pte = this.ram[off >>> 2];
      if (!(pte & 1) || ((pte & 6) === 4)) { this.raise(PF_CAUSE[acc], va); return 0; }
      if (pte & 0xa) break;                       // R or X: leaf
      if (level === 0) { this.raise(PF_CAUSE[acc], va); return 0; }
      if (pte & 0xd0) { this.raise(PF_CAUSE[acc], va); return 0; } // D, A, U are reserved in a pointer
      ppn = pte >>> 10;
    }
    if (pte & 0x10) { if (priv === 1 && (acc === FETCH || !(ms & MS_SUM))) { this.raise(PF_CAUSE[acc], va); return 0; } }
    else if (priv === 0) { this.raise(PF_CAUSE[acc], va); return 0; }
    const ok = acc === FETCH ? pte & 8 : acc === LOAD ? (pte & 2) || ((ms & MS_MXR) && (pte & 8)) : pte & 4;
    if (!ok || !(pte & 0x40) || (acc === STORE && !(pte & 0x80))) { this.raise(PF_CAUSE[acc], va); return 0; }
    const lppn = pte >>> 10;
    if (level === 1 && (lppn & 0x3ff)) { this.raise(PF_CAUSE[acc], va); return 0; }
    if (lppn >= 0x100000) { this.raise(AF_CAUSE[acc], va); return 0; }
    return level === 1 ? (((lppn >>> 10) << 22) | (va & 0x3fffff)) >>> 0 : ((lppn << 12) | (va & 0xfff)) >>> 0;
  }

  private load(va: number, size: number): number {
    if (va & (size - 1)) { // misaligned: supported, done byte by byte (each byte translated)
      let v = 0;
      for (let i = 0; i < size; i++) { const b = this.load((va + i) >>> 0, 1); if (this.exc >= 0) return 0; v |= b << (8 * i); }
      return v >>> 0;
    }
    const pa = this.translate(va, LOAD);
    if (this.exc >= 0) return 0;
    const off = (pa - MAP.RAM) >>> 0;
    if (off < this.s[S.RAM_SIZE]) {
      const w = this.ram[off >>> 2];
      return size === 4 ? w : (w >>> ((off & 3) << 3)) & (size === 1 ? 0xff : 0xffff);
    }
    const v = this.mmioRead(pa);
    if (v < 0) { this.raise(5, va); return 0; }
    return v;
  }

  private store(va: number, size: number, v: number) {
    if (va & (size - 1)) {
      for (let i = 0; i < size && this.exc < 0; i++) this.store((va + i) >>> 0, 1, v >>> (8 * i));
      return;
    }
    const pa = this.translate(va, STORE);
    if (this.exc >= 0) return;
    const s = this.s, off = (pa - MAP.RAM) >>> 0;
    if (off < s[S.RAM_SIZE]) {
      const i = off >>> 2;
      if (size === 4) this.ram[i] = v;
      else {
        const sh = (off & 3) << 3, m = (size === 1 ? 0xff : 0xffff) << sh;
        this.ram[i] = (this.ram[i] & ~m) | ((v << sh) & m);
      }
      if (pa === s[S.TOHOST] && s[S.TOHOST] !== 0 && v !== 0) s[S.HALT] = v;
      return;
    }
    if (!this.mmioWrite(pa, v)) this.raise(7, va);
  }

  // ---- devices ---------------------------------------------------------------------------------

  private rxAvail(): boolean { return this.io[IO.RX_HEAD] !== this.io[IO.RX_TAIL]; }
  private txSpace(): number { return TX_BYTES - ((this.io[IO.TX_HEAD] - this.io[IO.TX_TAIL]) >>> 0); }

  private rxPop(): number {
    const io = this.io;
    if (io[IO.RX_HEAD] === io[IO.RX_TAIL]) return -1;
    const t = io[IO.RX_TAIL] & (RX_BYTES - 1);
    const b = (io[IO.DATA + TX_BYTES / 4 + (t >>> 2)] >>> ((t & 3) << 3)) & 0xff;
    io[IO.RX_TAIL] = io[IO.RX_TAIL] + 1;
    return b;
  }

  private txPush(b: number) {
    const io = this.io, h = io[IO.TX_HEAD] & (TX_BYTES - 1), i = IO.DATA + (h >>> 2), sh = (h & 3) << 3;
    io[i] = (io[i] & ~(0xff << sh)) | ((b & 0xff) << sh);
    io[IO.TX_HEAD] = io[IO.TX_HEAD] + 1;
  }

  private uartLine(): boolean {
    const ier = this.s[S.UART_IER];
    return ((ier & 1) !== 0 && this.rxAvail()) || ((ier & 2) !== 0 && this.txSpace() > 0);
  }

  /** Recompute MEIP/SEIP from the UART line through the PLIC. */
  private updateIrq() {
    const s = this.s;
    const pending = this.uartLine() && !s[S.PLIC_CLAIMED];
    const prio = s[S.PLIC_PRIO];
    const m = pending && ((s[S.PLIC_EN0] >>> UART_IRQ) & 1) === 1 && prio > s[S.PLIC_TH0];
    const sv = pending && ((s[S.PLIC_EN1] >>> UART_IRQ) & 1) === 1 && prio > s[S.PLIC_TH1];
    s[S.MIP] = (s[S.MIP] & ~((1 << 11) | (1 << 9))) | (m ? 1 << 11 : 0) | (sv ? 1 << 9 : 0) | (s[S.EXTRA] & 1 << 9);
  }

  /** Returns the register value, or -1 for no device (access fault). */
  private mmioRead(pa: number): number {
    const s = this.s;
    let off = (pa - MAP.UART) >>> 0;
    if (off < MAP.UART_SIZE) {
      const dlab = (s[S.UART_LCR] & 0x80) !== 0;
      let v = 0;
      switch (off & 7) {
        case 0: v = dlab ? s[S.UART_DLL] : Math.max(this.rxPop(), 0); break;
        case 1: v = dlab ? s[S.UART_DLM] : s[S.UART_IER]; break;
        case 2: {
          const ier = s[S.UART_IER];
          v = (ier & 1) && this.rxAvail() ? 4 : (ier & 2) && this.txSpace() > 0 ? 2 : 1;
          if (s[S.UART_FCR] & 1) v |= 0xc0;
          break;
        }
        case 3: v = s[S.UART_LCR]; break;
        case 4: v = s[S.UART_MCR]; break;
        case 5: v = (this.rxAvail() ? 1 : 0) | (this.txSpace() > 0 ? 0x60 : 0); break;
        case 6: v = 0xb0; break;
        case 7: v = s[S.UART_SCR]; break;
      }
      this.updateIrq();
      return v;
    }
    off = (pa - MAP.CLINT) >>> 0;
    if (off < MAP.CLINT_SIZE) {
      switch (off) {
        case 0: return (s[S.MIP] >>> 3) & 1;
        case 0x4000: return s[S.MTIMECMP_LO];
        case 0x4004: return s[S.MTIMECMP_HI];
        case 0xbff8: return s[S.CYCLE_LO];
        case 0xbffc: return s[S.CYCLE_HI];
      }
      return 0;
    }
    off = (pa - MAP.PLIC) >>> 0;
    if (off < MAP.PLIC_SIZE) {
      if (off === 4 * UART_IRQ) return s[S.PLIC_PRIO];
      if (off === 0x1000) return this.uartLine() && !s[S.PLIC_CLAIMED] ? 1 << UART_IRQ : 0;
      if (off === 0x2000) return s[S.PLIC_EN0];
      if (off === 0x2080) return s[S.PLIC_EN1];
      if (off === 0x200000) return s[S.PLIC_TH0];
      if (off === 0x201000) return s[S.PLIC_TH1];
      if (off === 0x200004 || off === 0x201004) {
        const en = off === 0x200004 ? s[S.PLIC_EN0] : s[S.PLIC_EN1];
        let id = 0;
        if (this.uartLine() && !s[S.PLIC_CLAIMED] && ((en >>> UART_IRQ) & 1) && s[S.PLIC_PRIO] > 0) { id = UART_IRQ; s[S.PLIC_CLAIMED] = 1; }
        this.updateIrq();
        return id;
      }
      return 0;
    }
    return -1;
  }

  /** Returns false for no device (access fault). Sets `stall` when the TX ring is full. */
  private mmioWrite(pa: number, v: number): boolean {
    const s = this.s;
    let off = (pa - MAP.UART) >>> 0;
    if (off < MAP.UART_SIZE) {
      const dlab = (s[S.UART_LCR] & 0x80) !== 0;
      v &= 0xff;
      switch (off & 7) {
        case 0:
          if (dlab) s[S.UART_DLL] = v;
          else if (this.txSpace() === 0) { this.stall = true; return true; }
          else this.txPush(v);
          break;
        case 1: if (dlab) s[S.UART_DLM] = v; else s[S.UART_IER] = v & 0x0f; break;
        case 2: s[S.UART_FCR] = v & 1; break;
        case 3: s[S.UART_LCR] = v; break;
        case 4: s[S.UART_MCR] = v & 0x1f; break;
        case 7: s[S.UART_SCR] = v; break;
      }
      this.updateIrq();
      return true;
    }
    off = (pa - MAP.CLINT) >>> 0;
    if (off < MAP.CLINT_SIZE) {
      if (off === 0) s[S.MIP] = (s[S.MIP] & ~8) | ((v & 1) << 3);
      else if (off === 0x4000) s[S.MTIMECMP_LO] = v;
      else if (off === 0x4004) s[S.MTIMECMP_HI] = v;
      else if (off === 0xbff8) s[S.CYCLE_LO] = v;
      else if (off === 0xbffc) s[S.CYCLE_HI] = v;
      return true;
    }
    off = (pa - MAP.PLIC) >>> 0;
    if (off < MAP.PLIC_SIZE) {
      if (off === 4 * UART_IRQ) s[S.PLIC_PRIO] = v & 7;
      else if (off === 0x2000) s[S.PLIC_EN0] = v & (1 << UART_IRQ);
      else if (off === 0x2080) s[S.PLIC_EN1] = v & (1 << UART_IRQ);
      else if (off === 0x200000) s[S.PLIC_TH0] = v & 7;
      else if (off === 0x201000) s[S.PLIC_TH1] = v & 7;
      else if ((off === 0x200004 || off === 0x201004) && v === UART_IRQ) s[S.PLIC_CLAIMED] = 0;
      this.updateIrq();
      return true;
    }
    return false;
  }

  // ---- SBI (only with F_SBI; replaces M-mode firmware) -------------------------------------------

  /** Returns false to stall (console full). */
  private sbi(): boolean {
    const s = this.s, eid = s[17], fid = s[16], a0 = s[10], a1 = s[11];
    let err = 0, val = 0;
    if (eid < 0x10) { // legacy extensions: result in a0 only
      switch (eid) {
        case 0x00: s[S.MTIMECMP_LO] = a0; s[S.MTIMECMP_HI] = a1; break;
        case 0x01: if (this.txSpace() === 0) return false; this.txPush(a0); break;
        case 0x02: err = this.rxPop(); this.updateIrq(); break;
        case 0x08: s[S.HALT] = HALT_SHUTDOWN; break;
        case 0x05: case 0x06: case 0x07: break;  // remote fences: single hart
        default: err = -2;
      }
      s[10] = err;
      return true;
    }
    switch (eid) {
      case 0x10: // base
        switch (fid) {
          case 0: val = 0x02000000; break;  // SBI spec v2.0
          case 1: val = 0x5742; break;      // implementation id ("WB")
          case 2: val = 1; break;
          case 3: val = [0x54494d45, 0x735049, 0x52464e43, 0x53525354, 0x01, 0x02, 0x08].includes(a0) ? 1 : 0; break;
          case 4: case 5: case 6: val = 0; break;
          default: err = -2;
        }
        break;
      case 0x54494d45: if (fid === 0) { s[S.MTIMECMP_LO] = a0; s[S.MTIMECMP_HI] = a1; } else err = -2; break; // TIME
      case 0x735049: case 0x52464e43: break;                                    // IPI, RFENCE: single hart
      case 0x53525354: if (fid === 0) s[S.HALT] = HALT_SHUTDOWN; else err = -2; break; // SRST
      default: err = -2;
    }
    s[10] = err; s[11] = val;
    return true;
  }

  // ---- CSRs ------------------------------------------------------------------------------------

  private counterOk(csr: number): boolean {
    const s = this.s, priv = s[S.PRIV], bit = 1 << (csr & 31);
    if (priv < 3 && !(s[S.MCOUNTEREN] & bit)) return false;
    if (priv < 1 && !(s[S.SCOUNTEREN] & bit)) return false;
    return true;
  }

  private csrRead(csr: number): number {
    const s = this.s;
    switch (csr) {
      case 0x100: return s[S.MSTATUS] & SSTATUS_W;
      case 0x104: return s[S.MIE] & s[S.MIDELEG];
      case 0x105: return s[S.STVEC];
      case 0x106: return s[S.SCOUNTEREN];
      case 0x10a: return s[S.EXTRA] >>> 1 & 1;
      case 0x140: return s[S.SSCRATCH];
      case 0x141: return s[S.SEPC];
      case 0x142: return s[S.SCAUSE];
      case 0x143: return s[S.STVAL];
      case 0x144: return s[S.MIP] & s[S.MIDELEG];
      case 0x180: if (s[S.PRIV] === 1 && (s[S.MSTATUS] & MS_TVM)) break; return s[S.SATP];
      case 0x300: return s[S.MSTATUS];
      case 0x301: return s[S.FLAGS] & F_RVC ? MISA | 4 : MISA;
      case 0x302: return s[S.MEDELEG];
      case 0x303: return s[S.MIDELEG];
      case 0x304: return s[S.MIE];
      case 0x305: return s[S.MTVEC];
      case 0x306: return s[S.MCOUNTEREN];
      case 0x30a: return s[S.EXTRA] & 1;
      case 0x310: case 0x31a: return 0;
      case 0x340: return s[S.MSCRATCH];
      case 0x341: return s[S.MEPC];
      case 0x342: return s[S.MCAUSE];
      case 0x343: return s[S.MTVAL];
      case 0x344: return s[S.MIP];
      case 0x3a0: return s[S.PMPCFG0];
      case 0x3b0: return s[S.PMPADDR0];
      case 0xb00: return s[S.CYCLE_LO];
      case 0xb02: return s[S.INSTRET_LO];
      case 0xb80: return s[S.CYCLE_HI];
      case 0xb82: return s[S.INSTRET_HI];
      case 0xc00: case 0xc01: if (!this.counterOk(csr)) break; return s[S.CYCLE_LO];
      case 0xc02: if (!this.counterOk(csr)) break; return s[S.INSTRET_LO];
      case 0xc80: case 0xc81: if (!this.counterOk(csr)) break; return s[S.CYCLE_HI];
      case 0xc82: if (!this.counterOk(csr)) break; return s[S.INSTRET_HI];
      default:
        // Present but hardwired to zero: other PMP regs, debug triggers, mcountinhibit, hpm counters/events, ids.
        if ((csr >= 0x3a1 && csr <= 0x3a3) || (csr >= 0x3b1 && csr <= 0x3bf) || (csr >= 0x7a0 && csr <= 0x7a3) ||
          (csr >= 0x320 && csr <= 0x33f) || (csr >= 0xb03 && csr <= 0xb1f) || (csr >= 0xb83 && csr <= 0xb9f) ||
          (csr >= 0xf11 && csr <= 0xf15)) return 0;
        if ((csr >= 0xc03 && csr <= 0xc1f) || (csr >= 0xc83 && csr <= 0xc9f)) { if (!this.counterOk(csr)) break; return 0; }
    }
    this.raise(2, 0);
    return 0;
  }

  /** Returns true if this write targeted minstret (that instruction then does not count itself). */
  private csrWrite(csr: number, v: number): boolean {
    const s = this.s;
    switch (csr) {
      case 0x100: s[S.MSTATUS] = (s[S.MSTATUS] & ~SSTATUS_W) | (v & SSTATUS_W); break;
      case 0x104: s[S.MIE] = (s[S.MIE] & ~s[S.MIDELEG]) | (v & s[S.MIDELEG]); break;
      case 0x105: s[S.STVEC] = v & ~2; break;
      case 0x106: s[S.SCOUNTEREN] = v; break;
      case 0x10a: s[S.EXTRA] = (s[S.EXTRA] & ~2) | (v & 1) << 1; break;
      case 0x140: s[S.SSCRATCH] = v; break;
      case 0x141: s[S.SEPC] = v & ~this.unaligned; break;
      case 0x142: s[S.SCAUSE] = v; break;
      case 0x143: s[S.STVAL] = v; break;
      case 0x144: s[S.MIP] = (s[S.MIP] & ~(s[S.MIDELEG] & 2)) | (v & s[S.MIDELEG] & 2); break;
      case 0x180: s[S.SATP] = v & 0x803fffff; break; // ASIDLEN = 0
      case 0x300: {
        let w = MSTATUS_W;
        if (((v >>> 11) & 3) === 2) w &= ~(3 << 11); // reserved MPP value: keep the old one
        s[S.MSTATUS] = (s[S.MSTATUS] & ~w) | (v & w);
        break;
      }
      case 0x302: s[S.MEDELEG] = v & 0xb3ff; break;
      case 0x303: s[S.MIDELEG] = v & 0x222; break;
      case 0x304: s[S.MIE] = v & 0xaaa; break;
      case 0x305: s[S.MTVEC] = v & ~2; break;
      case 0x306: s[S.MCOUNTEREN] = v; break;
      case 0x30a: s[S.EXTRA] = (s[S.EXTRA] & ~1) | (v & 1); break;
      case 0x340: s[S.MSCRATCH] = v; break;
      case 0x341: s[S.MEPC] = v & ~this.unaligned; break;
      case 0x342: s[S.MCAUSE] = v; break;
      case 0x343: s[S.MTVAL] = v; break;
      case 0x344: {
        const m = s[S.FLAGS] & F_SBI ? 0x2 : 0x22;
        s[S.MIP] = (s[S.MIP] & ~m) | (v & m);
        s[S.EXTRA] = (s[S.EXTRA] & ~0x200) | (v & 0x200);
        this.updateIrq();
        break;
      }
      case 0x3a0: s[S.PMPCFG0] = v; break;
      case 0x3b0: s[S.PMPADDR0] = v; break;
      case 0xb00: s[S.CYCLE_LO] = v; break;
      case 0xb80: s[S.CYCLE_HI] = v; break;
      case 0xb02: s[S.INSTRET_LO] = v; return true;
      case 0xb82: s[S.INSTRET_HI] = v; return true;
    }
    return false;
  }

  // ---- execute ---------------------------------------------------------------------------------

  /** One instruction (or the trap it raises). Returns false if it stalled without effect. */
  private exec(): boolean {
    const s = this.s, pc = s[S.PC];
    this.exc = -1;
    this.stall = false;
    let inst = 0;
    const ipa = this.translate(pc, FETCH);
    if (this.exc < 0) {
      const off = (ipa - MAP.RAM) >>> 0;
      if (off < s[S.RAM_SIZE]) inst = this.ram[off >>> 2];
      else this.raise(1, pc);
    }
    let size = 4;
    if (this.exc < 0 && s[S.FLAGS] & F_RVC) {
      if (pc & 2) inst >>>= 16;
      if ((inst & 3) !== 3) {
        size = 2;
        const h = inst & 0xffff;
        inst = expand(h);
        if (inst === 0) this.raise(2, h);
      } else if (pc & 2) {  // the other half: maybe on the next page
        const ipa = this.translate((pc + 2) >>> 0, FETCH), off = (ipa - MAP.RAM) >>> 0;
        if (this.exc < 0) { if (off < s[S.RAM_SIZE]) inst = (inst | this.ram[off >>> 2] << 16) >>> 0; else this.raise(1, (pc + 2) >>> 0); }
      }
    }
    if (this.exc >= 0) { this.trap(this.exc, this.tval); this.tick(); return true; }

    const op = inst & 0x7f, rd = (inst >>> 7) & 31, f3 = (inst >>> 12) & 7, rs1 = (inst >>> 15) & 31, rs2 = (inst >>> 20) & 31;
    const a = s[rs1], b = s[rs2];
    let npc = (pc + size) >>> 0;
    let v = 0, wr = true, instretWritten = false;

    switch (op) {
      case 0x37: v = inst & 0xfffff000; break; // LUI
      case 0x17: v = pc + (inst & 0xfffff000); break; // AUIPC
      case 0x6f: { // JAL
        const imm = ((inst >> 11) & 0xfff00000) | (inst & 0xff000) | ((inst >>> 9) & 0x800) | ((inst >>> 20) & 0x7fe);
        const t = (pc + imm) >>> 0;
        if (t & this.unaligned) { this.raise(0, t); break; }
        v = npc; npc = t;
        break;
      }
      case 0x67: { // JALR
        if (f3 !== 0) { this.raise(2, inst); break; }
        const t = ((a + (inst >> 20)) & ~1) >>> 0;
        if (t & this.unaligned) { this.raise(0, t); break; }
        v = npc; npc = t;
        break;
      }
      case 0x63: { // branches
        wr = false;
        let take: boolean;
        switch (f3) {
          case 0: take = a === b; break;
          case 1: take = a !== b; break;
          case 4: take = (a | 0) < (b | 0); break;
          case 5: take = (a | 0) >= (b | 0); break;
          case 6: take = a < b; break;
          case 7: take = a >= b; break;
          default: this.raise(2, inst); take = false;
        }
        if (take) {
          const imm = ((inst >> 19) & 0xfffff000) | ((inst << 4) & 0x800) | ((inst >>> 20) & 0x7e0) | ((inst >>> 7) & 0x1e);
          const t = (pc + imm) >>> 0;
          if (t & this.unaligned) this.raise(0, t); else npc = t;
        }
        break;
      }
      case 0x03: { // loads
        const addr = (a + (inst >> 20)) >>> 0;
        switch (f3) {
          case 0: v = (this.load(addr, 1) << 24) >> 24; break;
          case 1: v = (this.load(addr, 2) << 16) >> 16; break;
          case 2: v = this.load(addr, 4); break;
          case 4: v = this.load(addr, 1); break;
          case 5: v = this.load(addr, 2); break;
          default: this.raise(2, inst);
        }
        break;
      }
      case 0x23: { // stores
        wr = false;
        const addr = (a + (((inst >> 20) & ~31) | rd)) >>> 0;
        if (f3 > 2) { this.raise(2, inst); break; }
        this.store(addr, 1 << f3, b);
        if (this.stall) return false;
        break;
      }
      case 0x13: { // OP-IMM
        const imm = inst >> 20, f7 = inst >>> 25;
        switch (f3) {
          case 0: v = a + imm; break;
          case 2: v = (a | 0) < imm ? 1 : 0; break;
          case 3: v = a < (imm >>> 0) ? 1 : 0; break;
          case 4: v = a ^ imm; break;
          case 6: v = a | imm; break;
          case 7: v = a & imm; break;
          case 1: if (f7 !== 0) this.raise(2, inst); else v = a << rs2; break;
          case 5:
            if (f7 === 0) v = a >>> rs2;
            else if (f7 === 0x20) v = (a | 0) >> rs2;
            else this.raise(2, inst);
            break;
        }
        break;
      }
      case 0x33: { // OP and M extension
        const f7 = inst >>> 25;
        if (f7 === 1) {
          switch (f3) {
            case 0: v = Math.imul(a, b); break;
            case 1: v = mulhu(a, b) - ((a >> 31) & b) - ((b >> 31) & a); break;     // MULH
            case 2: v = mulhu(a, b) - ((a >> 31) & b); break;                       // MULHSU
            case 3: v = mulhu(a, b); break;
            case 4: v = b === 0 ? -1 : (a === 0x80000000 && b === 0xffffffff) ? a : ((a | 0) / (b | 0)) | 0; break;
            case 5: v = b === 0 ? 0xffffffff : (a / b) >>> 0; break;
            case 6: v = b === 0 ? a : (a === 0x80000000 && b === 0xffffffff) ? 0 : (a | 0) % (b | 0); break;
            case 7: v = b === 0 ? a : a % b; break;
          }
        } else if (f7 === 0) {
          switch (f3) {
            case 0: v = a + b; break;
            case 1: v = a << (b & 31); break;
            case 2: v = (a | 0) < (b | 0) ? 1 : 0; break;
            case 3: v = a < b ? 1 : 0; break;
            case 4: v = a ^ b; break;
            case 5: v = a >>> (b & 31); break;
            case 6: v = a | b; break;
            case 7: v = a & b; break;
          }
        } else if (f7 === 0x20 && f3 === 0) v = a - b;
        else if (f7 === 0x20 && f3 === 5) v = (a | 0) >> (b & 31);
        else this.raise(2, inst);
        break;
      }
      case 0x0f: wr = false; if (f3 > 1) this.raise(2, inst); break; // FENCE, FENCE.I
      case 0x73: { // SYSTEM
        const priv = s[S.PRIV];
        if (f3 === 0) {
          wr = false;
          if (inst === 0x00000073) { // ECALL
            if (priv === 1 && (s[S.FLAGS] & F_SBI)) { if (!this.sbi()) return false; }
            else this.raise(8 + priv, 0);
          } else if (inst === 0x00100073) this.raise(3, pc); // EBREAK
          else if (inst === 0x30200073) { // MRET
            if (priv < 3) { this.raise(2, inst); break; }
            const ms = s[S.MSTATUS], mpp = (ms >>> 11) & 3;
            let n = (ms & ~(MS_MIE | (3 << 11))) | ((ms & MS_MPIE) >>> 4) | MS_MPIE;
            if (mpp !== 3) n &= ~MS_MPRV;
            s[S.MSTATUS] = n; s[S.PRIV] = mpp; npc = s[S.MEPC];
          } else if (inst === 0x10200073) { // SRET
            const ms = s[S.MSTATUS];
            if (priv < 1 || (priv === 1 && (ms & MS_TSR))) { this.raise(2, inst); break; }
            const spp = (ms >>> 8) & 1;
            s[S.MSTATUS] = ((ms & ~(MS_SIE | MS_SPP | MS_MPRV)) | ((ms & MS_SPIE) >>> 4) | MS_SPIE) >>> 0;
            s[S.PRIV] = spp; npc = s[S.SEPC];
          } else if (inst === 0x10500073) { // WFI
            if (priv === 0 || (priv === 1 && (s[S.MSTATUS] & MS_TW))) this.raise(2, inst);
            else s[S.WFI] = 1;
          } else if ((inst >>> 25) === 0x09 && rd === 0) { // SFENCE.VMA
            if (priv === 0 || (priv === 1 && (s[S.MSTATUS] & MS_TVM))) this.raise(2, inst);
          } else this.raise(2, inst);
          break;
        }
        if (f3 === 4) { this.raise(2, inst); break; }
        const csr = inst >>> 20, kind = f3 & 3, src = f3 & 4 ? rs1 : a;
        const write = kind === 1 || rs1 !== 0;
        if (((csr >>> 8) & 3) > priv || (write && (csr >>> 10) === 3)) { this.raise(2, inst); break; }
        const old = this.csrRead(csr), base = csr === 0x344 ? (old & ~0x200) | (s[S.EXTRA] & 0x200) : old; // mip.SEIP reads as software | device, but only the software bit is modified
        if (this.exc >= 0) { this.tval = inst; break; }
        if (write) instretWritten = this.csrWrite(csr, kind === 1 ? src : kind === 2 ? base | src : base & ~src);
        v = old;
        break;
      }
      case 0x2f: { // A extension
        const f5 = inst >>> 27;
        if (f3 !== 2) { this.raise(2, inst); break; }
        if (f5 === 0x02) { // LR.W
          if (rs2 !== 0) { this.raise(2, inst); break; }
          if (a & 3) { this.raise(4, a); break; }
          const pa = this.translate(a, LOAD);
          if (this.exc >= 0) break;
          const off = (pa - MAP.RAM) >>> 0;
          if (off >= s[S.RAM_SIZE]) { this.raise(5, a); break; }
          v = this.ram[off >>> 2];
          s[S.RES_ADDR] = pa; s[S.RES_VALID] = 1;
          break;
        }
        if (f5 !== 0x03 && f5 !== 0x01 && f5 !== 0x00 && f5 !== 0x04 && f5 !== 0x0c && f5 !== 0x08 && f5 !== 0x10 && f5 !== 0x14 && f5 !== 0x18 && f5 !== 0x1c) { this.raise(2, inst); break; }
        if (a & 3) { this.raise(6, a); break; }
        const pa = this.translate(a, STORE);
        if (this.exc >= 0) break;
        const off = (pa - MAP.RAM) >>> 0;
        if (off >= s[S.RAM_SIZE]) { this.raise(7, a); break; }
        const i = off >>> 2, m = this.ram[i];
        if (f5 === 0x03) { // SC.W
          const ok = s[S.RES_VALID] === 1 && s[S.RES_ADDR] === pa;
          if (ok) this.ram[i] = b;
          s[S.RES_VALID] = 0;
          v = ok ? 0 : 1;
          break;
        }
        let n = 0;
        switch (f5) {
          case 0x01: n = b; break;
          case 0x00: n = m + b; break;
          case 0x04: n = m ^ b; break;
          case 0x0c: n = m & b; break;
          case 0x08: n = m | b; break;
          case 0x10: n = (m | 0) < (b | 0) ? m : b; break;
          case 0x14: n = (m | 0) > (b | 0) ? m : b; break;
          case 0x18: n = m < b ? m : b; break;
          case 0x1c: n = m > b ? m : b; break;
        }
        this.ram[i] = n;
        v = m;
        break;
      }
      default: this.raise(2, inst);
    }

    if (this.exc >= 0) { this.trap(this.exc, this.tval); this.tick(); return true; }
    if (s[DEFECT] !== 0 && (op === 0x13 || op === 0x33) && (s[DEFECT_SATP] === 0 || (s[S.PRIV] === 0 && s[S.SATP] === s[DEFECT_SATP])))
      v = defective(s[DEFECT], inst, a, op === 0x33 ? b : inst >> 20, v >>> 0);
    if (wr && rd !== 0) s[rd] = v;
    s[S.PC] = npc;
    if (!instretWritten) { s[S.INSTRET_LO] = s[S.INSTRET_LO] + 1; if (s[S.INSTRET_LO] === 0) s[S.INSTRET_HI]++; }
    this.tick();
    return true;
  }
}

/** High 32 bits of an unsigned 32×32 product, from 16-bit limbs (the same method as the WGSL core). */
export function mulhu(a: number, b: number): number {
  const al = a & 0xffff, ah = a >>> 16, bl = b & 0xffff, bh = b >>> 16;
  const ll = al * bl, lh = al * bh, hl = ah * bl, hh = ah * bh;
  const mid = (ll >>> 16) + (lh & 0xffff) + (hl & 0xffff);
  return (hh + (lh >>> 16) + (hl >>> 16) + (mid >>> 16)) >>> 0;
}
