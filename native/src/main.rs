// warpboot-native: fast CPU side of WarpBoot.
//   hash   <machines.bin> <chunk> <chunks> [interpret]  state/RAM hash per machine and chunk (checked against ref/)
//   mips   <machines.bin> <steps> <threads> [interpret]  speed, one copy of machine 0 per thread
//   prep   <machine.bin> <out.bin> <command line>     boot to the shell prompt and type the line
//   record <machine.bin> <golden.bin> <C> <maxsteps>  golden run with a checkpoint every C steps (also read by the GPU)
//   campaign <golden.bin> <faults.bin> <out.bin> <limit> <threads> [noearly|interpret]   fault-injection campaign
//   serve    <golden.bin> <faults.bin> <out.bin> <limit> <threads>             the CPU half of a CPU + GPU campaign
//   prune    <golden.bin> <faults.bin> <out.bin>      exact def/use pruning: when is each flipped bit first read?
//   session  <machine.bin>                            machines for a program to use: run commands, snapshot, fork (session.rs)
// Files are little-endian u32 words. machines.bin: "WBM1", count, ramWords, then per machine: state, IO, RAM.
mod defect;
mod jit;
mod machine;
mod session;
use defect::*;
use machine::*;
use std::sync::{atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed}, Condvar, Mutex};
use std::time::Instant;

fn rd(p: &str) -> Vec<u32> { std::fs::read(p).unwrap_or_else(|e| panic!("{p}: {e}")).chunks_exact(4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect() }
fn wr(p: &str, w: &[u32]) { std::fs::write(p, w.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>()).unwrap() }
fn fnv(w: &[u32]) -> u32 { w.iter().fold(0x811c_9dc5u32, |h, x| (h ^ x).wrapping_mul(0x0100_0193)) }
fn ram_hash(r: &[u32]) -> u32 { fnv(&r.chunks(4096).map(fnv).collect::<Vec<_>>()) }

fn machines(p: &str) -> Vec<Machine<false>> {
    let w = rd(p);
    assert_eq!(w[0], 0x314d_4257, "not a machines file");
    let (n, words) = (w[1] as usize, w[2] as usize);
    let sz = WORDS + IO_WORDS + words;
    (0..n).map(|i| { let b = &w[3 + i * sz..]; Machine::<false>::new(b[..WORDS].try_into().unwrap(), b[WORDS..WORDS + IO_WORDS].to_vec(), b[WORDS + IO_WORDS..sz].to_vec()) }).collect()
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

// Outcomes (the same numbers in gpu/campaign.ts); LATENT and STRAY are answers of a scout, not outcomes.
const LATENT: u32 = 100; const STRAY: u32 = 101;
const VANISHED: u32 = 0; const SAME: u32 = 1; const DIFF: u32 = 2; const LIMIT: u32 = 3; const STUCK: u32 = 4; const IDLE: u32 = 5; const LOOP: u32 = 6;
struct Outcome { id: usize, class: u32, step: u32, hash: u32, prv: u32, pc: u32, out: Vec<u8> }

struct Campaign { g: Golden, f: Vec<u32>, order: Vec<usize>,  // faults by time: the next one starts from almost the same RAM
    limit: u32, early: bool, gold: Vec<u8>, steps: AtomicU64 }
impl Campaign {
    fn new(golden: &str, faults: &str, limit: &str, early: bool) -> Self {
        let g = Golden::load(golden);
        let gold = tx(&g.io, g.states[g.states.len() - 1][TXH]);
        let f = rd(faults);
        let mut order: Vec<usize> = (0..f.len() / 3).collect();
        order.sort_by_key(|&i| f[i * 3]);
        Campaign { g, f, order, limit: limit.parse().unwrap(), early, gold, steps: AtomicU64::new(0) }  // faults: step, target (0..31 register, 32 pc, 33 and 34 see defect.rs, 64+n RAM word n), xor mask
    }
    fn len(&self) -> usize { self.f.len() / 3 }
}
struct Worker<'a> { c: &'a Campaign, m: Machine, cur: Vec<u32> }  // cur: golden page now in RAM
impl<'a> Worker<'a> {
    fn new(c: &'a Campaign) -> Self {
        let mut m = Machine::new(c.g.states[0], c.g.io.clone(), c.g.base.clone());
        m.campaign = c.early;
        Worker { c, m, cur: vec![0; c.g.pages] }
    }
    /// One fault from its golden checkpoint to its outcome; a scout stops at the first checkpoint after the fault.
    fn run(&mut self, id: usize, scout: bool) -> Outcome {
        let (c, g, m, cur) = (self.c, &self.c.g, &mut self.m, &mut self.cur);
        let last = g.states.len() - 1;
        let (at, reg, mask) = (c.f[id * 3], c.f[id * 3 + 1] as usize, c.f[id * 3 + 2]);
        let mut k = (at / g.c) as usize;
        for p in 0..g.pages {
            let want = g.pmaps[k * g.pages + p];
            if m.dirty[p] || cur[p] != want {
                if m.ram[p * PW..(p + 1) * PW] != *g.page(k, p) { m.ram[p * PW..(p + 1) * PW].copy_from_slice(g.page(k, p)); m.ram_changed(p); }
                cur[p] = want; m.dirty[p] = false;
            }
        }
        m.flush();
        m.s = g.states[k];
        m.io.copy_from_slice(&g.io); m.io[TX_HEAD] = m.s[TXH]; m.io[RX_TAIL] = m.s[RXT];
        let mut done = m.run(at % g.c) as u64;
        let (prv, pc) = (m.s[PRIV], m.s[PC]);   // where the fault hits
        if reg == T_DEFECT || reg == T_DEFECT_PROCESS { m.s[DEFECT] = mask; if reg == T_DEFECT_PROCESS { m.s[DEFECT_SATP] = m.s[SATP]; } }
        else if reg < 64 { m.s[reg] ^= mask; } else { m.ram[reg - 64] ^= mask; m.dirty[(reg - 64) / PW] = true; m.flush(); m.ram_changed((reg - 64) / PW); }
        let mut step = at;
        let mut differs = 0;  // a page that was not golden at the last checkpoint: look there first
        let (mut idle, mut ck) = (0, g.states[k][CYCLE]);
        let class = loop {
            let want = g.c - step % g.c;
            let did = m.run(want);
            done += did as u64; step += did;
            if m.s[HALT] == HALT_SHUTDOWN { break if tx(&m.io, m.s[TXH]) == c.gold { SAME } else { DIFF }; }
            if m.s[HALT] == HALT_LOOP { break LOOP; }
            if m.s[HALT] != 0 || did < want { break STUCK; }
            k += 1;
            // Asleep for two whole slices: every process waits, and no more input will come. The run is over.
            idle = if m.s[CYCLE].wrapping_sub(ck) > 25 * g.c { idle + 1 } else { 0 };
            ck = m.s[CYCLE];
            if c.early && idle >= 2 { break IDLE; }
            if c.early && k <= last && same(&m.s, &g.states[k]) && tx(&m.io, m.s[TXH]) == c.gold[..m.s[TXH] as usize]
            {
                let golden = |p: usize| (!m.dirty[p] && cur[p] == g.pmaps[k * g.pages + p]) || m.ram[p * PW..(p + 1) * PW] == *g.page(k, p);
                if golden(differs) { match (0..g.pages).find(|&p| !golden(p)) { Some(p) => differs = p, None => break VANISHED } }
            }
            if step >= c.limit { break LIMIT; }
            if scout { break if k <= last && m.s[PC] == g.states[k][PC] { LATENT } else { STRAY }; }
        };
        c.steps.fetch_add(done, Relaxed);
        Outcome { id, class, step, hash: fnv(&m.s[..79]), prv, pc, out: if class >= 2 && class < LATENT { tx(&m.io, m.s[TXH]) } else { vec![] } }
    }
}
fn save(p: &str, res: &mut Vec<Outcome>, with_id: bool) -> [u32; 7] {
    res.sort_by_key(|r| r.id);
    let mut count = [0; 7];
    let mut w = vec![];
    for r in res {
        count[r.class as usize] += 1;
        if with_id { w.push(r.id as u32); }
        w.extend([r.class, r.step, r.hash, r.prv, r.pc, r.out.len() as u32]);
        r.out.resize((r.out.len() + 3) & !3, 0);
        w.extend(r.out.chunks(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())));
    }
    wr(p, &w);
    count
}

/// campaign: every fault on the CPU.
fn campaign(a: &[String]) {
    let c = Campaign::new(&a[0], &a[1], &a[3], a.get(5).is_none_or(|x| x != "noearly"));
    let threads: usize = a[4].parse().unwrap();
    let next = AtomicUsize::new(0);
    let t0 = Instant::now();
    let mut res: Vec<Outcome> = std::thread::scope(|sc| (0..threads).map(|_| sc.spawn(|| {
        let mut w = Worker::new(&c);
        w.m.interpret |= a.get(5).is_some_and(|x| x == "interpret");
        let mut out = vec![];
        loop { let i = next.fetch_add(1, Relaxed); if i >= c.len() { break out; } out.push(w.run(c.order[i], false)); }
    })).collect::<Vec<_>>().into_iter().flat_map(|h| h.join().unwrap()).collect());
    let secs = t0.elapsed().as_secs_f64();
    let n = save(&a[2], &mut res, false);
    let s = c.steps.load(Relaxed);
    println!("campaign faults={} threads={threads} early={} seconds={secs:.2} steps={s} MIPS={:.0} faults_per_s={:.1} vanished={} same_output={} diff_output={} limit={} other={} idle={} loop={}",
        c.len(), c.early, s as f64 / secs / 1e6, c.len() as f64 / secs, n[0], n[1], n[2], n[3], n[4], n[5], n[6]);
}

/// serve: the CPU half of a campaign shared with a GPU (bench/faultlib.ts hybridCampaign). After "go" it scouts every
/// fault to its next checkpoint and prints the latent ones ("latent id id ..."). Then it runs the strays and the faults
/// given on stdin, printing "d id" for each one decided. On EOF it writes the outcomes, each with its number.
fn serve(a: &[String]) {
    let c = Campaign::new(&a[0], &a[1], &a[3], true);
    let threads: usize = a[4].parse().unwrap();
    println!("ready");
    std::io::stdin().read_line(&mut String::new()).unwrap();  // "go": loading files is not part of the measured time
    let queue = (Mutex::new((Vec::<usize>::new(), false)), Condvar::new());
    let next = AtomicUsize::new(0);
    let latent = Mutex::new((Vec::<usize>::new(), 0usize));
    let mut res: Vec<Outcome> = std::thread::scope(|sc| {
        let hs: Vec<_> = (0..threads).map(|_| sc.spawn(|| {
            let mut w = Worker::new(&c);
            let (mut out, mut lat, mut stray) = (vec![], vec![], vec![]);
            loop {
                let i = next.fetch_add(1, Relaxed);
                if i >= c.len() { break; }
                let i = c.order[i];
                let r = w.run(i, true);
                match r.class { LATENT => lat.push(i), STRAY => stray.push(i), _ => { println!("d {i}"); out.push(r) } }
            }
            { let mut q = queue.0.lock().unwrap(); q.0.extend(stray); queue.1.notify_all(); }
            {
                let mut l = latent.lock().unwrap();
                l.0.extend(lat); l.1 += 1;
                if l.1 == threads { println!("latent{}", l.0.iter().map(|i| format!(" {i}")).collect::<String>()); }
            }
            loop {
                let mut q = queue.0.lock().unwrap();
                while q.0.is_empty() && !q.1 { q = queue.1.wait(q).unwrap(); }
                let Some(i) = q.0.pop() else { break out };
                drop(q);
                out.push(w.run(i, false));
                println!("d {i}");
            }
        })).collect();
        for l in std::io::stdin().lines() {
            queue.0.lock().unwrap().0.extend(l.unwrap().split_whitespace().map(|x| x.parse::<usize>().unwrap()));
            queue.1.notify_all();
        }
        queue.0.lock().unwrap().1 = true;
        queue.1.notify_all();
        hs.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });
    save(&a[2], &mut res, true);
    println!("done steps={}", c.steps.load(Relaxed));
}

/// Exact def/use pruning (a known technique): replays the golden run once and finds, for every fault, the first step that
/// may read the flipped bits. Flips overwritten before that vanish, flips never read again are masked, and the others
/// act exactly as if they happened at that step. Output: three words per fault: 0 overwritten / 1 never read / 2 read; that step; privilege level at the fault.
fn prune(a: &[String]) {
    let (c, f) = (Campaign::new(&a[0], &a[1], "0", true), rd(&a[1]));
    let g = &c.g;
    let t0 = Instant::now();
    // Page tables are read by the MMU on every access: flips there count as read at once.
    let mut tables = vec![false; g.pages];
    let mut m = Machine::<false>::new(g.states[0], g.io.clone(), g.base.clone());
    let begin = |m: &mut [u32], s: &[u32; WORDS]| { m[TX_HEAD] = s[TXH]; m[RX_TAIL] = s[RXT]; };
    begin(&mut m.io, &g.states[0]);
    for _ in 0..g.states.len() { let mut left = g.c; while left > 0 { let n = m.run(left.min(1000)); for &p in m.table_pages() { tables[p as usize] = true; } if n == 0 { break; } left -= n; } }
    let mut order: Vec<usize> = (0..f.len() / 3).collect();
    order.sort_by_key(|&i| f[i * 3]);
    let mut out = vec![1u32; f.len()];
    let mut regs: Vec<Vec<usize>> = vec![vec![]; 32];
    let mut words: std::collections::HashMap<u32, Vec<usize>> = Default::default();
    let mut m = Machine::<true>::new(g.states[0], g.io.clone(), g.base.clone());
    begin(&mut m.io, &g.states[0]);
    let mut next = 0;
    let mut prv = vec![];
    let mut set = |ids: &mut Vec<usize>, how: u32, step: u32| for i in ids.drain(..) { out[i * 3] = how; out[i * 3 + 1] = step; };
    for step in 0..g.total {
        while next < order.len() && f[order[next] * 3] == step {
            let i = order[next]; next += 1;
            prv.push((i, m.s[PRIV]));
            let t = f[i * 3 + 1];
            if t == 32 || (t >= 64 && tables[(t - 64) as usize / PW]) { set(&mut vec![i], 2, step); }
            else if t < 32 { regs[t as usize].push(i); }
            else { let w = t - 64; m.watch[(w >> 6) as usize] |= 1 << (w & 63); words.entry(w).or_default().push(i); }
        }
        m.inst = None;
        let before = m.s[INSTRET];
        m.run(1);
        if let Some(x) = m.inst {
            let (op, rs1, rs2, rd) = (x & 0x7f, (x >> 15 & 31) as usize, (x >> 20 & 31) as usize, (x >> 7 & 31) as usize);
            if matches!(op, 0x33 | 0x13 | 0x03 | 0x67 | 0x23 | 0x63 | 0x2f) || (op == 0x73 && x >> 14 & 1 == 0) { set(&mut regs[rs1], 2, step); }
            if matches!(op, 0x33 | 0x23 | 0x63 | 0x2f) { set(&mut regs[rs2], 2, step); }
            if x == 0x73 { for r in [10, 11, 16, 17] { set(&mut regs[r], 2, step); } }   // SBI call
            if m.s[INSTRET] != before && (matches!(op, 0x33 | 0x13 | 0x03 | 0x67 | 0x6f | 0x37 | 0x17 | 0x2f) || (op == 0x73 && x >> 12 & 7 != 0)) { set(&mut regs[rd], 0, step); }
        }
        for (w, over) in std::mem::take(&mut m.touched) {
            if let Some(mut ids) = words.remove(&w) { set(&mut ids, if over { 0 } else { 2 }, step); m.watch[(w >> 6) as usize] &= !(1 << (w & 63)); }
        }
    }
    for (i, p) in prv { out[i * 3 + 2] = p; }
    wr(&a[2], &out);
    println!("prune seconds={:.2}", t0.elapsed().as_secs_f64());
}

/// user <golden> <out>: when does which program run? Prints the user-mode steps of each address space (satp) and writes the
/// spans (first step, length) of the one with the most: the program under test, without the shell and the kernel.
fn user(a: &[String]) {
    let g = Golden::load(&a[0]);
    let mut m = Machine::<false>::new(g.states[0], g.io.clone(), g.base.clone());
    m.io[TX_HEAD] = m.s[TXH]; m.io[RX_TAIL] = m.s[RXT];
    let mut all: Vec<(u32, u32, Vec<u32>)> = vec![];  // satp, steps, spans
    for step in 0..g.total {
        if m.s[PRIV] == 0 {
            let i = all.iter().position(|x| x.0 == m.s[SATP]).unwrap_or_else(|| { all.push((m.s[SATP], 0, vec![])); all.len() - 1 });
            let (_, n, spans) = &mut all[i];
            *n += 1;
            let k = spans.len();
            if k > 0 && spans[k - 2] + spans[k - 1] == step { spans[k - 1] += 1; } else { spans.extend([step, 1]); }
        }
        m.run(1);
    }
    for (satp, n, spans) in &all { println!("satp 0x{satp:08x}: {n} user steps from step {}", spans[0]); }
    wr(&a[1], &all.iter().max_by_key(|x| x.1).expect("no user mode").2);
}

/// Moves the console output so far to `out`.
fn drain(m: &mut Machine, out: &mut Vec<u8>) {
    while m.io[TX_TAIL] != m.io[TX_HEAD] { let p = m.io[TX_TAIL] & (TX_BYTES - 1); out.push((m.io[DATA + (p >> 2) as usize] >> ((p & 3) * 8)) as u8); m.io[TX_TAIL] = m.io[TX_TAIL].wrapping_add(1); }
}
/// Types as many of `bytes` as fit; returns how many.
fn push_rx(m: &mut Machine, bytes: &[u8]) -> usize {
    let n = bytes.len().min((RX_BYTES - m.io[RX_HEAD].wrapping_sub(m.io[RX_TAIL])) as usize);
    for &b in &bytes[..n] { let p = m.io[RX_HEAD] & (RX_BYTES - 1); let w = DATA + ((TX_BYTES + p) >> 2) as usize; let sh = (p & 3) * 8; m.io[w] = (m.io[w] & !(0xff << sh)) | (b as u32) << sh; m.io[RX_HEAD] = m.io[RX_HEAD].wrapping_add(1); }
    n
}
/// Boots to the shell prompt; returns the steps.
fn to_prompt(m: &mut Machine) -> u64 {
    let (mut out, mut steps) = (vec![], 0u64);
    while !out.windows(2).any(|w| w == b"# ") {
        let n = m.run(100_000);
        steps += n as u64;
        drain(m, &mut out);
        if n == 0 || steps > 300_000_000 { panic!("no shell prompt after {steps} steps:\n{}", String::from_utf8_lossy(&out)); }
    }
    steps
}

/// Boot to the shell prompt, drain the console, type a line: the start state of a workload's golden run.
fn prep(a: &[String]) {
    let mut m = machines(&a[0]).remove(0);
    let steps = to_prompt(&mut m);
    // Reset the drained rings to position 0, so a run's console output is one linear block.
    for i in [TX_HEAD, TX_TAIL, RX_HEAD, RX_TAIL] { m.io[i] = 0; }
    push_rx(&mut m, format!("{}\n", a[2]).as_bytes());
    m.run(0);
    let mut w = vec![0x314d_4257, 1, m.ram.len() as u32];
    w.extend_from_slice(&m.s); w.extend_from_slice(&m.io); w.extend_from_slice(&m.ram);
    wr(&a[1], &w);
    println!("prompt after {steps} steps");
}

/// Windows slows down programs whose window nobody sees, 3.5x in our runs. Opt out, or timings depend on what is on screen.
#[cfg(windows)]
fn full_speed() {
    #[repr(C)]
    struct State { version: u32, control: u32, state: u32 }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> isize;
        fn SetProcessInformation(process: isize, kind: i32, state: *const State, size: u32) -> i32;
    }
    unsafe { SetProcessInformation(GetCurrentProcess(), 4, &State { version: 1, control: 1, state: 0 }, 12); }
}
#[cfg(not(windows))]
fn full_speed() {}

fn main() {
    full_speed();
    let a: Vec<String> = std::env::args().skip(1).collect();
    match a[0].as_str() {
        "hash" => {
            let (c, k): (u32, u32) = (a[2].parse().unwrap(), a[3].parse().unwrap());
            for (i, mut m) in machines(&a[1]).into_iter().enumerate() { m.interpret |= a.len() > 4; for j in 0..k { m.run(c); println!("{i} {j} {:08x} {:08x} {:08x}", fnv(&m.s), fnv(&m.io), ram_hash(&m.ram)); } }
        }
        "mips" => {
            let (steps, th): (u32, usize) = (a[2].parse().unwrap(), a[3].parse().unwrap());
            let ms = (0..th).map(|_| { let mut m = machines(&a[1]).remove(0); m.interpret |= a.len() > 4; m }).collect::<Vec<_>>();
            let t = Instant::now();
            let tot: u64 = std::thread::scope(|s| ms.into_iter().map(|mut m| s.spawn(move || m.run(steps) as u64)).collect::<Vec<_>>().into_iter().map(|h| h.join().unwrap()).sum());
            println!("threads={th} steps={tot} MIPS={:.1}", tot as f64 / t.elapsed().as_secs_f64() / 1e6);
        }
        "prep" => prep(&a[1..]),
        "record" => record(&a[1..]),
        "campaign" => campaign(&a[1..]),
        "serve" => serve(&a[1..]),
        "prune" => prune(&a[1..]),
        "user" => user(&a[1..]),
        "session" => session::session(&a[1..]),
        c => panic!("unknown command {c}"),
    }
}
