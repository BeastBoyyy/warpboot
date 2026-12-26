// Fault-injection campaign passes, run between slices of the core (gpu/campaign.ts). One workgroup per machine.
//   join   starts machines as copies of the golden checkpoint before their fault
//   check  compares every running machine with the golden run at the machine's own step. A private page that equals the
//          golden page again is given back and the machine points at the shared golden page instead, so a machine's
//          memory is what differs from the golden run, not what it wrote. No difference left = converged.
struct C {
  n: u32, slice: u32,          // machines in this pass; steps between checkpoints
  pages: u32, checkpoints: u32,
  pool_base: u32, shared_pages: u32,
  limit: u32,                  // steps after which a machine counts as hung
  early: u32,                  // 0: never compare with the golden run
  capacity: u32,
  idle_cycles: u32,            // guest time per slice above which the machine was asleep nearly all the time
  evict: u32,                  // 1: machines that left the golden control flow are given back
}
@group(0) @binding(0) var<storage, read_write> st: array<u32>;
@group(0) @binding(1) var<storage, read> ram: array<u32>;
@group(0) @binding(2) var<storage, read_write> io: array<u32>;
@group(0) @binding(3) var<uniform> U: C;
@group(0) @binding(4) var<storage, read_write> pmap: array<u32>;
@group(0) @binding(5) var<storage, read_write> alloc: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read> order: array<u32>;   // [0..capacity) machine order, then joins: machine, step, target, mask
@group(0) @binding(7) var<storage, read> gold: array<u32>;    // states[k], page maps[k], final IO
@group(0) @binding(8) var<storage, read_write> res: array<u32>;  // 8 words per machine, in order

const HALT_STRAY: u32 = 0x5354u;  // core-campaign.wgsl

var<workgroup> diff_state: atomic<u32>;
var<workgroup> diff_tx: atomic<u32>;
var<workgroup> diff_pages: atomic<u32>;
var<workgroup> own_pages: atomic<u32>;

fn gold_pmap(k: u32) -> u32 { return U.checkpoints * S_WORDS + k * U.pages; }
fn gold_io() -> u32 { return U.checkpoints * (S_WORDS + U.pages); }
fn page_at(e: u32, p: u32) -> u32 { return select(U.pool_base + ((e - 1u) << 10u), p << 10u, e == 0u); }
fn release(e: u32) {
  if (e <= U.shared_pages) { return; }
  let t = atomicAdd(&alloc[1], 1u);
  atomicStore(&alloc[4u + t % atomicLoad(&alloc[2])], e - 1u);
}

@compute @workgroup_size(64)
fn join(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let j = U.capacity + wid.x * 4u;
  let m = order[j];
  let k = order[j + 1u] / U.slice;
  for (var i = lid; i < S_WORDS; i += 64u) {
    var v = gold[k * S_WORDS + i];
    switch (i) {
      case S_RAM_BASE: { v = 0u; }
      case S_IO_BASE: { v = m * IO_WORDS; }
      case S_PMAP_BASE: { v = m * U.pages; }
      case S_INJ_AT: { v = order[j + 1u]; }
      case S_INJ_REG: { v = order[j + 2u]; }
      case S_INJ_MASK: { v = order[j + 3u]; }
      case S_STEPS: { v = k * U.slice; }
      case S_CK_CYCLE: { v = gold[k * S_WORDS + S_CYCLE_LO]; }
      default: {}
    }
    st[m * S_WORDS + i] = v;
  }
  for (var i = lid; i < IO_WORDS; i += 64u) {
    var v = gold[gold_io() + i];
    if (i == IO_TX_HEAD) { v = gold[k * S_WORDS + S_TXH]; }
    if (i == IO_RX_TAIL) { v = gold[k * S_WORDS + S_RXT]; }
    io[m * IO_WORDS + i] = v;
  }
  for (var p = lid; p < U.pages; p += 64u) { pmap[m * U.pages + p] = gold[gold_pmap(k) + p]; }
}

@compute @workgroup_size(64)
fn check(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let m = order[wid.x];
  let s = m * S_WORDS;
  // Asleep for two whole slices: every process waits, and no more input will come. The run is over.
  var idle = 0u;
  if (st[s + S_CYCLE_LO] - st[s + S_CK_CYCLE] > U.idle_cycles) { idle = st[s + S_IDLE] + 1u; }
  // Fewer steps than a full slice without a halt: asleep or stalled for good.
  let k = st[s + S_STEPS] / U.slice;
  let stray = st[s + S_HALT] == HALT_STRAY;
  let finished = !stray && (idle >= 2u || st[s + S_HALT] != 0u || st[s + S_LAST_STEPS] != U.slice || st[s + S_STEPS] >= U.limit);
  var gone = false;   // left the golden control flow, and the CPU is to redo it
  if (U.evict != 0u && !finished) { gone = stray || k >= U.checkpoints || st[s + S_PC] != gold[k * S_WORDS + S_PC]; }
  let ended = finished || gone;
  let past = U.early == 0u || k >= U.checkpoints;   // nothing to compare with
  if (ended || past) {
    if (lid == 0u) { atomicStore(&diff_state, 1u); }
  } else {
    for (var i = lid; i < S_WORDS; i += 64u) {
      let host = i == S_RAM_BASE || i == S_IO_BASE || i == S_PMAP_BASE || i == S_LAST_STEPS || (i >= S_INJ_AT && i <= S_IDLE);
      if (!host && st[s + i] != gold[k * S_WORDS + i]) { atomicStore(&diff_state, 1u); }
    }
  }
  // Console output so far against the golden output.
  let txh = st[s + S_TXH];
  if (txh > TX_BYTES || (ended && txh != gold[(U.checkpoints - 1u) * S_WORDS + S_TXH])) { atomicStore(&diff_tx, 1u); }
  else {
    for (var i = lid; i * 4u < txh; i += 64u) {
      var d = io[m * IO_WORDS + IO_DATA + i] ^ gold[gold_io() + IO_DATA + i];
      if (txh - i * 4u < 4u) { d &= (1u << ((txh & 3u) * 8u)) - 1u; }
      if (d != 0u) { atomicStore(&diff_tx, 1u); }
    }
  }
  for (var p = lid; p < U.pages; p += 64u) {
    let at = m * U.pages + p;
    let e = pmap[at];
    if (ended) { release(e); pmap[at] = 0u; continue; }
    if (past) { continue; }
    let g = gold[gold_pmap(k) + p];
    if (e == g) { continue; }
    let a = page_at(e, p);
    let b = page_at(g, p);
    var same = true;
    for (var i = 0u; i < 1024u; i++) { if (ram[a + i] != ram[b + i]) { same = false; break; } }
    if (same) { release(e); pmap[at] = g; }
    else { atomicAdd(&diff_pages, 1u); if (e > U.shared_pages) { atomicAdd(&own_pages, 1u); } }
  }
  workgroupBarrier();
  storageBarrier();
  if (lid != 0u) { return; }
  st[s + S_IDLE] = idle;
  st[s + S_CK_CYCLE] = st[s + S_CYCLE_LO];
  var h = 0u;
  if (ended) { h = 0x811c9dc5u; for (var i = 0u; i < S_RAM_BASE; i++) { h = (h ^ st[s + i]) * 0x01000193u; } }
  let r = wid.x * 8u;
  res[r] = atomicLoad(&diff_state) | (atomicLoad(&diff_tx) << 1u) | (select(0u, 1u, ended) << 2u) | (select(0u, 1u, idle >= 2u) << 3u) | (select(0u, 1u, gone) << 4u);
  res[r + 1u] = atomicLoad(&diff_pages);
  res[r + 2u] = st[s + S_HALT];
  res[r + 3u] = st[s + S_STEPS];
  res[r + 4u] = st[s + S_PC];
  res[r + 5u] = h;
  res[r + 6u] = txh;
  res[r + 7u] = atomicLoad(&own_pages);
}
