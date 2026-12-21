// WarpBoot machine core. One invocation = one hart = one machine. Mirrors ref/machine.ts function by
// function (differential testing compares the two bit for bit). Layout constants (S_*, IO_*, MAP_*) are
// prepended by the host from ref/layout.ts.

struct Params { budget: u32, count: u32, pad0: u32, pad1: u32 }

@group(0) @binding(0) var<storage, read_write> st: array<u32>;
@group(0) @binding(1) var<storage, read_write> ram: array<u32>;
@group(0) @binding(2) var<storage, read_write> io: array<u32>;
@group(0) @binding(3) var<uniform> P: Params;

const MS_SIE: u32 = 2u; const MS_MIE: u32 = 8u; const MS_SPIE: u32 = 32u; const MS_MPIE: u32 = 128u; const MS_SPP: u32 = 256u;
const MS_MPP: u32 = 6144u; const MS_MPRV: u32 = 131072u; const MS_SUM: u32 = 262144u; const MS_MXR: u32 = 524288u;
const MS_TVM: u32 = 1048576u; const MS_TW: u32 = 2097152u; const MS_TSR: u32 = 4194304u;
const MSTATUS_W: u32 = 0x7e19aau;
const SSTATUS_W: u32 = 0xc0122u;
const ACC_FETCH: u32 = 0u; const ACC_LOAD: u32 = 1u; const ACC_STORE: u32 = 2u;
const NONE: u32 = 0xffffffffu;
const HALT_SHUTDOWN: u32 = 0x5555u;

var<private> B: u32;      // this machine's state base
var<private> RB: u32;     // RAM base (words)
var<private> IOB: u32;    // IO base (words)
var<private> exc: u32;    // pending exception cause, NONE if none
var<private> tval: u32;
var<private> stall: bool;
var<private> no_dev: bool;  // set by mmio_read when no device answers (any u32 is a valid register value)

fn g(i: u32) -> u32 { return st[B + i]; }
fn p(i: u32, v: u32) { st[B + i] = v; }
fn xr(r: u32) -> u32 { return st[B + r]; }
fn sx(v: u32) -> i32 { return bitcast<i32>(v); }

fn raise(cause: u32, tv: u32) { if (exc == NONE) { exc = cause; tval = tv; } }

fn tick() {
  let lo = g(S_CYCLE_LO) + 1u;
  p(S_CYCLE_LO, lo);
  if (lo == 0u) { p(S_CYCLE_HI, g(S_CYCLE_HI) + 1u); }
}

fn trap(cause: u32, tv: u32) {
  let prv = g(S_PRIV);
  let is_int = cause >> 31u;
  let code = cause & 0x7fffffffu;
  var dl: u32 = g(S_MEDELEG);
  if (is_int != 0u) { dl = g(S_MIDELEG); }
  let deleg = prv <= 1u && ((dl >> code) & 1u) == 1u;
  var ms = g(S_MSTATUS);
  if (deleg) {
    p(S_SEPC, g(S_PC)); p(S_SCAUSE, cause); p(S_STVAL, tv);
    ms = (ms & ~(MS_SPIE | MS_SIE | MS_SPP)) | ((ms & MS_SIE) << 4u) | (prv << 8u);
    p(S_PRIV, 1u);
    let tv2 = g(S_STVEC);
    var off = 0u;
    if ((tv2 & 1u) != 0u && is_int != 0u) { off = 4u * code; }
    p(S_PC, (tv2 & ~3u) + off);
  } else {
    p(S_MEPC, g(S_PC)); p(S_MCAUSE, cause); p(S_MTVAL, tv);
    ms = (ms & ~(MS_MPIE | MS_MIE | MS_MPP)) | ((ms & MS_MIE) << 4u) | (prv << 11u);
    p(S_PRIV, 3u);
    let tv2 = g(S_MTVEC);
    var off = 0u;
    if ((tv2 & 1u) != 0u && is_int != 0u) { off = 4u * code; }
    p(S_PC, (tv2 & ~3u) + off);
  }
  p(S_MSTATUS, ms);
  p(S_WFI, 0u);
}

fn interrupt(pend: u32) -> bool {
  let prv = g(S_PRIV);
  let ms = g(S_MSTATUS);
  let deleg = g(S_MIDELEG);
  let m_on = prv < 3u || (ms & MS_MIE) != 0u;
  let s_on = prv < 1u || (prv == 1u && (ms & MS_SIE) != 0u);
  var cand = 0u;
  if (m_on) { cand = cand | (pend & ~deleg); }
  if (s_on) { cand = cand | (pend & deleg); }
  if (cand == 0u) { return false; }
  var c = 5u;
  if ((cand & 0x800u) != 0u) { c = 11u; }
  else if ((cand & 0x8u) != 0u) { c = 3u; }
  else if ((cand & 0x80u) != 0u) { c = 7u; }
  else if ((cand & 0x200u) != 0u) { c = 9u; }
  else if ((cand & 0x2u) != 0u) { c = 1u; }
  trap(0x80000000u | c, 0u);
  return true;
}

// ---- memory ------------------------------------------------------------------------------------

fn pf_cause(acc: u32) -> u32 { return select(select(15u, 13u, acc == ACC_LOAD), 12u, acc == ACC_FETCH); }
fn af_cause(acc: u32) -> u32 { return select(select(7u, 5u, acc == ACC_LOAD), 1u, acc == ACC_FETCH); }

fn translate(va: u32, acc: u32) -> u32 {
  let ms = g(S_MSTATUS);
  var prv = g(S_PRIV);
  if (acc != ACC_FETCH && (ms & MS_MPRV) != 0u && prv == 3u) { prv = (ms >> 11u) & 3u; }
  let satp = g(S_SATP);
  if (prv == 3u || (satp >> 31u) == 0u) { return va; }
  var ppn = satp & 0x3fffffu;
  var pte = 0u;
  var level = 1u;
  loop {
    if (ppn >= 0x100000u) { raise(af_cause(acc), va); return 0u; }
    var vpn = (va >> 12u) & 0x3ffu;
    if (level == 1u) { vpn = va >> 22u; }
    let pa = (ppn << 12u) + (vpn << 2u);
    let off = pa - MAP_RAM;
    if (off >= g(S_RAM_SIZE)) { raise(af_cause(acc), va); return 0u; }
    pte = ram[RB + (off >> 2u)];
    if ((pte & 1u) == 0u || (pte & 6u) == 4u) { raise(pf_cause(acc), va); return 0u; }
    if ((pte & 0xau) != 0u) { break; }
    if (level == 0u) { raise(pf_cause(acc), va); return 0u; }
    ppn = pte >> 10u;
    level = 0u;
  }
  if ((pte & 0x10u) != 0u) {
    if (prv == 1u && (acc == ACC_FETCH || (ms & MS_SUM) == 0u)) { raise(pf_cause(acc), va); return 0u; }
  } else if (prv == 0u) { raise(pf_cause(acc), va); return 0u; }
  var ok = false;
  if (acc == ACC_FETCH) { ok = (pte & 8u) != 0u; }
  else if (acc == ACC_LOAD) { ok = (pte & 2u) != 0u || ((ms & MS_MXR) != 0u && (pte & 8u) != 0u); }
  else { ok = (pte & 4u) != 0u; }
  if (!ok || (pte & 0x40u) == 0u || (acc == ACC_STORE && (pte & 0x80u) == 0u)) { raise(pf_cause(acc), va); return 0u; }
  let lppn = pte >> 10u;
  if (level == 1u && (lppn & 0x3ffu) != 0u) { raise(pf_cause(acc), va); return 0u; }
  if (lppn >= 0x100000u) { raise(af_cause(acc), va); return 0u; }
  if (level == 1u) { return ((lppn >> 10u) << 22u) | (va & 0x3fffffu); }
  return (lppn << 12u) | (va & 0xfffu);
}

fn load_aligned(va: u32, size: u32) -> u32 {
  let pa = translate(va, ACC_LOAD);
  if (exc != NONE) { return 0u; }
  let off = pa - MAP_RAM;
  if (off < g(S_RAM_SIZE)) {
    let w = ram[RB + (off >> 2u)];
    if (size == 4u) { return w; }
    let m = select(0xffffu, 0xffu, size == 1u);
    return (w >> ((off & 3u) << 3u)) & m;
  }
  let v = mmio_read(pa);
  if (no_dev) { raise(5u, va); return 0u; }
  return v;
}

fn load(va: u32, size: u32) -> u32 {
  if ((va & (size - 1u)) == 0u) { return load_aligned(va, size); }
  var v = 0u;
  for (var i = 0u; i < size; i++) {
    let b = load_aligned(va + i, 1u);
    if (exc != NONE) { return 0u; }
    v = v | (b << (8u * i));
  }
  return v;
}

fn store_aligned(va: u32, size: u32, v: u32) {
  let pa = translate(va, ACC_STORE);
  if (exc != NONE) { return; }
  let off = pa - MAP_RAM;
  if (off < g(S_RAM_SIZE)) {
    let i = RB + (off >> 2u);
    if (size == 4u) { ram[i] = v; }
    else {
      let sh = (off & 3u) << 3u;
      let m = select(0xffffu, 0xffu, size == 1u) << sh;
      ram[i] = (ram[i] & ~m) | ((v << sh) & m);
    }
    let th = g(S_TOHOST);
    if (pa == th && th != 0u && v != 0u) { p(S_HALT, v); }
    return;
  }
  if (!mmio_write(pa, v)) { raise(7u, va); }
}

fn store(va: u32, size: u32, v: u32) {
  if ((va & (size - 1u)) == 0u) { store_aligned(va, size, v); return; }
  for (var i = 0u; i < size; i++) {
    if (exc != NONE) { return; }
    store_aligned(va + i, 1u, v >> (8u * i));
  }
}

// ---- devices -----------------------------------------------------------------------------------

fn rx_avail() -> bool { return io[IOB + IO_RX_HEAD] != io[IOB + IO_RX_TAIL]; }
fn tx_space() -> u32 { return TX_BYTES - (io[IOB + IO_TX_HEAD] - io[IOB + IO_TX_TAIL]); }

fn rx_pop() -> u32 {
  let t = io[IOB + IO_RX_TAIL];
  if (io[IOB + IO_RX_HEAD] == t) { return NONE; }
  let k = t & (RX_BYTES - 1u);
  let b = (io[IOB + IO_DATA + TX_BYTES / 4u + (k >> 2u)] >> ((k & 3u) << 3u)) & 0xffu;
  io[IOB + IO_RX_TAIL] = t + 1u;
  return b;
}

fn tx_push(b: u32) {
  let h = io[IOB + IO_TX_HEAD];
  let k = h & (TX_BYTES - 1u);
  let i = IOB + IO_DATA + (k >> 2u);
  let sh = (k & 3u) << 3u;
  io[i] = (io[i] & ~(0xffu << sh)) | ((b & 0xffu) << sh);
  io[IOB + IO_TX_HEAD] = h + 1u;
}

fn uart_line() -> bool {
  let ier = g(S_UART_IER);
  return ((ier & 1u) != 0u && rx_avail()) || ((ier & 2u) != 0u && tx_space() > 0u);
}

fn update_irq() {
  let pending = uart_line() && g(S_PLIC_CLAIMED) == 0u;
  let prio = g(S_PLIC_PRIO);
  let m = pending && ((g(S_PLIC_EN0) >> UART_IRQ) & 1u) == 1u && prio > g(S_PLIC_TH0);
  let sv = pending && ((g(S_PLIC_EN1) >> UART_IRQ) & 1u) == 1u && prio > g(S_PLIC_TH1);
  p(S_MIP, (g(S_MIP) & ~0xa00u) | select(0u, 0x800u, m) | select(0u, 0x200u, sv));
}

fn mmio_read(pa: u32) -> u32 {
  no_dev = false;
  var off = pa - MAP_UART;
  if (off < MAP_UART_SIZE) {
    let dlab = (g(S_UART_LCR) & 0x80u) != 0u;
    var v = 0u;
    switch (off & 7u) {
      case 0u: { if (dlab) { v = g(S_UART_DLL); } else { let b = rx_pop(); v = select(b, 0u, b == NONE); } }
      case 1u: { v = select(g(S_UART_IER), g(S_UART_DLM), dlab); }
      case 2u: {
        let ier = g(S_UART_IER);
        if ((ier & 1u) != 0u && rx_avail()) { v = 4u; } else if ((ier & 2u) != 0u && tx_space() > 0u) { v = 2u; } else { v = 1u; }
        if ((g(S_UART_FCR) & 1u) != 0u) { v = v | 0xc0u; }
      }
      case 3u: { v = g(S_UART_LCR); }
      case 4u: { v = g(S_UART_MCR); }
      case 5u: { v = select(0u, 1u, rx_avail()) | select(0u, 0x60u, tx_space() > 0u); }
      case 6u: { v = 0xb0u; }
      default: { v = g(S_UART_SCR); }
    }
    update_irq();
    return v;
  }
  off = pa - MAP_CLINT;
  if (off < MAP_CLINT_SIZE) {
    switch (off) {
      case 0u: { return (g(S_MIP) >> 3u) & 1u; }
      case 0x4000u: { return g(S_MTIMECMP_LO); }
      case 0x4004u: { return g(S_MTIMECMP_HI); }
      case 0xbff8u: { return g(S_CYCLE_LO); }
      case 0xbffcu: { return g(S_CYCLE_HI); }
      default: { return 0u; }
    }
  }
  off = pa - MAP_PLIC;
  if (off < MAP_PLIC_SIZE) {
    if (off == 4u * UART_IRQ) { return g(S_PLIC_PRIO); }
    if (off == 0x1000u) { return select(0u, 1u << UART_IRQ, uart_line() && g(S_PLIC_CLAIMED) == 0u); }
    if (off == 0x2000u) { return g(S_PLIC_EN0); }
    if (off == 0x2080u) { return g(S_PLIC_EN1); }
    if (off == 0x200000u) { return g(S_PLIC_TH0); }
    if (off == 0x201000u) { return g(S_PLIC_TH1); }
    if (off == 0x200004u || off == 0x201004u) {
      let en = select(g(S_PLIC_EN1), g(S_PLIC_EN0), off == 0x200004u);
      var id = 0u;
      if (uart_line() && g(S_PLIC_CLAIMED) == 0u && ((en >> UART_IRQ) & 1u) != 0u && g(S_PLIC_PRIO) > 0u) { id = UART_IRQ; p(S_PLIC_CLAIMED, 1u); }
      update_irq();
      return id;
    }
    return 0u;
  }
  no_dev = true;
  return 0u;
}

fn mmio_write(pa: u32, val: u32) -> bool {
  var off = pa - MAP_UART;
  if (off < MAP_UART_SIZE) {
    let dlab = (g(S_UART_LCR) & 0x80u) != 0u;
    let v = val & 0xffu;
    switch (off & 7u) {
      case 0u: {
        if (dlab) { p(S_UART_DLL, v); }
        else if (tx_space() == 0u) { stall = true; return true; }
        else { tx_push(v); }
      }
      case 1u: { if (dlab) { p(S_UART_DLM, v); } else { p(S_UART_IER, v & 0x0fu); } }
      case 2u: { p(S_UART_FCR, v & 1u); }
      case 3u: { p(S_UART_LCR, v); }
      case 4u: { p(S_UART_MCR, v & 0x1fu); }
      case 7u: { p(S_UART_SCR, v); }
      default: {}
    }
    update_irq();
    return true;
  }
  off = pa - MAP_CLINT;
  if (off < MAP_CLINT_SIZE) {
    if (off == 0u) { p(S_MIP, (g(S_MIP) & ~8u) | ((val & 1u) << 3u)); }
    else if (off == 0x4000u) { p(S_MTIMECMP_LO, val); }
    else if (off == 0x4004u) { p(S_MTIMECMP_HI, val); }
    return true;
  }
  off = pa - MAP_PLIC;
  if (off < MAP_PLIC_SIZE) {
    if (off == 4u * UART_IRQ) { p(S_PLIC_PRIO, val & 7u); }
    else if (off == 0x2000u) { p(S_PLIC_EN0, val & (1u << UART_IRQ)); }
    else if (off == 0x2080u) { p(S_PLIC_EN1, val & (1u << UART_IRQ)); }
    else if (off == 0x200000u) { p(S_PLIC_TH0, val & 7u); }
    else if (off == 0x201000u) { p(S_PLIC_TH1, val & 7u); }
    else if ((off == 0x200004u || off == 0x201004u) && val == UART_IRQ) { p(S_PLIC_CLAIMED, 0u); }
    update_irq();
    return true;
  }
  return false;
}

// ---- SBI ---------------------------------------------------------------------------------------

fn sbi() -> bool {
  let eid = xr(17u); let fid = xr(16u); let a0 = xr(10u); let a1 = xr(11u);
  var err = 0u; var val = 0u;
  if (eid < 0x10u) {
    switch (eid) {
      case 0x00u: { p(S_MTIMECMP_LO, a0); p(S_MTIMECMP_HI, a1); }
      case 0x01u: { if (tx_space() == 0u) { return false; } tx_push(a0); }
      case 0x02u: { err = rx_pop(); update_irq(); }
      case 0x08u: { p(S_HALT, HALT_SHUTDOWN); }
      case 0x05u, 0x06u, 0x07u: {}
      default: { err = 0xfffffffeu; }
    }
    p(10u, err);
    return true;
  }
  switch (eid) {
    case 0x10u: {
      switch (fid) {
        case 0u: { val = 0x02000000u; }
        case 1u: { val = 0x5742u; }
        case 2u: { val = 1u; }
        case 3u: {
          val = select(0u, 1u, a0 == 0x54494d45u || a0 == 0x735049u || a0 == 0x52464e43u || a0 == 0x53525354u || a0 == 1u || a0 == 2u || a0 == 8u);
        }
        case 4u, 5u, 6u: { val = 0u; }
        default: { err = 0xfffffffeu; }
      }
    }
    case 0x54494d45u: { if (fid == 0u) { p(S_MTIMECMP_LO, a0); p(S_MTIMECMP_HI, a1); } else { err = 0xfffffffeu; } }
    case 0x735049u, 0x52464e43u: {}
    case 0x53525354u: { if (fid == 0u) { p(S_HALT, HALT_SHUTDOWN); } else { err = 0xfffffffeu; } }
    default: { err = 0xfffffffeu; }
  }
  p(10u, err); p(11u, val);
  return true;
}

// ---- CSRs --------------------------------------------------------------------------------------

fn counter_ok(csr: u32) -> bool {
  let prv = g(S_PRIV);
  let bit = 1u << (csr & 31u);
  if (prv < 3u && (g(S_MCOUNTEREN) & bit) == 0u) { return false; }
  if (prv < 1u && (g(S_SCOUNTEREN) & bit) == 0u) { return false; }
  return true;
}

fn csr_read(csr: u32) -> u32 {
  switch (csr) {
    case 0x100u: { return g(S_MSTATUS) & SSTATUS_W; }
    case 0x104u: { return g(S_MIE) & g(S_MIDELEG); }
    case 0x105u: { return g(S_STVEC); }
    case 0x106u: { return g(S_SCOUNTEREN); }
    case 0x140u: { return g(S_SSCRATCH); }
    case 0x141u: { return g(S_SEPC); }
    case 0x142u: { return g(S_SCAUSE); }
    case 0x143u: { return g(S_STVAL); }
    case 0x144u: { return g(S_MIP) & g(S_MIDELEG); }
    case 0x180u: { if (!(g(S_PRIV) == 1u && (g(S_MSTATUS) & MS_TVM) != 0u)) { return g(S_SATP); } }
    case 0x300u: { return g(S_MSTATUS); }
    case 0x301u: { return MISA; }
    case 0x302u: { return g(S_MEDELEG); }
    case 0x303u: { return g(S_MIDELEG); }
    case 0x304u: { return g(S_MIE); }
    case 0x305u: { return g(S_MTVEC); }
    case 0x306u: { return g(S_MCOUNTEREN); }
    case 0x310u: { return 0u; }
    case 0x340u: { return g(S_MSCRATCH); }
    case 0x341u: { return g(S_MEPC); }
    case 0x342u: { return g(S_MCAUSE); }
    case 0x343u: { return g(S_MTVAL); }
    case 0x344u: { return g(S_MIP); }
    case 0x3a0u: { return g(S_PMPCFG0); }
    case 0x3b0u: { return g(S_PMPADDR0); }
    case 0xb00u: { return g(S_CYCLE_LO); }
    case 0xb02u: { return g(S_INSTRET_LO); }
    case 0xb80u: { return g(S_CYCLE_HI); }
    case 0xb82u: { return g(S_INSTRET_HI); }
    case 0xc00u, 0xc01u: { if (counter_ok(csr)) { return g(S_CYCLE_LO); } }
    case 0xc02u: { if (counter_ok(csr)) { return g(S_INSTRET_LO); } }
    case 0xc80u, 0xc81u: { if (counter_ok(csr)) { return g(S_CYCLE_HI); } }
    case 0xc82u: { if (counter_ok(csr)) { return g(S_INSTRET_HI); } }
    default: {
      if ((csr >= 0x3a1u && csr <= 0x3a3u) || (csr >= 0x3b1u && csr <= 0x3bfu) || (csr >= 0x7a0u && csr <= 0x7a3u) ||
          (csr >= 0x320u && csr <= 0x33fu) || (csr >= 0xb03u && csr <= 0xb1fu) || (csr >= 0xb83u && csr <= 0xb9fu) ||
          (csr >= 0xf11u && csr <= 0xf15u)) { return 0u; }
      if ((csr >= 0xc03u && csr <= 0xc1fu) || (csr >= 0xc83u && csr <= 0xc9fu)) { if (counter_ok(csr)) { return 0u; } }
    }
  }
  raise(2u, 0u);
  return 0u;
}

fn csr_write(csr: u32, v: u32) -> bool {
  switch (csr) {
    case 0x100u: { p(S_MSTATUS, (g(S_MSTATUS) & ~SSTATUS_W) | (v & SSTATUS_W)); }
    case 0x104u: { let d = g(S_MIDELEG); p(S_MIE, (g(S_MIE) & ~d) | (v & d)); }
    case 0x105u: { p(S_STVEC, v & ~2u); }
    case 0x106u: { p(S_SCOUNTEREN, v); }
    case 0x140u: { p(S_SSCRATCH, v); }
    case 0x141u: { p(S_SEPC, v & ~3u); }
    case 0x142u: { p(S_SCAUSE, v); }
    case 0x143u: { p(S_STVAL, v); }
    case 0x144u: { let m = g(S_MIDELEG) & 2u; p(S_MIP, (g(S_MIP) & ~m) | (v & m)); }
    case 0x180u: { p(S_SATP, v & 0x803fffffu); }
    case 0x300u: {
      var w = MSTATUS_W;
      if (((v >> 11u) & 3u) == 2u) { w = w & ~MS_MPP; }
      p(S_MSTATUS, (g(S_MSTATUS) & ~w) | (v & w));
    }
    case 0x302u: { p(S_MEDELEG, v & 0xb3ffu); }
    case 0x303u: { p(S_MIDELEG, v & 0x222u); }
    case 0x304u: { p(S_MIE, v & 0xaaau); }
    case 0x305u: { p(S_MTVEC, v & ~2u); }
    case 0x306u: { p(S_MCOUNTEREN, v); }
    case 0x340u: { p(S_MSCRATCH, v); }
    case 0x341u: { p(S_MEPC, v & ~3u); }
    case 0x342u: { p(S_MCAUSE, v); }
    case 0x343u: { p(S_MTVAL, v); }
    case 0x344u: { let m = select(0x22u, 0x2u, (g(S_FLAGS) & F_SBI) != 0u); p(S_MIP, (g(S_MIP) & ~m) | (v & m)); }
    case 0x3a0u: { p(S_PMPCFG0, v); }
    case 0x3b0u: { p(S_PMPADDR0, v); }
    case 0xb00u: { p(S_CYCLE_LO, v); }
    case 0xb80u: { p(S_CYCLE_HI, v); }
    case 0xb02u: { p(S_INSTRET_LO, v); return true; }
    case 0xb82u: { p(S_INSTRET_HI, v); return true; }
    default: {}
  }
  return false;
}

// ---- execute -----------------------------------------------------------------------------------

fn mulhu(a: u32, b: u32) -> u32 {
  let al = a & 0xffffu; let ah = a >> 16u; let bl = b & 0xffffu; let bh = b >> 16u;
  let ll = al * bl; let lh = al * bh; let hl = ah * bl; let hh = ah * bh;
  let mid = (ll >> 16u) + (lh & 0xffffu) + (hl & 0xffffu);
  return hh + (lh >> 16u) + (hl >> 16u) + (mid >> 16u);
}

// Returns false if the instruction stalled (no effect, retry later).
fn exec() -> bool {
  let pc = g(S_PC);
  exc = NONE;
  stall = false;
  var inst = 0u;
  let ipa = translate(pc, ACC_FETCH);
  if (exc == NONE) {
    let off = ipa - MAP_RAM;
    if (off < g(S_RAM_SIZE)) { inst = ram[RB + (off >> 2u)]; } else { raise(1u, pc); }
  }
  if (exc != NONE) { trap(exc, tval); tick(); return true; }

  let op = inst & 0x7fu;
  let rd = (inst >> 7u) & 31u;
  let f3 = (inst >> 12u) & 7u;
  let rs1 = (inst >> 15u) & 31u;
  let rs2 = (inst >> 20u) & 31u;
  let a = xr(rs1);
  let b = xr(rs2);
  let immi = u32(sx(inst) >> 20u);
  var npc = pc + 4u;
  var v = 0u;
  var wr = true;
  var instret_written = false;

  switch (op) {
    case 0x37u: { v = inst & 0xfffff000u; }
    case 0x17u: { v = pc + (inst & 0xfffff000u); }
    case 0x6fu: {
      let imm = (u32(sx(inst) >> 11u) & 0xfff00000u) | (inst & 0xff000u) | ((inst >> 9u) & 0x800u) | ((inst >> 20u) & 0x7feu);
      let t = pc + imm;
      if ((t & 3u) != 0u) { raise(0u, t); } else { v = npc; npc = t; }
    }
    case 0x67u: {
      if (f3 != 0u) { raise(2u, inst); }
      else {
        let t = (a + immi) & ~1u;
        if ((t & 3u) != 0u) { raise(0u, t); } else { v = npc; npc = t; }
      }
    }
    case 0x63u: {
      wr = false;
      var take = false;
      switch (f3) {
        case 0u: { take = a == b; }
        case 1u: { take = a != b; }
        case 4u: { take = sx(a) < sx(b); }
        case 5u: { take = sx(a) >= sx(b); }
        case 6u: { take = a < b; }
        case 7u: { take = a >= b; }
        default: { raise(2u, inst); }
      }
      if (take) {
        let imm = (u32(sx(inst) >> 19u) & 0xfffff000u) | ((inst << 4u) & 0x800u) | ((inst >> 20u) & 0x7e0u) | ((inst >> 7u) & 0x1eu);
        let t = pc + imm;
        if ((t & 3u) != 0u) { raise(0u, t); } else { npc = t; }
      }
    }
    case 0x03u: {
      let addr = a + immi;
      switch (f3) {
        case 0u: { v = u32((sx(load(addr, 1u)) << 24u) >> 24u); }
        case 1u: { v = u32((sx(load(addr, 2u)) << 16u) >> 16u); }
        case 2u: { v = load(addr, 4u); }
        case 4u: { v = load(addr, 1u); }
        case 5u: { v = load(addr, 2u); }
        default: { raise(2u, inst); }
      }
    }
    case 0x23u: {
      wr = false;
      let addr = a + ((immi & ~31u) | rd);
      if (f3 > 2u) { raise(2u, inst); }
      else {
        store(addr, 1u << f3, b);
        if (stall) { return false; }
      }
    }
    case 0x13u: {
      let f7 = inst >> 25u;
      switch (f3) {
        case 0u: { v = a + immi; }
        case 2u: { v = select(0u, 1u, sx(a) < sx(immi)); }
        case 3u: { v = select(0u, 1u, a < immi); }
        case 4u: { v = a ^ immi; }
        case 6u: { v = a | immi; }
        case 7u: { v = a & immi; }
        case 1u: { if (f7 != 0u) { raise(2u, inst); } else { v = a << rs2; } }
        default: {
          if (f7 == 0u) { v = a >> rs2; }
          else if (f7 == 0x20u) { v = u32(sx(a) >> rs2); }
          else { raise(2u, inst); }
        }
      }
    }
    case 0x33u: {
      let f7 = inst >> 25u;
      if (f7 == 1u) {
        switch (f3) {
          case 0u: { v = a * b; }
          case 1u: { v = mulhu(a, b) - (u32(sx(a) >> 31u) & b) - (u32(sx(b) >> 31u) & a); }
          case 2u: { v = mulhu(a, b) - (u32(sx(a) >> 31u) & b); }
          case 3u: { v = mulhu(a, b); }
          case 4u: {
            if (b == 0u) { v = 0xffffffffu; }
            else if (a == 0x80000000u && b == 0xffffffffu) { v = a; }
            else { v = u32(sx(a) / sx(b)); }
          }
          case 5u: { if (b == 0u) { v = 0xffffffffu; } else { v = a / b; } }
          case 6u: {
            if (b == 0u) { v = a; }
            else if (a == 0x80000000u && b == 0xffffffffu) { v = 0u; }
            else { v = u32(sx(a) % sx(b)); }
          }
          default: { if (b == 0u) { v = a; } else { v = a % b; } }
        }
      } else if (f7 == 0u) {
        switch (f3) {
          case 0u: { v = a + b; }
          case 1u: { v = a << (b & 31u); }
          case 2u: { v = select(0u, 1u, sx(a) < sx(b)); }
          case 3u: { v = select(0u, 1u, a < b); }
          case 4u: { v = a ^ b; }
          case 5u: { v = a >> (b & 31u); }
          case 6u: { v = a | b; }
          default: { v = a & b; }
        }
      } else if (f7 == 0x20u && f3 == 0u) { v = a - b; }
      else if (f7 == 0x20u && f3 == 5u) { v = u32(sx(a) >> (b & 31u)); }
      else { raise(2u, inst); }
    }
    case 0x0fu: { wr = false; if (f3 > 1u) { raise(2u, inst); } }
    case 0x73u: {
      let prv = g(S_PRIV);
      if (f3 == 0u) {
        wr = false;
        if (inst == 0x00000073u) {
          if (prv == 1u && (g(S_FLAGS) & F_SBI) != 0u) { if (!sbi()) { return false; } }
          else { raise(8u + prv, 0u); }
        } else if (inst == 0x00100073u) { raise(3u, pc); }
        else if (inst == 0x30200073u) {
          if (prv < 3u) { raise(2u, inst); }
          else {
            let ms = g(S_MSTATUS);
            let mpp = (ms >> 11u) & 3u;
            var n = (ms & ~(MS_MIE | MS_MPP)) | ((ms & MS_MPIE) >> 4u) | MS_MPIE;
            if (mpp != 3u) { n = n & ~MS_MPRV; }
            p(S_MSTATUS, n); p(S_PRIV, mpp); npc = g(S_MEPC);
          }
        } else if (inst == 0x10200073u) {
          let ms = g(S_MSTATUS);
          if (prv < 1u || (prv == 1u && (ms & MS_TSR) != 0u)) { raise(2u, inst); }
          else {
            let spp = (ms >> 8u) & 1u;
            p(S_MSTATUS, (ms & ~(MS_SIE | MS_SPP | MS_MPRV)) | ((ms & MS_SPIE) >> 4u) | MS_SPIE);
            p(S_PRIV, spp); npc = g(S_SEPC);
          }
        } else if (inst == 0x10500073u) {
          if (prv == 0u || (prv == 1u && (g(S_MSTATUS) & MS_TW) != 0u)) { raise(2u, inst); } else { p(S_WFI, 1u); }
        } else if ((inst >> 25u) == 0x09u && rd == 0u) {
          if (prv == 0u || (prv == 1u && (g(S_MSTATUS) & MS_TVM) != 0u)) { raise(2u, inst); }
        } else { raise(2u, inst); }
      } else if (f3 == 4u) { raise(2u, inst); }
      else {
        let csr = inst >> 20u;
        let kind = f3 & 3u;
        let src = select(a, rs1, (f3 & 4u) != 0u);
        let write = kind == 1u || rs1 != 0u;
        if (((csr >> 8u) & 3u) > prv || (write && (csr >> 10u) == 3u)) { raise(2u, inst); }
        else {
          let old = csr_read(csr);
          if (exc != NONE) { tval = inst; }
          else {
            if (write) {
              var nv = old & ~src;
              if (kind == 1u) { nv = src; } else if (kind == 2u) { nv = old | src; }
              instret_written = csr_write(csr, nv);
            }
            v = old;
          }
        }
      }
    }
    case 0x2fu: {
      let f5 = inst >> 27u;
      if (f3 != 2u) { raise(2u, inst); }
      else if (f5 == 0x02u) {
        if (rs2 != 0u) { raise(2u, inst); }
        else if ((a & 3u) != 0u) { raise(4u, a); }
        else {
          let pa = translate(a, ACC_LOAD);
          if (exc == NONE) {
            let off = pa - MAP_RAM;
            if (off >= g(S_RAM_SIZE)) { raise(5u, a); }
            else { v = ram[RB + (off >> 2u)]; p(S_RES_ADDR, pa); p(S_RES_VALID, 1u); }
          }
        }
      } else if (f5 != 0x03u && f5 != 0x01u && f5 != 0x00u && f5 != 0x04u && f5 != 0x0cu && f5 != 0x08u && f5 != 0x10u && f5 != 0x14u && f5 != 0x18u && f5 != 0x1cu) {
        raise(2u, inst);
      } else if ((a & 3u) != 0u) { raise(6u, a); }
      else {
        let pa = translate(a, ACC_STORE);
        if (exc == NONE) {
          let off = pa - MAP_RAM;
          if (off >= g(S_RAM_SIZE)) { raise(7u, a); }
          else {
            let i = RB + (off >> 2u);
            let m = ram[i];
            if (f5 == 0x03u) {
              let ok = g(S_RES_VALID) == 1u && g(S_RES_ADDR) == pa;
              if (ok) { ram[i] = b; }
              p(S_RES_VALID, 0u);
              v = select(1u, 0u, ok);
            } else {
              var n = 0u;
              switch (f5) {
                case 0x01u: { n = b; }
                case 0x00u: { n = m + b; }
                case 0x04u: { n = m ^ b; }
                case 0x0cu: { n = m & b; }
                case 0x08u: { n = m | b; }
                case 0x10u: { n = select(b, m, sx(m) < sx(b)); }
                case 0x14u: { n = select(b, m, sx(m) > sx(b)); }
                case 0x18u: { n = select(b, m, m < b); }
                default: { n = select(b, m, m > b); }
              }
              ram[i] = n;
              v = m;
            }
          }
        }
      }
    }
    default: { raise(2u, inst); }
  }

  if (exc != NONE) { trap(exc, tval); tick(); return true; }
  if (wr && rd != 0u) { p(rd, v); }
  p(S_PC, npc);
  if (!instret_written) {
    let lo = g(S_INSTRET_LO) + 1u;
    p(S_INSTRET_LO, lo);
    if (lo == 0u) { p(S_INSTRET_HI, g(S_INSTRET_HI) + 1u); }
  }
  tick();
  return true;
}

@compute @workgroup_size(64)
fn run(@builtin(global_invocation_id) gid: vec3u) {
  let m = gid.x;
  if (m >= P.count) { return; }
  B = m * S_WORDS;
  RB = g(S_RAM_BASE);
  IOB = g(S_IO_BASE);
  var n = 0u;
  if (g(S_HALT) == 0u) {
    update_irq();
    let tip_bit = select(0x80u, 0x20u, (g(S_FLAGS) & F_SBI) != 0u);
    loop {
      if (n >= P.budget || g(S_HALT) != 0u) { break; }
      let chi = g(S_CYCLE_HI); let khi = g(S_MTIMECMP_HI);
      let tip = chi > khi || (chi == khi && g(S_CYCLE_LO) >= g(S_MTIMECMP_LO));
      p(S_MIP, select(g(S_MIP) & ~tip_bit, g(S_MIP) | tip_bit, tip));
      let pend = g(S_MIP) & g(S_MIE);
      if (g(S_WFI) != 0u) {
        if (pend == 0u) {
          if ((g(S_MIE) & tip_bit) != 0u && !(khi == 0xffffffffu && g(S_MTIMECMP_LO) == 0xffffffffu)) {
            p(S_CYCLE_LO, g(S_MTIMECMP_LO)); p(S_CYCLE_HI, khi);
            n++;
            continue;
          }
          break;
        }
        p(S_WFI, 0u);
      }
      if (pend != 0u && interrupt(pend)) { tick(); n++; continue; }
      if (!exec()) { break; }
      n++;
    }
  }
  p(S_LAST_STEPS, n);
}
