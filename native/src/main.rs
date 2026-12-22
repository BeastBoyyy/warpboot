// warpboot-native: fast CPU side of WarpBoot.
//   hash   <machines.bin> <chunk> <chunks>            state/RAM hash per machine and chunk (checked against ref/)
//   mips   <machines.bin> <steps> <threads>           interpreter speed, one copy of machine 0 per thread
//   prep   <machine.bin> <out.bin> <command line>     boot to the shell prompt and type the line
//   record <machine.bin> <golden.bin> <C> <maxsteps>  golden run with a checkpoint every C steps (also read by the GPU)
//   campaign <golden.bin> <faults.bin> <out.bin> <limit> <threads> [noearly]   fault-injection campaign
// Files are little-endian u32 words. machines.bin: "WBM1", count, ramWords, then per machine: state, IO, RAM.
mod machine;
use machine::*;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed};
use std::time::Instant;

fn rd(p: &str) -> Vec<u32> { std::fs::read(p).unwrap_or_else(|e| panic!("{p}: {e}")).chunks_exact(4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect() }
fn wr(p: &str, w: &[u32]) { std::fs::write(p, w.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>()).unwrap() }
fn fnv(w: &[u32]) -> u32 { w.iter().fold(0x811c_9dc5u32, |h, x| (h ^ x).wrapping_mul(0x0100_0193)) }
fn ram_hash(r: &[u32]) -> u32 { fnv(&r.chunks(4096).map(fnv).collect::<Vec<_>>()) }

fn machines(p: &str) -> Vec<Machine> {
    let w = rd(p);
    assert_eq!(w[0], 0x314d_4257, "not a machines file");
    let (n, words) = (w[1] as usize, w[2] as usize);
    let sz = WORDS + IO_WORDS + words;
    (0..n).map(|i| { let b = &w[3 + i * sz..]; Machine::new(b[..WORDS].try_into().unwrap(), b[WORDS..WORDS + IO_WORDS].to_vec(), b[WORDS + IO_WORDS..sz].to_vec()) }).collect()
}

const PW: usize = 1024;
/// Golden run: checkpoint k is the machine after k*C steps. Pages are deduplicated: pmap entry 0 = base page, e = pool page e-1.
struct Golden { c: u32, total: u32, pages: usize, states: Vec<[u32; WORDS]>, pmaps: Vec<u32>, pool: Vec<u32>, base: Vec<u32>, io: Vec<u32> }
impl Golden {
    fn load(p: &str) -> Self {
        let w = rd(p);
        assert_eq!(w[0], 0x3147_4257, "not a golden file");
        let (pages, k, np) = (w[1] as usize, w[3] as usize, w[5] as usize);
        let mut o = 6;
        let mut take = |n: usize| { let r = w[o..o + n].to_vec(); o += n; r };
        let states = take(k * WORDS).chunks(WORDS).map(|c| c.try_into().unwrap()).collect();
        Golden { c: w[2], total: w[4], pages, states, pmaps: take(k * pages), io: take(IO_WORDS), pool: take(np * PW), base: take(pages * PW) }
    }
    fn page(&self, k: usize, p: usize) -> &[u32] {
        match self.pmaps[k * self.pages + p] { 0 => &self.base[p * PW..(p + 1) * PW], e => &self.pool[(e as usize - 1) * PW..e as usize * PW] }
    }
}

fn record(a: &[String]) {
    let mut m = machines(&a[0]).remove(0);
    let (c, max): (u32, u32) = (a[2].parse().unwrap(), a[3].parse().unwrap());
    let pages = m.ram.len() / PW;
    let base = m.ram.clone();
    let mut cur = vec![0u32; pages];
    let (mut states, mut pmaps, mut pool, mut total) = (vec![], vec![], Vec::<u32>::new(), 0u32);
    loop {
        states.extend_from_slice(&m.s); pmaps.extend_from_slice(&cur);
        if m.s[HALT] != 0 || total >= max { break; }
        m.dirty.fill(false); m.flush();
        let n = m.run(c);
        total += n;
        if m.s[CYCLE].wrapping_sub(states[states.len() - WORDS + CYCLE]) > 25 * c { println!("note: golden run asleep before step {total}"); }
        for p in 0..pages { if m.dirty[p] {
            let now = &m.ram[p * PW..(p + 1) * PW];
            let old = match cur[p] { 0 => &base[p * PW..(p + 1) * PW], e => &pool[(e as usize - 1) * PW..e as usize * PW] };
            if now != old { pool.extend_from_slice(now); cur[p] = (pool.len() / PW) as u32; }
        } }
        if n < c && m.s[HALT] == 0 { panic!("golden run stopped early at step {total} without halting"); }
    }
    let k = states.len() / WORDS;
    println!("golden: {total} steps, {k} checkpoints, {} changed pages, halt 0x{:x}, console {} bytes, state 0x{:08x}", pool.len() / PW, m.s[HALT], m.io[TX_HEAD], fnv(&m.s[..79]));
    println!("{}", String::from_utf8_lossy(&tx(&m.io, m.io[TX_HEAD])));
    let mut w = vec![0x3147_4257, pages as u32, c, k as u32, total, (pool.len() / PW) as u32];
    for v in [&states, &pmaps, &m.io, &pool, &base] { w.extend_from_slice(v); }
    wr(&a[1], &w);
}

fn tx(io: &[u32], n: u32) -> Vec<u8> { (0..n.min(TX_BYTES)).map(|i| (io[DATA + (i >> 2) as usize] >> ((i & 3) * 8)) as u8).collect() }
/// State words that take part in the comparison (all but host bookkeeping).
fn same(a: &[u32; WORDS], b: &[u32; WORDS]) -> bool { (0..WORDS).all(|i| matches!(i, RAM_BASE | IO_BASE | LAST_STEPS | PMAP_BASE) || a[i] == b[i]) }

fn campaign(a: &[String]) {
    let g = Golden::load(&a[0]);
    let f = rd(&a[1]);                    // step, target (0..31 register, 32 pc, 64+n RAM word n), xor mask
    let limit: u32 = a[3].parse().unwrap();
    let threads: usize = a[4].parse().unwrap();
    let early = a.get(5).map(|s| s != "noearly").unwrap_or(true);
    let n = f.len() / 3;
    let last = g.states.len() - 1;
    let gold = tx(&g.io, g.states[last][TXH]);
    let next = AtomicUsize::new(0);
    let steps = AtomicU64::new(0);
    let t0 = Instant::now();
    let mut res: Vec<(usize, u32, u32, u32, Vec<u8>, u32, u32)> = std::thread::scope(|sc| {
        let hs: Vec<_> = (0..threads).map(|_| sc.spawn(|| {
            let mut m = Machine::new(g.states[0], g.io.clone(), g.base.clone());
            m.campaign = early;
            let mut cur = vec![0u32; g.pages];   // golden page now in RAM, MAX = modified
            let mut out = vec![];
            loop {
                let i = next.fetch_add(1, Relaxed);
                if i >= n { break; }
                let (at, reg, mask) = (f[i * 3], f[i * 3 + 1] as usize, f[i * 3 + 2]);
                let mut k = (at / g.c) as usize;
                for p in 0..g.pages {
                    let want = g.pmaps[k * g.pages + p];
                    if m.dirty[p] || cur[p] != want { m.ram[p * PW..(p + 1) * PW].copy_from_slice(g.page(k, p)); cur[p] = want; m.dirty[p] = false; }
                }
                m.flush();
                m.s = g.states[k];
                m.io.copy_from_slice(&g.io); m.io[TX_HEAD] = m.s[TXH]; m.io[RX_TAIL] = m.s[RXT];
                let r = at % g.c;
                let mut done = m.run(r) as u64;
                let (prv, pc) = (m.s[PRIV], m.s[PC]);   // where the fault hits
                if reg < 64 { m.s[reg] ^= mask; } else { m.ram[reg - 64] ^= mask; m.dirty[(reg - 64) / PW] = true; m.flush(); }
                let mut step = at;
                let class;
                let (mut idle, mut ck) = (0, g.states[k][CYCLE]);
                loop {
                    let want = g.c - step % g.c;
                    let did = m.run(want);
                    done += did as u64; step += did; 
                    if m.s[HALT] == HALT_SHUTDOWN { class = if tx(&m.io, m.s[TXH]) == gold { 1 } else { 2 }; break; }
                    if m.s[HALT] == HALT_LOOP { class = 6; break; }
                    if m.s[HALT] != 0 || did < want { class = 4; break; }
                    k += 1;
                    // Asleep for two whole slices: every process waits, and no more input will come. The run is over.
                    idle = if m.s[CYCLE].wrapping_sub(ck) > 25 * g.c { idle + 1 } else { 0 };
                    ck = m.s[CYCLE];
                    if early && idle >= 2 { class = 5; break; }
                    if early && k <= last && same(&m.s, &g.states[k]) && tx(&m.io, m.s[TXH]) == gold[..m.s[TXH] as usize]
                        && (0..g.pages).all(|p| (!m.dirty[p] && cur[p] == g.pmaps[k * g.pages + p]) || m.ram[p * PW..(p + 1) * PW] == *g.page(k, p)) { class = 0; break; }
                    if step >= limit { class = 3; break; }
                }
                steps.fetch_add(done, Relaxed);
                out.push((i, class, step, fnv(&m.s[..79]), if class >= 2 { tx(&m.io, m.s[TXH]) } else { vec![] }, prv, pc));
            }
            out
        })).collect();
        hs.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });
    let secs = t0.elapsed().as_secs_f64();
    res.sort_by_key(|r| r.0);
    let mut count = [0; 7];
    let mut w = vec![];
    for r in &res { count[r.1 as usize] += 1; w.extend([r.1, r.2, r.3, r.5, r.6, r.4.len() as u32]); let mut b = r.4.clone(); while b.len() % 4 != 0 { b.push(0) } w.extend(b.chunks(4).map(|c| u32::from_le_bytes(c.try_into().unwrap()))); }
    wr(&a[2], &w);
    let s = steps.load(Relaxed);
    println!("campaign faults={n} threads={threads} early={early} seconds={secs:.2} steps={s} MIPS={:.0} faults_per_s={:.1} vanished={} same_output={} diff_output={} limit={} other={} idle={} loop={}", s as f64 / secs / 1e6, n as f64 / secs, count[0], count[1], count[2], count[3], count[4], count[5], count[6]);
}

/// Boot to the shell prompt, drain the console, type a line: the start state of a workload's golden run.
fn prep(a: &[String]) {
    let mut m = machines(&a[0]).remove(0);
    let mut out = String::new();
    let mut steps = 0u64;
    while !out.contains("# ") {
        let n = m.run(100_000);
        steps += n as u64;
        for i in m.io[TX_TAIL]..m.io[TX_HEAD] { let p = i & (TX_BYTES - 1); out.push((m.io[DATA + (p >> 2) as usize] >> ((p & 3) * 8)) as u8 as char); }
        m.io[TX_TAIL] = m.io[TX_HEAD];
        if n == 0 || steps > 300_000_000 { panic!("no shell prompt after {steps} steps:\n{out}"); }
    }
    // Reset the drained rings to position 0, so a run's console output is one linear block.
    for i in [TX_HEAD, TX_TAIL, RX_HEAD, RX_TAIL] { m.io[i] = 0; }
    for (i, b) in a[2].bytes().chain([10]).enumerate() { let w = DATA + TX_BYTES as usize / 4 + i / 4; let sh = (i & 3) * 8; m.io[w] = (m.io[w] & !(0xff << sh)) | (b as u32) << sh; m.io[RX_HEAD] += 1; }
    m.run(0);
    let mut w = vec![0x314d_4257, 1, m.ram.len() as u32];
    w.extend_from_slice(&m.s); w.extend_from_slice(&m.io); w.extend_from_slice(&m.ram);
    wr(&a[1], &w);
    println!("prompt after {steps} steps");
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    match a[0].as_str() {
        "hash" => {
            let (c, k): (u32, u32) = (a[2].parse().unwrap(), a[3].parse().unwrap());
            for (i, mut m) in machines(&a[1]).into_iter().enumerate() { for j in 0..k { m.run(c); println!("{i} {j} {:08x} {:08x} {:08x}", fnv(&m.s), fnv(&m.io), ram_hash(&m.ram)); } }
        }
        "mips" => {
            let (steps, th): (u32, usize) = (a[2].parse().unwrap(), a[3].parse().unwrap());
            let ms = (0..th).map(|_| machines(&a[1]).remove(0)).collect::<Vec<_>>();
            let t = Instant::now();
            let tot: u64 = std::thread::scope(|s| ms.into_iter().map(|mut m| s.spawn(move || m.run(steps) as u64)).collect::<Vec<_>>().into_iter().map(|h| h.join().unwrap()).sum());
            println!("threads={th} steps={tot} MIPS={:.1}", tot as f64 / t.elapsed().as_secs_f64() / 1e6);
        }
        "prep" => prep(&a[1..]),
        "record" => record(&a[1..]),
        "campaign" => campaign(&a[1..]),
        c => panic!("unknown command {c}"),
    }
}
