// The campaign core: the same machine as core.wgsl, laid out for machines at different points of one program (one straight
// path for all common instructions, a TLB of 16 entries per lane), plus what gpu/campaign.ts needs. Slower than core.wgsl
// for machines in step. One invocation = one hart = one machine. Mirrors ref/machine.ts function by
// function (differential testing compares the two bit for bit). Layout constants (S_*, IO_*, MAP_*) are
// prepended by the host from ref/layout.ts, together with one private variable per state word (s_*), the
// register file X and load_state/save_state: a dispatch works on private copies, not on the storage buffer.

struct Params { budget: u32, count: u32, pool_base: u32, pool_pages: u32, cow_end: u32 }  // RAM below cow_end is shared: copied on write
override CAMPAIGN: bool = false;  // fault-injection campaign (gpu/campaign.ts): recycled pages, machine order, one bit flip

@group(0) @binding(0) var<storage, read_write> st: array<u32>;
@group(0) @binding(1) var<storage, read_write> ram: array<u32>;
@group(0) @binding(2) var<storage, read_write> io: array<u32>;
@group(0) @binding(3) var<uniform> P: Params;
@group(0) @binding(4) var<storage, read_write> pmap: array<u32>;          // per machine: page -> pool page + 1, 0 = base page
@group(0) @binding(5) var<storage, read_write> alloc: array<atomic<u32>>; // [0] = pool pages handed out; CAMPAIGN: a ring of free pages, [0] taken, [1] added, [2] size, [4..] pages
@group(0) @binding(6) var<storage, read> order: array<u32>;               // CAMPAIGN: invocation -> machine

const MS_SIE: u32 = 2u; const MS_MIE: u32 = 8u; const MS_SPIE: u32 = 32u; const MS_MPIE: u32 = 128u; const MS_SPP: u32 = 256u;
const MS_MPP: u32 = 6144u; const MS_MPRV: u32 = 131072u; const MS_SUM: u32 = 262144u; const MS_MXR: u32 = 524288u;
const MS_TVM: u32 = 1048576u; const MS_TW: u32 = 2097152u; const MS_TSR: u32 = 4194304u;
const MSTATUS_W: u32 = 0x7e19aau;
const SSTATUS_W: u32 = 0xc0122u;
const ACC_FETCH: u32 = 0u; const ACC_LOAD: u32 = 1u; const ACC_STORE: u32 = 2u;
const NONE: u32 = 0xffffffffu;
const HALT_SHUTDOWN: u32 = 0x5555u;
const HALT_OOM: u32 = 0x4f4f4du;
const HALT_STRAY: u32 = 0x5354u;     // translated code: left the golden control flow (only if the CPU is to redo such machines)
const HALT_LOOP: u32 = 0x4c4f4f50u;  // CAMPAIGN: proven to repeat forever, see nested_trap

var<private> RB: u32;     // RAM base (words)
var<private> IOB: u32;    // IO base (words)
var<private> exc: u32;    // pending exception cause, NONE if none
var<private> tval: u32;
var<private> stall: bool;
var<private> no_dev: bool;  // set by mmio_read when no device answers (any u32 is a valid register value)

// Translation cache, invisible to the guest: 16 entries per lane in workgroup memory (4 fetch, 8 load, 4 store,
// direct-mapped by page). A tag is page number + privilege context, so a hit needs no permission check; the value
// is the index in `ram` of the page's first word, copy-on-write resolved. A store entry exists only for a page the
// machine owns and that holds no page table, so a store hit is a plain write. The pages PTEs were read from are
// remembered in a 512-bit filter; a store to one of them (or a false match), or a satp write, drops everything, so
// every access sees what a fresh walk would (the reference has no cache; the differential harness compares).
const TLB_FETCH: u32 = 0u; const TLB_LOAD: u32 = 4u; const TLB_STORE: u32 = 12u; const TLB_N: u32 = 16u;
const TLB_LM: u32 = 7u; const TLB_SM: u32 = 3u;
var<workgroup> TT: array<u32, 1024>;  // tags [entry * 64 + LID], 0 = empty
var<workgroup> TB: array<u32, 1024>;
var<private> PTF: array<u32, 16>;
var<private> CTXF: u32;               // tag bits of the current context for fetches and for data
var<private> CTXD: u32;

var<private> F_TAG: u32;              // copy of the fetch entry used last: most fetches stay in its page
var<private> F_BASE: u32;
var<private> F_HOT: u32;              // where the page's traces are listed, 0 = nowhere

// Translated code (gpu/translate.ts; HOT is false and hot() empty without it). A trace runs only if nothing can happen
// before its last step: `fuel` is the number of steps for which that is sure. Steps done by traces are counted by it going
// down and added to the clocks by settle(), before the interpreter's next step.
var<private> fuel: u32;
var<private> fuel0: u32;
var<private> gave_up: bool;           // a trace stopped before an instruction it cannot do
var<private> unusual: bool;           // the last step may have changed what `fuel` depends on
var<private> N: u32;                  // steps done in this dispatch

fn settle() {
  let d = fuel0 - fuel;
  fuel0 = fuel;
  N += d;
  let c = s_CYCLE_LO + d; if (c < d) { s_CYCLE_HI += 1u; } s_CYCLE_LO = c;
  let i = s_INSTRET_LO + d; if (i < d) { s_INSTRET_HI += 1u; } s_INSTRET_LO = i;
}
fn refuel() {
  fuel = 0u;
  if (s_WFI == 0u && (s_MIP & s_MIE) == 0u) {
    fuel = P.budget - N;
    let at = s_STEPS + N;
    if (s_INJ_AT >= at) { fuel = min(fuel, s_INJ_AT - at); }
    fuel = min(fuel, PATH - at % PATH);
    let hi = s_MTIMECMP_HI - s_CYCLE_HI - select(0u, 1u, s_MTIMECMP_LO < s_CYCLE_LO);
    if (s_MTIMECMP_HI < s_CYCLE_HI || (s_MTIMECMP_HI == s_CYCLE_HI && s_MTIMECMP_LO <= s_CYCLE_LO)) { fuel = 0u; }
    else if (hi == 0u) { fuel = min(fuel, s_MTIMECMP_LO - s_CYCLE_LO); }
  }
  fuel0 = fuel;
}
/** The trace that starts at the pc: number | steps << 16; 0 = none, or the page must be looked up first. */
fn trace() -> u32 {
  let ft = (s_PC >> 12u) | CTXF;
  if (F_TAG != ft) {
    let fe = (TLB_FETCH + ((s_PC >> 12u) & 3u)) * 64u + LID;
    if (TT[fe] != ft) { return 0u; }
    set_page(ft, TB[fe]);
  }
  if (F_HOT == 0u) { return 0u; }
  return TBL[F_HOT + ((s_PC & 0xfffu) >> 2u)];
}
fn set_page(ft: u32, base: u32) {
  F_TAG = ft;
  F_BASE = base;
  if (HOT) {
    let pg = base >> 10u;
    F_HOT = 0u;
    if (pg < HOT_PAGES) { if (TBL[HOT_PAGES + pg] == (s_PC >> 12u)) { F_HOT = TBL[pg]; } }
  }
}

fn tlb_drop(first: u32, end: u32) { F_TAG = 0u; for (var i = first; i < end; i++) { TT[i * 64u + LID] = 0u; } }
fn tlb_flush() {
  tlb_drop(0u, TLB_N);
  for (var i = 0u; i < 16u; i++) { PTF[i] = 0u; }
}
fn ctx_of(prv: u32) -> u32 {
  if (prv == 3u || (s_SATP >> 31u) == 0u) { return 0x88000000u; }
  return 0x80000000u | (prv << 20u) | ((s_MSTATUS & (MS_SUM | MS_MXR)) << 4u);
}
fn set_ctx() {
  CTXF = ctx_of(s_PRIV);
  CTXD = ctx_of(select(s_PRIV, (s_MSTATUS >> 11u) & 3u, s_PRIV == 3u && (s_MSTATUS & MS_MPRV) != 0u));
}

fn sx(v: u32) -> i32 { return bitcast<i32>(v); }

fn raise(cause: u32, tv: u32) { if (exc == NONE) { exc = cause; tval = tv; } }

fn tick() {
  let lo = s_CYCLE_LO + 1u;
  s_CYCLE_LO = lo;
  if (lo == 0u) { s_CYCLE_HI = s_CYCLE_HI + 1u; }
}

// CAMPAIGN: a kernel whose trap handler itself faults, with interrupts off, usually does so forever. If the registers
// and CSRs are the same as at an earlier such trap and nothing in between changed memory, read a device or clock, or
// touched a CSR that matters (LL_DIRTY), every later step repeats: the machine is halted instead of simulated.
// The earlier trap is re-chosen at the 1st, 2nd, 4th, 8th ... one, so loops of any length are found.
var<private> LL_N: u32;
var<private> LL_A: u32;
var<private> LL_B: u32;
var<private> LL_DIRTY: bool;
fn ll_reset() { LL_N = 0u; LL_DIRTY = true; }
fn nested_trap() {
  var a = 0x811c9dc5u;
  var b = 0x9e3779b9u;
  for (var i = 1u; i < 32u; i++) { let x = XW[i * 64u + LID]; a = (a ^ x) * 0x01000193u; b = (b ^ x) * 0x5bd1e995u; b ^= b >> 15u; }
  let c = array<u32, 6>(s_PC, s_SEPC, s_SCAUSE, s_STVAL, s_SSCRATCH, s_MSTATUS);
  for (var i = 0u; i < 6u; i++) { let x = c[i]; a = (a ^ x) * 0x01000193u; b = (b ^ x) * 0x5bd1e995u; b ^= b >> 15u; }
  if (!LL_DIRTY && a == LL_A && b == LL_B) { s_HALT = HALT_LOOP; return; }
  LL_N++;
  if ((LL_N & (LL_N - 1u)) == 0u) { LL_A = a; LL_B = b; LL_DIRTY = false; }
}

fn trap(cause: u32, tv: u32) {
  unusual = true;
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
    s_PRIV = 1u;
    let tv2 = s_STVEC;
    var off = 0u;
    if ((tv2 & 1u) != 0u && is_int != 0u) { off = 4u * code; }
    s_PC = (tv2 & ~3u) + off;
  } else {
    s_MEPC = s_PC; s_MCAUSE = cause; s_MTVAL = tv;
    ms = (ms & ~(MS_MPIE | MS_MIE | MS_MPP)) | ((ms & MS_MIE) << 4u) | (prv << 11u);
    s_PRIV = 3u;
    let tv2 = s_MTVEC;
    var off = 0u;
    if ((tv2 & 1u) != 0u && is_int != 0u) { off = 4u * code; }
    s_PC = (tv2 & ~3u) + off;
  }
  if (CAMPAIGN) { if (is_int != 0u || !deleg) { LL_DIRTY = true; } }
  let nested = deleg && is_int == 0u && prv == 1u && (s_MSTATUS & MS_SIE) == 0u;
  s_MSTATUS = ms;
  s_WFI = 0u;
  set_ctx();
  if (CAMPAIGN) { if (nested) { nested_trap(); } }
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
  if ((PTF[(pg >> 5u) & 15u] & (1u << (pg & 31u))) != 0u) { tlb_flush(); }
  var i = ram_index(off);
  if (s_PMAP_BASE != NONE && i < P.cow_end) {
    if (ram[i] == w) { return; }  // silent store: nothing to copy
    tlb_drop(TLB_FETCH, TLB_STORE);  // the page moves
    var k = atomicAdd(&alloc[0], 1u);
    if (CAMPAIGN) {
      if (k >= atomicLoad(&alloc[1])) { atomicSub(&alloc[0], 1u); s_HALT = HALT_OOM; return; }
      k = atomicLoad(&alloc[4u + k % atomicLoad(&alloc[2])]);
    } else if (k >= P.pool_pages) { s_HALT = HALT_OOM; return; }
    let src = i & ~1023u;
    let dst = P.pool_base + (k << 10u);
    // 16 loads in flight at a time: one by one, each would wait for the last
    for (var j = 0u; j < 1024u; j += 16u) {
      let s = src + j;
      let d = dst + j;
      let w0 = ram[s + 0u]; let w1 = ram[s + 1u]; let w2 = ram[s + 2u]; let w3 = ram[s + 3u];
      let w4 = ram[s + 4u]; let w5 = ram[s + 5u]; let w6 = ram[s + 6u]; let w7 = ram[s + 7u];
      let w8 = ram[s + 8u]; let w9 = ram[s + 9u]; let w10 = ram[s + 10u]; let w11 = ram[s + 11u];
      let w12 = ram[s + 12u]; let w13 = ram[s + 13u]; let w14 = ram[s + 14u]; let w15 = ram[s + 15u];
      ram[d + 0u] = w0; ram[d + 1u] = w1; ram[d + 2u] = w2; ram[d + 3u] = w3;
      ram[d + 4u] = w4; ram[d + 5u] = w5; ram[d + 6u] = w6; ram[d + 7u] = w7;
      ram[d + 8u] = w8; ram[d + 9u] = w9; ram[d + 10u] = w10; ram[d + 11u] = w11;
      ram[d + 12u] = w12; ram[d + 13u] = w13; ram[d + 14u] = w14; ram[d + 15u] = w15;
    }
    pmap[s_PMAP_BASE + (off >> 12u)] = k + 1u;
    i = dst + ((off >> 2u) & 1023u);
  }
  if (ram[i] != w) { LL_DIRTY = true; }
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
  var pte = 0u;
  var level = 1u;
  var ppn = satp & 0x3fffffu;
  loop {
    if (ppn >= 0x100000u) { raise(af_cause(acc), va); return 0u; }
    let off = ((ppn << 12u) + (((va >> select(12u, 22u, level == 1u)) & 0x3ffu) << 2u)) - MAP_RAM;
    if (off >= s_RAM_SIZE) { raise(af_cause(acc), va); return 0u; }
    let pg = off >> 12u;
    let f = PTF[(pg >> 5u) & 15u] | (1u << (pg & 31u));
    if (f != PTF[(pg >> 5u) & 15u]) { PTF[(pg >> 5u) & 15u] = f; tlb_drop(TLB_STORE, TLB_N); }
    pte = ram_rd(off);
    if ((pte & 1u) == 0u || (pte & 6u) == 4u) { raise(pf_cause(acc), va); return 0u; }
    if ((pte & 0xau) != 0u) { break; }
    if (level == 0u) { raise(pf_cause(acc), va); return 0u; }
    if ((pte & 0xd0u) != 0u) { raise(pf_cause(acc), va); return 0u; }  // D, A, U are reserved in a pointer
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

// Try to cache the page of `va` in TLB entry `at`. No guest-visible effect: when the page cannot be cached (fault,
// device, shared page to be copied, page table, tohost) the entry stays as it is and the slow path does the access.
fn tlb_fill(va: u32, acc: u32, at: u32, tag: u32) {
  let pa = translate(va, acc);
  if (exc != NONE) { exc = NONE; return; }
  let off = pa - MAP_RAM;
  if (off >= s_RAM_SIZE) { return; }
  let base = ram_index(off & 0xfffff000u);
  let pg = off >> 12u;
  if (acc == ACC_STORE && ((s_PMAP_BASE != NONE && base < P.cow_end) || (PTF[(pg >> 5u) & 15u] & (1u << (pg & 31u))) != 0u
    || (s_TOHOST != 0u && (s_TOHOST >> 12u) == (pa >> 12u)))) { return; }
  TB[at] = base;
  TT[at] = tag;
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
  LL_DIRTY = true;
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
  LL_DIRTY = true;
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
  LL_DIRTY = true;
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
  LL_DIRTY = true;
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
  if (csr < 0x140u || csr > 0x143u) { LL_DIRTY = true; }
  switch (csr) {
    case 0x100u: { s_MSTATUS = (s_MSTATUS & ~SSTATUS_W) | (v & SSTATUS_W); set_ctx(); }
    case 0x104u: { let d = s_MIDELEG; s_MIE = (s_MIE & ~d) | (v & d); }
    case 0x105u: { s_STVEC = v & ~2u; }
    case 0x106u: { s_SCOUNTEREN = v; }
    case 0x10au: { s_EXTRA = (s_EXTRA & ~2u) | ((v & 1u) << 1u); }
    case 0x140u: { s_SSCRATCH = v; }
    case 0x141u: { s_SEPC = v & ~unaligned(); }
    case 0x142u: { s_SCAUSE = v; }
    case 0x143u: { s_STVAL = v; }
    case 0x144u: { let m = s_MIDELEG & 2u; s_MIP = (s_MIP & ~m) | (v & m); }
    case 0x180u: { s_SATP = v & 0x803fffffu; tlb_flush(); set_ctx(); }
    case 0x300u: {
      var w = MSTATUS_W;
      if (((v >> 11u) & 3u) == 2u) { w = w & ~MS_MPP; }
      s_MSTATUS = (s_MSTATUS & ~w) | (v & w);
      set_ctx();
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
fn unaligned() -> u32 { return select(3u, 1u, (s_FLAGS & F_RVC) != 0u); }

// Returns false if the instruction stalled (no effect, retry later).
// One step. Lanes of a warp usually sit at different instructions, and the GPU runs every branch any lane takes,
// one after the other. So the common instructions share one straight path: all results are computed and selected
// from, and loads and stores do their one memory access at the same place. The rest goes to exec_slow.
/** The first word of the page at `va`, where the second half of an instruction is. */
fn next_page(va: u32) -> u32 {
  let ft = (va >> 12u) | CTXF;
  let fe = (TLB_FETCH + ((va >> 12u) & 3u)) * 64u + LID;
  if (TT[fe] != ft) {
    tlb_fill(va, ACC_FETCH, fe, ft);
    if (TT[fe] != ft) { _ = translate(va, ACC_FETCH); raise(1u, va); return 0u; }
  }
  return ram[TB[fe]];
}
fn exec() -> bool {
  let pc = s_PC;
  exc = NONE;
  stall = false;
  let ft = (pc >> 12u) | CTXF;
  if (F_TAG != ft) {
    let fe = (TLB_FETCH + ((pc >> 12u) & 3u)) * 64u + LID;
    if (TT[fe] != ft) {
      tlb_fill(pc, ACC_FETCH, fe, ft);
      if (TT[fe] != ft) {
        _ = translate(pc, ACC_FETCH);
        raise(1u, pc);  // no fault: not RAM
        trap(exc, tval); tick();
        return true;
      }
    }
    set_page(ft, TB[fe]);
  }
  var inst = ram[F_BASE + ((pc & 0xfffu) >> 2u)];
  var size = 4u;
  if ((s_FLAGS & F_RVC) != 0u) {
    if ((pc & 2u) != 0u) { inst = inst >> 16u; }
    if ((inst & 3u) != 3u) {
      size = 2u;
      let h = inst & 0xffffu;
      inst = expand(h);
      if (inst == 0u) { raise(2u, h); }
    } else if ((pc & 2u) != 0u) {
      if ((pc & 0xfffu) != 0xffeu) { inst |= ram[F_BASE + ((pc & 0xfffu) >> 2u) + 1u] << 16u; }
      else { inst |= next_page(pc + 2u) << 16u; }
    }
    if (exc != NONE) { trap(exc, tval); tick(); return true; }
  }

  let op = inst & 0x7fu;
  let f3 = (inst >> 12u) & 7u;
  let f7 = inst >> 25u;
  let rd = (inst >> 7u) & 31u;
  let a = XW[((inst >> 15u) & 31u) * 64u + LID];
  let b = XW[((inst >> 20u) & 31u) * 64u + LID];
  let immi = u32(sx(inst) >> 20u);
  let immu = inst & 0xfffff000u;

  // register and immediate arithmetic
  let is_i = op == 0x13u;
  let is_r = op == 0x33u;
  let alt = f7 == 0x20u;
  let y = select(b, immi, is_i);
  let lt = sx(a) < sx(y);
  let ltu = a < y;
  let r01 = select(select(a + y, a - y, is_r && alt), a << (y & 31u), (f3 & 1u) != 0u);
  let r23 = select(0u, 1u, select(lt, ltu, (f3 & 1u) != 0u));
  let r45 = select(a ^ y, select(a >> (y & 31u), u32(sx(a) >> (y & 31u)), alt), (f3 & 1u) != 0u);
  let r67 = select(a | y, a & y, (f3 & 1u) != 0u);
  var v = select(select(r01, r23, (f3 & 2u) != 0u), select(r45, r67, (f3 & 2u) != 0u), (f3 & 4u) != 0u);
  var hot = (is_i && (f3 != 1u || f7 == 0u) && (f3 != 5u || f7 == 0u || alt)) || (is_r && (f7 == 0u || (alt && (f3 == 0u || f3 == 5u))));

  // upper immediates, jumps, branches
  let is_lui = op == 0x37u;
  let is_auipc = op == 0x17u;
  let is_jal = op == 0x6fu;
  let is_jalr = op == 0x67u && f3 == 0u;
  let is_br = op == 0x63u && (f3 & 6u) != 2u;
  let immj = (u32(sx(inst) >> 11u) & 0xfff00000u) | (inst & 0xff000u) | ((inst >> 9u) & 0x800u) | ((inst >> 20u) & 0x7feu);
  let immb = (u32(sx(inst) >> 19u) & 0xfffff000u) | ((inst << 4u) & 0x800u) | ((inst >> 20u) & 0x7e0u) | ((inst >> 7u) & 0x1eu);
  let cond = select(a == b, select(lt, ltu, (f3 & 2u) != 0u), (f3 & 4u) != 0u) != ((f3 & 1u) != 0u);
  let jump = is_jal || is_jalr || (is_br && cond);
  let t = select(pc + select(immb, immj, is_jal), (a + immi) & ~1u, is_jalr);
  let npc = select(pc + size, t, jump);
  v = select(v, select(pc, 0u, is_lui) + immu, is_lui || is_auipc);
  v = select(v, pc + size, is_jal || is_jalr);
  hot = hot || is_lui || is_auipc || ((is_jal || is_jalr || is_br) && (!jump || (t & unaligned()) == 0u)) || (op == 0x0fu && f3 <= 1u);

  // aligned loads and stores that hit the TLB
  let is_st = op == 0x23u && f3 <= 2u;
  let is_ld = op == 0x03u && f3 != 3u && f3 <= 5u;
  if (is_st || is_ld) {
    let va = a + select(immi, (immi & ~31u) | rd, is_st);
    let size = 1u << (f3 & 3u);
    if ((va & (size - 1u)) == 0u) {
      let vpn = va >> 12u;
      let tag = vpn | CTXD;
      let at = select(TLB_LOAD + (vpn & TLB_LM), TLB_STORE + (vpn & TLB_SM), is_st) * 64u + LID;
      if (TT[at] != tag) { tlb_fill(va, select(ACC_LOAD, ACC_STORE, is_st), at, tag); }
      if (TT[at] == tag) {
        let i = TB[at] + ((va & 0xfffu) >> 2u);
        let sh = (va & 3u) << 3u;
        let mask = 0xffffffffu >> (32u - 8u * size);
        let w = ram[i];
        if (is_st) { let to = (w & ~(mask << sh)) | ((b & mask) << sh); if (to != w) { LL_DIRTY = true; ram[i] = to; } }
        else {
          v = (w >> sh) & mask;
          if (f3 < 2u && ((v >> (8u * size - 1u)) & 1u) != 0u) { v |= ~mask; }
        }
        hot = true;
      }
    }
  }
  if (is_r && f7 == 1u) {
    hot = true;
    if (f3 == 0u) { v = a * b; }
    else if (f3 < 4u) {
      v = mulhu(a, b) - select(0u, u32(sx(a) >> 31u) & b, f3 < 3u) - select(0u, u32(sx(b) >> 31u) & a, f3 == 1u);
    } else {
      // Signed division through magnitudes; division by zero gives all ones / the dividend.
      let sg = (f3 & 1u) == 0u;
      let na = sg && sx(a) < 0;
      let nb = sg && sx(b) < 0;
      let ua = select(a, 0u - a, na);
      let ub = select(b, 0u - b, nb);
      let q = ua / max(ub, 1u);
      if (f3 < 6u) { v = select(select(q, 0u - q, na != nb), 0xffffffffu, b == 0u); }
      else { let m = ua - q * ub; v = select(select(m, 0u - m, na), a, b == 0u); }
    }
  }
  if (!hot) { return exec_slow(pc, inst, size); }
  if (rd != 0u && !is_st && !is_br && op != 0x0fu) { XW[rd * 64u + LID] = v; }
  s_PC = npc;
  let lo = s_INSTRET_LO + 1u;
  s_INSTRET_LO = lo;
  if (lo == 0u) { s_INSTRET_HI = s_INSTRET_HI + 1u; }
  tick();
  return true;
}

// Everything exec leaves over: memory accesses that are misaligned, missed the TLB, fault or touch a device; SYSTEM;
// atomics; misaligned jump targets; illegal instructions.
fn exec_slow(pc: u32, inst: u32, size: u32) -> bool {
  unusual = true;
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
    case 0x6fu: {
      raise(0u, pc + ((u32(sx(inst) >> 11u) & 0xfff00000u) | (inst & 0xff000u) | ((inst >> 9u) & 0x800u) | ((inst >> 20u) & 0x7feu)));
    }
    case 0x67u: { if (f3 != 0u) { raise(2u, inst); } else { raise(0u, (a + immi) & ~1u); } }
    case 0x63u: {
      if ((f3 & 6u) == 2u) { raise(2u, inst); }
      else { raise(0u, pc + ((u32(sx(inst) >> 19u) & 0xfffff000u) | ((inst << 4u) & 0x800u) | ((inst >> 20u) & 0x7e0u) | ((inst >> 7u) & 0x1eu))); }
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
            s_MSTATUS = n; s_PRIV = mpp; LL_DIRTY = true; set_ctx(); npc = s_MEPC;
          }
        } else if (inst == 0x10200073u) {
          let ms = s_MSTATUS;
          if (prv < 1u || (prv == 1u && (ms & MS_TSR) != 0u)) { raise(2u, inst); }
          else {
            let spp = (ms >> 8u) & 1u;
            s_MSTATUS = (ms & ~(MS_SIE | MS_SPP | MS_MPRV)) | ((ms & MS_SPIE) >> 4u) | MS_SPIE;
            s_PRIV = spp; LL_DIRTY = true; set_ctx(); npc = s_SEPC;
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
              if (ok) { LL_DIRTY = true; ram_wr(off, b); }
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

fn inject() {
  ll_reset();
  if (s_INJ_REG < 32u) { let r = s_INJ_REG * 64u + LID; XW[r] = XW[r] ^ s_INJ_MASK; }
  else if (s_INJ_REG == 32u) { s_PC = s_PC ^ s_INJ_MASK; }
  else { let off = (s_INJ_REG - 64u) << 2u; ram_wr(off, ram_rd(off) ^ s_INJ_MASK); }
}

@compute @workgroup_size(64)
fn run(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_index) lidx: u32) {
  LID = lidx;
  if (gid.x >= P.count) { return; }
  var m = gid.x;
  if (CAMPAIGN) { m = order[m]; }
  load_state(m * S_WORDS);
  tlb_flush();
  set_ctx();
  if (CAMPAIGN) { ll_reset(); }
  RB = s_RAM_BASE;
  IOB = s_IO_BASE;
  N = 0u;
  fuel = 0u; fuel0 = 0u;
  if (s_HALT == 0u) {
    update_irq();
    let tip_bit = select(0x80u, 0x20u, (s_FLAGS & F_SBI) != 0u);
    loop {
      if (HOT) {
        if (fuel == 0u) {
          settle();
          let at = s_STEPS + N;
          if (at % PATH == 0u && s_HALT == 0u && N != 0u && at / PATH < HOT_PATHS) { if (TBL[HOT_PAGES * 2u + at / PATH] != s_PC) { s_HALT = HALT_STRAY; } }
          refuel();
        }
        if (fuel != 0u && !gave_up) {
          let t = trace();
          if (t != 0u && (t >> 16u) <= fuel) { hot(t & 0xffffu); continue; }
        }
        settle();
        unusual = false;
        gave_up = false;
      }
      if (N >= P.budget || s_HALT != 0u) { break; }
      if (CAMPAIGN) { if (N + s_STEPS == s_INJ_AT) { inject(); if (s_HALT != 0u) { break; } unusual = true; } }
      let chi = s_CYCLE_HI; let khi = s_MTIMECMP_HI;
      let tip = chi > khi || (chi == khi && s_CYCLE_LO >= s_MTIMECMP_LO);
      s_MIP = select(s_MIP & ~tip_bit, s_MIP | tip_bit, tip);
      let pend = s_MIP & s_MIE;
      if (s_WFI != 0u) {
        if (pend == 0u) {
          if ((s_MIE & tip_bit) != 0u && !(khi == 0xffffffffu && s_MTIMECMP_LO == 0xffffffffu)) {
            s_CYCLE_LO = s_MTIMECMP_LO; s_CYCLE_HI = khi;
            N++;
            fuel = 0u; fuel0 = 0u;
            continue;
          }
          break;
        }
        s_WFI = 0u;
      }
      if (pend != 0u && interrupt(pend)) { tick(); N++; fuel = 0u; fuel0 = 0u; continue; }
      if (!exec()) { break; }
      N++;
      if (HOT) { if (unusual || fuel == 0u) { fuel = 0u; } else { fuel -= 1u; } fuel0 = fuel; }
    }
  }
  s_LAST_STEPS = N;
  if (CAMPAIGN) { s_STEPS = s_STEPS + N; }
  s_TXH = io[IOB + IO_TX_HEAD];
  s_RXT = io[IOB + IO_RX_TAIL];
  save_state(m * S_WORDS);
}
