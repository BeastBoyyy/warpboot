// WarpBoot machine core. One invocation = one hart = one machine. Mirrors ref/machine.ts function by
// function (differential testing compares the two bit for bit). Layout constants (S_*, IO_*, MAP_*) are
// prepended by the host from ref/layout.ts, together with one private variable per state word (s_*), the
// register file X and load_state/save_state: a dispatch works on private copies, not on the storage buffer.

struct Params { budget: u32, count: u32, pool_base: u32, pool_pages: u32 }

@group(0) @binding(0) var<storage, read_write> st: array<u32>;
@group(0) @binding(1) var<storage, read_write> ram: array<u32>;
@group(0) @binding(2) var<storage, read_write> io: array<u32>;
@group(0) @binding(3) var<uniform> P: Params;
@group(0) @binding(4) var<storage, read_write> pmap: array<u32>;          // per machine: page -> pool page + 1, 0 = base page
@group(0) @binding(5) var<storage, read_write> alloc: array<atomic<u32>>; // [0] = pool pages handed out

const MS_SIE: u32 = 2u; const MS_MIE: u32 = 8u; const MS_SPIE: u32 = 32u; const MS_MPIE: u32 = 128u; const MS_SPP: u32 = 256u;
const MS_MPP: u32 = 6144u; const MS_MPRV: u32 = 131072u; const MS_SUM: u32 = 262144u; const MS_MXR: u32 = 524288u;
const MS_TVM: u32 = 1048576u; const MS_TW: u32 = 2097152u; const MS_TSR: u32 = 4194304u;
const MSTATUS_W: u32 = 0x7e19aau;
const SSTATUS_W: u32 = 0xc0122u;
override RVC: bool = false;  // some machine has 16-bit instructions (F_RVC); the test alone costs 6%
const ACC_FETCH: u32 = 0u; const ACC_LOAD: u32 = 1u; const ACC_STORE: u32 = 2u;
const NONE: u32 = 0xffffffffu;
const HALT_SHUTDOWN: u32 = 0x5555u;
const HALT_OOM: u32 = 0x4f4f4du;

var<private> RB: u32;     // RAM base (words)
var<private> IOB: u32;    // IO base (words)
var<private> exc: u32;    // pending exception cause, NONE if none
var<private> tval: u32;
var<private> stall: bool;
var<private> no_dev: bool;  // set by mmio_read when no device answers (any u32 is a valid register value)

// Translation cache, invisible to the guest: one entry for fetches, one for data. An entry keeps the leaf PTE
// of a successful walk and the RAM pages its PTEs were read from; any store to one of those pages, or a satp
// write, drops it, so every access sees exactly what a fresh walk would (the reference has no cache, and the
// differential harness checks the two agree). Hardware never writes PTEs (Svade), and the cache lives only
// for one dispatch.
struct Tlb { va: u32, pte: u32, lvl: u32, p1: u32, p0: u32 }  // lvl 2 = empty
var<private> TLB: array<Tlb, 2>;
// Fetch cache: the page of the last fetch and the RAM word index of its first word, so fetches within the
// same page skip translation and the copy-on-write lookup. Dropped on traps, xRET, satp writes, page copies
// and whenever a TLB entry is dropped.
var<private> FC_PAGE: u32;
var<private> FC_BASE: u32;

fn sx(v: u32) -> i32 { return bitcast<i32>(v); }

fn raise(cause: u32, tv: u32) { if (exc == NONE) { exc = cause; tval = tv; } }

fn tick() {
  let lo = s_CYCLE_LO + 1u;
  s_CYCLE_LO = lo;
  if (lo == 0u) { s_CYCLE_HI = s_CYCLE_HI + 1u; }
}

fn trap(cause: u32, tv: u32) {
  let prv = s_PRIV;
  let is_int = cause >> 31u;
  let code = cause & 0x7fffffffu;
  var dl: u32 = s_MEDELEG;
  if (is_int != 0u) { dl = s_MIDELEG; }
  let deleg = prv <= 1u && ((dl >> code) & 1u) == 1u;
  var ms = s_MSTATUS;
  if (deleg) {
    s_SEPC = s_PC; s_SCAUSE = cause; s_STVAL = tv;
    ms = (ms & ~(MS_SPIE | MS_SIE | MS_SPP)) | ((ms & MS_SIE) << 4u) | (prv << 8u);
    s_PRIV = 1u; FC_PAGE = NONE;
    let tv2 = s_STVEC;
    var off = 0u;
    if ((tv2 & 1u) != 0u && is_int != 0u) { off = 4u * code; }
    s_PC = (tv2 & ~3u) + off;
  } else {
    s_MEPC = s_PC; s_MCAUSE = cause; s_MTVAL = tv;
    ms = (ms & ~(MS_MPIE | MS_MIE | MS_MPP)) | ((ms & MS_MIE) << 4u) | (prv << 11u);
    s_PRIV = 3u; FC_PAGE = NONE;
    let tv2 = s_MTVEC;
    var off = 0u;
    if ((tv2 & 1u) != 0u && is_int != 0u) { off = 4u * code; }
    s_PC = (tv2 & ~3u) + off;
  }
  s_MSTATUS = ms;
  s_WFI = 0u;
}

fn interrupt(pend: u32) -> bool {
  let prv = s_PRIV;
  let ms = s_MSTATUS;
  let deleg = s_MIDELEG;
  let m_on = prv < 3u || (ms & MS_MIE) != 0u;
  let s_on = prv < 1u || (prv == 1u && (ms & MS_SIE) != 0u);
  var cand = 0u;
  if (m_on) { cand = cand | (pend & ~deleg); }
  if (s_on && cand == 0u) { cand = pend & deleg; }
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

// RAM word index of byte offset `off` of this machine's RAM: its own page if it has one, else the base image.
fn ram_index(off: u32) -> u32 {
  if (s_PMAP_BASE != NONE) {
    let e = pmap[s_PMAP_BASE + (off >> 12u)];
    if (e != 0u) { return P.pool_base + ((e - 1u) << 10u) + ((off >> 2u) & 1023u); }
  }
  return RB + (off >> 2u);
}

fn ram_rd(off: u32) -> u32 { return ram[ram_index(off)]; }

// Copy-on-write store: the first store that changes a shared base page copies it into a pool page.
fn ram_wr(off: u32, w: u32) {
  let pg = off >> 12u;
  for (var k = 0u; k < 2u; k++) { if (pg == TLB[k].p1 || pg == TLB[k].p0) { TLB[k].lvl = 2u; FC_PAGE = NONE; } }
  var i = ram_index(off);
  if (s_PMAP_BASE != NONE && i < P.pool_base) {
    if (ram[i] == w) { return; }  // silent store: nothing to copy
    FC_PAGE = NONE;
    let k = atomicAdd(&alloc[0], 1u);
    if (k >= P.pool_pages) { s_HALT = HALT_OOM; return; }
    let src = RB + ((off >> 12u) << 10u);
    let dst = P.pool_base + (k << 10u);
    for (var j = 0u; j < 1024u; j++) { ram[dst + j] = ram[src + j]; }
    pmap[s_PMAP_BASE + (off >> 12u)] = k + 1u;
    i = dst + ((off >> 2u) & 1023u);
  }
  ram[i] = w;
}

fn pf_cause(acc: u32) -> u32 { return select(select(15u, 13u, acc == ACC_LOAD), 12u, acc == ACC_FETCH); }
fn af_cause(acc: u32) -> u32 { return select(select(7u, 5u, acc == ACC_LOAD), 1u, acc == ACC_FETCH); }

fn translate(va: u32, acc: u32) -> u32 {
  let ms = s_MSTATUS;
  var prv = s_PRIV;
  if (acc != ACC_FETCH && (ms & MS_MPRV) != 0u && prv == 3u) { prv = (ms >> 11u) & 3u; }
  let satp = s_SATP;
  if (prv == 3u || (satp >> 31u) == 0u) { return va; }
  let ti = select(1u, 0u, acc == ACC_FETCH);
  let e = TLB[ti];
  var pte = 0u;
  var level = 1u;
  if ((e.lvl == 0u && (va >> 12u) == (e.va >> 12u)) || (e.lvl == 1u && (va >> 22u) == (e.va >> 22u))) {
    pte = e.pte; level = e.lvl;
  } else {
  var ppn = satp & 0x3fffffu;
  var p1 = 0u;
  loop {
    if (ppn >= 0x100000u) { raise(af_cause(acc), va); return 0u; }
    var vpn = (va >> 12u) & 0x3ffu;
    if (level == 1u) { vpn = va >> 22u; }
    let pa = (ppn << 12u) + (vpn << 2u);
    let off = pa - MAP_RAM;
    if (off >= s_RAM_SIZE) { raise(af_cause(acc), va); return 0u; }
    pte = ram_rd(off);
    if (level == 1u) { p1 = off >> 12u; }
    if ((pte & 1u) == 0u || (pte & 6u) == 4u) { raise(pf_cause(acc), va); return 0u; }
    if ((pte & 0xau) != 0u) {
      TLB[ti] = Tlb(va, pte, level, p1, off >> 12u);  // checks below run on hits too
      break;
    }
    if (level == 0u) { raise(pf_cause(acc), va); return 0u; }
    if ((pte & 0xd0u) != 0u) { raise(pf_cause(acc), va); return 0u; }  // D, A, U are reserved in a pointer
    ppn = pte >> 10u;
    level = 0u;
  }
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
  if (off < s_RAM_SIZE) {
    let w = ram_rd(off);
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
  if (off < s_RAM_SIZE) {
    if (size == 4u) { ram_wr(off, v); }
    else {
      let sh = (off & 3u) << 3u;
      let m = select(0xffffu, 0xffu, size == 1u) << sh;
      ram_wr(off, (ram_rd(off) & ~m) | ((v << sh) & m));
    }
    let th = s_TOHOST;
    if (pa == th && th != 0u && v != 0u) { s_HALT = v; }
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
  let ier = s_UART_IER;
  return ((ier & 1u) != 0u && rx_avail()) || ((ier & 2u) != 0u && tx_space() > 0u);
}

fn update_irq() {
  let pending = uart_line() && s_PLIC_CLAIMED == 0u;
  let prio = s_PLIC_PRIO;
  let m = pending && ((s_PLIC_EN0 >> UART_IRQ) & 1u) == 1u && prio > s_PLIC_TH0;
  let sv = pending && ((s_PLIC_EN1 >> UART_IRQ) & 1u) == 1u && prio > s_PLIC_TH1;
  s_MIP = (s_MIP & ~0xa00u) | select(0u, 0x800u, m) | select(0u, 0x200u, sv) | (s_EXTRA & 0x200u);
}

fn mmio_read(pa: u32) -> u32 {
  no_dev = false;
  var off = pa - MAP_UART;
  if (off < MAP_UART_SIZE) {
    let dlab = (s_UART_LCR & 0x80u) != 0u;
    var v = 0u;
    switch (off & 7u) {
      case 0u: { if (dlab) { v = s_UART_DLL; } else { let b = rx_pop(); v = select(b, 0u, b == NONE); } }
      case 1u: { v = select(s_UART_IER, s_UART_DLM, dlab); }
      case 2u: {
        let ier = s_UART_IER;
        if ((ier & 1u) != 0u && rx_avail()) { v = 4u; } else if ((ier & 2u) != 0u && tx_space() > 0u) { v = 2u; } else { v = 1u; }
        if ((s_UART_FCR & 1u) != 0u) { v = v | 0xc0u; }
      }
      case 3u: { v = s_UART_LCR; }
      case 4u: { v = s_UART_MCR; }
      case 5u: { v = select(0u, 1u, rx_avail()) | select(0u, 0x60u, tx_space() > 0u); }
      case 6u: { v = 0xb0u; }
      default: { v = s_UART_SCR; }
    }
    update_irq();
    return v;
  }
  off = pa - MAP_CLINT;
  if (off < MAP_CLINT_SIZE) {
    switch (off) {
      case 0u: { return (s_MIP >> 3u) & 1u; }
      case 0x4000u: { return s_MTIMECMP_LO; }
      case 0x4004u: { return s_MTIMECMP_HI; }
      case 0xbff8u: { return s_CYCLE_LO; }
      case 0xbffcu: { return s_CYCLE_HI; }
      default: { return 0u; }
    }
  }
  off = pa - MAP_PLIC;
  if (off < MAP_PLIC_SIZE) {
    if (off == 4u * UART_IRQ) { return s_PLIC_PRIO; }
    if (off == 0x1000u) { return select(0u, 1u << UART_IRQ, uart_line() && s_PLIC_CLAIMED == 0u); }
    if (off == 0x2000u) { return s_PLIC_EN0; }
    if (off == 0x2080u) { return s_PLIC_EN1; }
    if (off == 0x200000u) { return s_PLIC_TH0; }
    if (off == 0x201000u) { return s_PLIC_TH1; }
    if (off == 0x200004u || off == 0x201004u) {
      let en = select(s_PLIC_EN1, s_PLIC_EN0, off == 0x200004u);
      var id = 0u;
      if (uart_line() && s_PLIC_CLAIMED == 0u && ((en >> UART_IRQ) & 1u) != 0u && s_PLIC_PRIO > 0u) { id = UART_IRQ; s_PLIC_CLAIMED = 1u; }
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
    let dlab = (s_UART_LCR & 0x80u) != 0u;
    let v = val & 0xffu;
    switch (off & 7u) {
      case 0u: {
        if (dlab) { s_UART_DLL = v; }
        else if (tx_space() == 0u) { stall = true; return true; }
        else { tx_push(v); }
      }
      case 1u: { if (dlab) { s_UART_DLM = v; } else { s_UART_IER = v & 0x0fu; } }
      case 2u: { s_UART_FCR = v & 1u; }
      case 3u: { s_UART_LCR = v; }
      case 4u: { s_UART_MCR = v & 0x1fu; }
      case 7u: { s_UART_SCR = v; }
      default: {}
    }
    update_irq();
    return true;
  }
  off = pa - MAP_CLINT;
  if (off < MAP_CLINT_SIZE) {
    if (off == 0u) { s_MIP = (s_MIP & ~8u) | ((val & 1u) << 3u); }
    else if (off == 0x4000u) { s_MTIMECMP_LO = val; }
    else if (off == 0x4004u) { s_MTIMECMP_HI = val; }
    else if (off == 0xbff8u) { s_CYCLE_LO = val; }
    else if (off == 0xbffcu) { s_CYCLE_HI = val; }
    return true;
  }
  off = pa - MAP_PLIC;
  if (off < MAP_PLIC_SIZE) {
    if (off == 4u * UART_IRQ) { s_PLIC_PRIO = val & 7u; }
    else if (off == 0x2000u) { s_PLIC_EN0 = val & (1u << UART_IRQ); }
    else if (off == 0x2080u) { s_PLIC_EN1 = val & (1u << UART_IRQ); }
    else if (off == 0x200000u) { s_PLIC_TH0 = val & 7u; }
    else if (off == 0x201000u) { s_PLIC_TH1 = val & 7u; }
    else if ((off == 0x200004u || off == 0x201004u) && val == UART_IRQ) { s_PLIC_CLAIMED = 0u; }
    update_irq();
    return true;
  }
  return false;
}

// ---- SBI ---------------------------------------------------------------------------------------

fn sbi() -> bool {
  let eid = XW[(17u) * 64u + LID]; let fid = XW[(16u) * 64u + LID]; let a0 = XW[(10u) * 64u + LID]; let a1 = XW[(11u) * 64u + LID];
  var err = 0u; var val = 0u;
  if (eid < 0x10u) {
    switch (eid) {
      case 0x00u: { s_MTIMECMP_LO = a0; s_MTIMECMP_HI = a1; }
      case 0x01u: { if (tx_space() == 0u) { return false; } tx_push(a0); }
      case 0x02u: { err = rx_pop(); update_irq(); }
      case 0x08u: { s_HALT = HALT_SHUTDOWN; }
      case 0x05u, 0x06u, 0x07u: {}
      default: { err = 0xfffffffeu; }
    }
    XW[(10u) * 64u + LID] = err;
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
    case 0x54494d45u: { if (fid == 0u) { s_MTIMECMP_LO = a0; s_MTIMECMP_HI = a1; } else { err = 0xfffffffeu; } }
    case 0x735049u, 0x52464e43u: {}
    case 0x53525354u: { if (fid == 0u) { s_HALT = HALT_SHUTDOWN; } else { err = 0xfffffffeu; } }
    default: { err = 0xfffffffeu; }
  }
  XW[(10u) * 64u + LID] = err; XW[(11u) * 64u + LID] = val;
  return true;
}

// ---- CSRs --------------------------------------------------------------------------------------

fn counter_ok(csr: u32) -> bool {
  let prv = s_PRIV;
  let bit = 1u << (csr & 31u);
  if (prv < 3u && (s_MCOUNTEREN & bit) == 0u) { return false; }
  if (prv < 1u && (s_SCOUNTEREN & bit) == 0u) { return false; }
  return true;
}

fn csr_read(csr: u32) -> u32 {
  switch (csr) {
    case 0x100u: { return s_MSTATUS & SSTATUS_W; }
    case 0x104u: { return s_MIE & s_MIDELEG; }
    case 0x105u: { return s_STVEC; }
    case 0x106u: { return s_SCOUNTEREN; }
    case 0x10au: { return (s_EXTRA >> 1u) & 1u; }
    case 0x140u: { return s_SSCRATCH; }
    case 0x141u: { return s_SEPC; }
    case 0x142u: { return s_SCAUSE; }
    case 0x143u: { return s_STVAL; }
    case 0x144u: { return s_MIP & s_MIDELEG; }
    case 0x180u: { if (!(s_PRIV == 1u && (s_MSTATUS & MS_TVM) != 0u)) { return s_SATP; } }
    case 0x300u: { return s_MSTATUS; }
    case 0x301u: { return MISA | ((s_FLAGS & F_RVC) << 1u); }
    case 0x302u: { return s_MEDELEG; }
    case 0x303u: { return s_MIDELEG; }
    case 0x304u: { return s_MIE; }
    case 0x305u: { return s_MTVEC; }
    case 0x306u: { return s_MCOUNTEREN; }
    case 0x30au: { return s_EXTRA & 1u; }
    case 0x310u, 0x31au: { return 0u; }
    case 0x340u: { return s_MSCRATCH; }
    case 0x341u: { return s_MEPC; }
    case 0x342u: { return s_MCAUSE; }
    case 0x343u: { return s_MTVAL; }
    case 0x344u: { return s_MIP; }
    case 0x3a0u: { return s_PMPCFG0; }
    case 0x3b0u: { return s_PMPADDR0; }
    case 0xb00u: { return s_CYCLE_LO; }
    case 0xb02u: { return s_INSTRET_LO; }
    case 0xb80u: { return s_CYCLE_HI; }
    case 0xb82u: { return s_INSTRET_HI; }
    case 0xc00u, 0xc01u: { if (counter_ok(csr)) { return s_CYCLE_LO; } }
    case 0xc02u: { if (counter_ok(csr)) { return s_INSTRET_LO; } }
    case 0xc80u, 0xc81u: { if (counter_ok(csr)) { return s_CYCLE_HI; } }
    case 0xc82u: { if (counter_ok(csr)) { return s_INSTRET_HI; } }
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
    case 0x100u: { s_MSTATUS = (s_MSTATUS & ~SSTATUS_W) | (v & SSTATUS_W); }
    case 0x104u: { let d = s_MIDELEG; s_MIE = (s_MIE & ~d) | (v & d); }
    case 0x105u: { s_STVEC = v & ~2u; }
    case 0x106u: { s_SCOUNTEREN = v; }
    case 0x10au: { s_EXTRA = (s_EXTRA & ~2u) | ((v & 1u) << 1u); }
    case 0x140u: { s_SSCRATCH = v; }
    case 0x141u: { s_SEPC = v & ~unaligned(); }
    case 0x142u: { s_SCAUSE = v; }
    case 0x143u: { s_STVAL = v; }
    case 0x144u: { let m = s_MIDELEG & 2u; s_MIP = (s_MIP & ~m) | (v & m); }
    case 0x180u: { s_SATP = v & 0x803fffffu; TLB[0].lvl = 2u; TLB[1].lvl = 2u; FC_PAGE = NONE; }
    case 0x300u: {
      var w = MSTATUS_W;
      if (((v >> 11u) & 3u) == 2u) { w = w & ~MS_MPP; }
      s_MSTATUS = (s_MSTATUS & ~w) | (v & w);
    }
    case 0x302u: { s_MEDELEG = v & 0xb3ffu; }
    case 0x303u: { s_MIDELEG = v & 0x222u; }
    case 0x304u: { s_MIE = v & 0xaaau; }
    case 0x305u: { s_MTVEC = v & ~2u; }
    case 0x306u: { s_MCOUNTEREN = v; }
    case 0x30au: { s_EXTRA = (s_EXTRA & ~1u) | (v & 1u); }
    case 0x340u: { s_MSCRATCH = v; }
    case 0x341u: { s_MEPC = v & ~unaligned(); }
    case 0x342u: { s_MCAUSE = v; }
    case 0x343u: { s_MTVAL = v; }
    case 0x344u: { let m = select(0x22u, 0x2u, (s_FLAGS & F_SBI) != 0u); s_MIP = (s_MIP & ~m) | (v & m); s_EXTRA = (s_EXTRA & ~0x200u) | (v & 0x200u); update_irq(); }
    case 0x3a0u: { s_PMPCFG0 = v; }
    case 0x3b0u: { s_PMPADDR0 = v; }
    case 0xb00u: { s_CYCLE_LO = v; }
    case 0xb80u: { s_CYCLE_HI = v; }
    case 0xb02u: { s_INSTRET_LO = v; return true; }
    case 0xb82u: { s_INSTRET_HI = v; return true; }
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

/** Address bits that must be 0 in a jump target. */
fn unaligned() -> u32 { return select(3u, 1u, RVC && (s_FLAGS & F_RVC) != 0u); }

// Returns false if the instruction stalled (no effect, retry later).
fn exec() -> bool {
  let pc = s_PC;
  exc = NONE;
  stall = false;
  var inst = 0u;
  if ((pc >> 12u) == FC_PAGE) {
    inst = ram[FC_BASE + ((pc & 0xfffu) >> 2u)];
  } else {
    let ipa = translate(pc, ACC_FETCH);
    if (exc == NONE) {
      let off = ipa - MAP_RAM;
      if (off < s_RAM_SIZE) {
        FC_BASE = ram_index(off & 0xfffff000u);
        FC_PAGE = pc >> 12u;
        inst = ram[FC_BASE + ((pc & 0xfffu) >> 2u)];
      } else { raise(1u, pc); }
    }
  }
  var size = 4u;
  if (RVC && (s_FLAGS & F_RVC) != 0u && exc == NONE) {
    if ((pc & 2u) != 0u) { inst = inst >> 16u; }
    if ((inst & 3u) != 3u) {
      size = 2u;
      let h = inst & 0xffffu;
      inst = expand(h);
      if (inst == 0u) { raise(2u, h); }
    } else if ((pc & 2u) != 0u) {   // the other half: maybe on the next page
      let ipa = translate(pc + 2u, ACC_FETCH);
      if (exc == NONE) {
        let off = ipa - MAP_RAM;
        if (off < s_RAM_SIZE) { inst |= ram[ram_index(off & ~3u)] << 16u; } else { raise(1u, pc + 2u); }
      }
    }
  }
  if (exc != NONE) { trap(exc, tval); tick(); return true; }

  let op = inst & 0x7fu;
  let rd = (inst >> 7u) & 31u;
  let f3 = (inst >> 12u) & 7u;
  let rs1 = (inst >> 15u) & 31u;
  let rs2 = (inst >> 20u) & 31u;
  let a = XW[(rs1) * 64u + LID];
  let b = XW[(rs2) * 64u + LID];
  let immi = u32(sx(inst) >> 20u);
  var npc = pc + size;
  var v = 0u;
  var wr = true;
  var instret_written = false;

  switch (op) {
    case 0x37u: { v = inst & 0xfffff000u; }
    case 0x17u: { v = pc + (inst & 0xfffff000u); }
    case 0x6fu: {
      let imm = (u32(sx(inst) >> 11u) & 0xfff00000u) | (inst & 0xff000u) | ((inst >> 9u) & 0x800u) | ((inst >> 20u) & 0x7feu);
      let t = pc + imm;
      if ((t & unaligned()) != 0u) { raise(0u, t); } else { v = npc; npc = t; }
    }
    case 0x67u: {
      if (f3 != 0u) { raise(2u, inst); }
      else {
        let t = (a + immi) & ~1u;
        if ((t & unaligned()) != 0u) { raise(0u, t); } else { v = npc; npc = t; }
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
        if ((t & unaligned()) != 0u) { raise(0u, t); } else { npc = t; }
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
      let prv = s_PRIV;
      if (f3 == 0u) {
        wr = false;
        if (inst == 0x00000073u) {
          if (prv == 1u && (s_FLAGS & F_SBI) != 0u) { if (!sbi()) { return false; } }
          else { raise(8u + prv, 0u); }
        } else if (inst == 0x00100073u) { raise(3u, pc); }
        else if (inst == 0x30200073u) {
          if (prv < 3u) { raise(2u, inst); }
          else {
            let ms = s_MSTATUS;
            let mpp = (ms >> 11u) & 3u;
            var n = (ms & ~(MS_MIE | MS_MPP)) | ((ms & MS_MPIE) >> 4u) | MS_MPIE;
            if (mpp != 3u) { n = n & ~MS_MPRV; }
            s_MSTATUS = n; s_PRIV = mpp; FC_PAGE = NONE; npc = s_MEPC;
          }
        } else if (inst == 0x10200073u) {
          let ms = s_MSTATUS;
          if (prv < 1u || (prv == 1u && (ms & MS_TSR) != 0u)) { raise(2u, inst); }
          else {
            let spp = (ms >> 8u) & 1u;
            s_MSTATUS = (ms & ~(MS_SIE | MS_SPP | MS_MPRV)) | ((ms & MS_SPIE) >> 4u) | MS_SPIE;
            s_PRIV = spp; FC_PAGE = NONE; npc = s_SEPC;
          }
        } else if (inst == 0x10500073u) {
          if (prv == 0u || (prv == 1u && (s_MSTATUS & MS_TW) != 0u)) { raise(2u, inst); } else { s_WFI = 1u; }
        } else if ((inst >> 25u) == 0x09u && rd == 0u) {
          if (prv == 0u || (prv == 1u && (s_MSTATUS & MS_TVM) != 0u)) { raise(2u, inst); }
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
              // mip.SEIP reads as software | device, but only the software bit is modified
              let base = select(old, (old & ~0x200u) | (s_EXTRA & 0x200u), csr == 0x344u);
              var nv = base & ~src;
              if (kind == 1u) { nv = src; } else if (kind == 2u) { nv = base | src; }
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
            if (off >= s_RAM_SIZE) { raise(5u, a); }
            else { v = ram_rd(off); s_RES_ADDR = pa; s_RES_VALID = 1u; }
          }
        }
      } else if (f5 != 0x03u && f5 != 0x01u && f5 != 0x00u && f5 != 0x04u && f5 != 0x0cu && f5 != 0x08u && f5 != 0x10u && f5 != 0x14u && f5 != 0x18u && f5 != 0x1cu) {
        raise(2u, inst);
      } else if ((a & 3u) != 0u) { raise(6u, a); }
      else {
        let pa = translate(a, ACC_STORE);
        if (exc == NONE) {
          let off = pa - MAP_RAM;
          if (off >= s_RAM_SIZE) { raise(7u, a); }
          else {
            let m = ram_rd(off);
            if (f5 == 0x03u) {
              let ok = s_RES_VALID == 1u && s_RES_ADDR == pa;
              if (ok) { ram_wr(off, b); }
              s_RES_VALID = 0u;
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
              ram_wr(off, n);
              v = m;
            }
          }
        }
      }
    }
    default: { raise(2u, inst); }
  }

  if (exc != NONE) { trap(exc, tval); tick(); return true; }
  if (wr && rd != 0u) { XW[(rd) * 64u + LID] = v; }
  s_PC = npc;
  if (!instret_written) {
    let lo = s_INSTRET_LO + 1u;
    s_INSTRET_LO = lo;
    if (lo == 0u) { s_INSTRET_HI = s_INSTRET_HI + 1u; }
  }
  tick();
  return true;
}

@compute @workgroup_size(64)
fn run(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_index) lidx: u32) {
  LID = lidx;
  let m = gid.x;
  if (m >= P.count) { return; }
  load_state(m * S_WORDS);
  TLB[0].lvl = 2u; TLB[1].lvl = 2u; FC_PAGE = NONE;
  RB = s_RAM_BASE;
  IOB = s_IO_BASE;
  var n = 0u;
  if (s_HALT == 0u) {
    update_irq();
    let tip_bit = select(0x80u, 0x20u, (s_FLAGS & F_SBI) != 0u);
    loop {
      if (n >= P.budget || s_HALT != 0u) { break; }
      let chi = s_CYCLE_HI; let khi = s_MTIMECMP_HI;
      let tip = chi > khi || (chi == khi && s_CYCLE_LO >= s_MTIMECMP_LO);
      s_MIP = select(s_MIP & ~tip_bit, s_MIP | tip_bit, tip);
      let pend = s_MIP & s_MIE;
      if (s_WFI != 0u) {
        if (pend == 0u) {
          if ((s_MIE & tip_bit) != 0u && !(khi == 0xffffffffu && s_MTIMECMP_LO == 0xffffffffu)) {
            s_CYCLE_LO = s_MTIMECMP_LO; s_CYCLE_HI = khi;
            n++;
            continue;
          }
          break;
        }
        s_WFI = 0u;
      }
      if (pend != 0u && interrupt(pend)) { tick(); n++; continue; }
      if (!exec()) { break; }
      n++;
    }
  }
  s_LAST_STEPS = n;
  s_TXH = io[IOB + IO_TX_HEAD];
  s_RXT = io[IOB + IO_RX_TAIL];
  save_state(m * S_WORDS);
}
