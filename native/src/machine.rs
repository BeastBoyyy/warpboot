// Native port of ref/machine.ts (same flat state layout, same step semantics, bit for bit), made fast with
// software TLBs and a translator to x86-64 (jit.rs). It is the fair CPU baseline for the GPU and a fast oracle. The TLBs are
// invisible to the guest: any store to a page that page-table entries were read from, and any satp write, drops them.
use crate::{defect::*, jit};
pub const PC: usize = 32; pub const PRIV: usize = 33; pub const MSTATUS: usize = 34; pub const MEDELEG: usize = 35; pub const MIDELEG: usize = 36;
pub const MIE: usize = 37; pub const MIP: usize = 38; pub const MTVEC: usize = 39; pub const MSCRATCH: usize = 40; pub const MEPC: usize = 41;
pub const MCAUSE: usize = 42; pub const MTVAL: usize = 43; pub const STVEC: usize = 44; pub const SSCRATCH: usize = 45; pub const SEPC: usize = 46;
pub const SCAUSE: usize = 47; pub const STVAL: usize = 48; pub const SATP: usize = 49; pub const MCOUNTEREN: usize = 50; pub const SCOUNTEREN: usize = 51;
pub const CYCLE: usize = 52; pub const INSTRET: usize = 54; pub const MTIMECMP: usize = 56; pub const RES_ADDR: usize = 58; pub const RES_VALID: usize = 59;
pub const HALT: usize = 60; pub const WFI: usize = 61; pub const FLAGS: usize = 62; pub const TOHOST: usize = 63;
pub const UART_IER: usize = 64; pub const UART_LCR: usize = 65; pub const UART_MCR: usize = 66; pub const UART_SCR: usize = 67; pub const UART_DLL: usize = 68;
pub const UART_DLM: usize = 69; pub const UART_FCR: usize = 70; pub const EXTRA: usize = 71;
pub const PLIC_PRIO: usize = 72; pub const PLIC_EN0: usize = 73; pub const PLIC_EN1: usize = 74; pub const PLIC_TH0: usize = 75; pub const PLIC_TH1: usize = 76;
pub const PLIC_CLAIMED: usize = 77; pub const RAM_BASE: usize = 79; pub const IO_BASE: usize = 80;
pub const PMPCFG0: usize = 81; pub const PMPADDR0: usize = 82; pub const LAST_STEPS: usize = 83; pub const PMAP_BASE: usize = 84; pub const TXH: usize = 85; pub const RXT: usize = 86;
pub const WORDS: usize = 96;
pub const TX_HEAD: usize = 0; pub const TX_TAIL: usize = 1; pub const RX_HEAD: usize = 2; pub const RX_TAIL: usize = 3; pub const DATA: usize = 4;
pub const TX_BYTES: u32 = 8192; pub const RX_BYTES: u32 = 1024;
pub const IO_WORDS: usize = DATA + (TX_BYTES / 4) as usize + (RX_BYTES / 4) as usize;
pub const HALT_SHUTDOWN: u32 = 0x5555;
pub const HALT_LOOP: u32 = 0x4c4f_4f50;
const F_SBI: u32 = 1; pub const F_RVC: u32 = 2;
const M_RAM: u32 = 0x8000_0000; const M_UART: u32 = 0x1000_0000; const M_CLINT: u32 = 0x0200_0000; const M_PLIC: u32 = 0x0c00_0000;
const UART_IRQ: u32 = 10;
const MISA: u32 = 0x4014_1101;
pub const SIE: u32 = 2; const MIE_: u32 = 8; const SPIE: u32 = 32; const MPIE: u32 = 128; const SPP: u32 = 256; const MPP: u32 = 0x1800;
const MPRV: u32 = 1 << 17; const SUM: u32 = 1 << 18; const MXR: u32 = 1 << 19; const TVM: u32 = 1 << 20; const TW: u32 = 1 << 21; const TSR: u32 = 1 << 22;
const MSTATUS_W: u32 = SIE | MIE_ | SPIE | MPIE | SPP | MPP | MPRV | SUM | MXR | TVM | TW | TSR;
pub const SSTATUS_W: u32 = SIE | SPIE | SPP | SUM | MXR;
pub const FETCH: usize = 0; pub const LOAD: usize = 1; pub const STORE: usize = 2;
const PF: [u32; 3] = [12, 13, 15]; const AF: [u32; 3] = [1, 5, 7];
pub const NOEXC: u32 = u32::MAX;
pub const TLBN: usize = 256;

/// tag: virtual page | context (ctx_f, ctx_d); add: what to add to a virtual address to get the RAM byte offset.
#[derive(Clone, Copy)]
pub struct T { pub tag: u32, pub add: u32 }

/// `W`: record every access to a watched RAM word and the instruction word of each step (prune in main.rs).
pub struct Machine<const W: bool = false> {
    pub s: [u32; WORDS],
    pub ram: Vec<u32>,
    pub io: Vec<u32>,
    pub campaign: bool,          // detect trap loops (nested_trap); off = exactly the reference
    ll_n: u32, ll_a: u32, ll_b: u32, pub ll_dirty: bool,
    pub dirty: Vec<bool>,        // pages stored to since the caller last cleared it (call flush() after clearing)
    pub ram_size: u32,
    cyc: u64, cmp: u64, ins: u64,
    pub exc: u32, tval: u32, stall: bool,
    pub att: bool,               // something changed that the per-step interrupt/halt check depends on
    pub tlb: [[T; TLBN]; 3],
    pub ctx_f: u32, pub ctx_d: u32,  // translation context in the TLB tag, bits 4-7: 8 = bare, else priv | SUM << 1 | MXR << 2
    is_pt: Vec<bool>, pt_list: Vec<u32>,
    pub interpret: bool,         // never translate
    pub j: jit::Link, pub jit: Option<Box<jit::Jit>>,
    pub watch: Vec<u64>, pub touched: Vec<(u32, bool)>, pub inst: Option<u32>, // W only: bit per RAM word; (word, overwritten)
}

/// The 32-bit form of the 16-bit instruction `h`; 0 if it is illegal or reserved. Explained in ref/compressed.ts.
pub fn expand(h: u32) -> u32 {
    let op = |f7: u32, rs2: u32, rs1: u32, f3: u32, rd: u32, code: u32| f7 << 25 | rs2 << 20 | rs1 << 15 | f3 << 12 | rd << 7 | code;
    let store = |imm: u32, rs2: u32, rs1: u32| op(imm >> 5, rs2, rs1, 2, imm & 31, 0x23);
    let (r, r2, p1, p2, b12) = (h >> 7 & 31, h >> 2 & 31, 8 + (h >> 7 & 7), 8 + (h >> 2 & 7), h >> 12 & 1);
    let imm = r2.wrapping_sub(b12 << 5);
    let wide = h >> 7 & 0x38 | h >> 4 & 4 | h << 1 & 0x40;
    match (h & 3) << 3 | h >> 13 & 7 {
        0 => { let n = h >> 7 & 0x30 | h >> 1 & 0x3c0 | h >> 4 & 4 | h >> 2 & 8; if n != 0 { op(0, n, 2, 0, p2, 0x13) } else { 0 } }
        2 => op(0, wide, p1, 2, p2, 0x03),
        6 => store(wide, p2, p1),
        8 => op(0, imm, r, 0, r, 0x13),
        9 | 13 => {
            let i = h >> 1 & 0x800 | h >> 7 & 0x10 | h >> 1 & 0x300 | h << 2 & 0x400 | h >> 1 & 0x40 | h << 1 & 0x80 | h >> 2 & 0xe | h << 3 & 0x20;
            let i = ((i << 20) as i32 >> 20) as u32;
            (i & 0x10_0000) << 11 | (i & 0x7fe) << 20 | (i & 0x800) << 9 | i & 0xff000 | (1 - (h >> 15 & 1)) << 7 | 0x6f
        }
        10 => op(0, imm, 0, 0, r, 0x13),
        11 if h & 0x107c == 0 => 0,
        11 if r != 2 => imm << 12 | r << 7 | 0x37,
        11 => op(0, h >> 2 & 0x10 | h << 1 & 0x40 | h << 4 & 0x180 | h << 3 & 0x20 | 0u32.wrapping_sub(b12) << 9, 2, 0, 2, 0x13),
        12 => match h >> 10 & 3 {
            2 => op(0, imm, p1, 7, p1, 0x13),
            _ if b12 != 0 => 0,
            3 => { let f = h >> 5 & 3; op(if f == 0 { 0x20 } else { 0 }, p2, p1, [0, 4, 6, 7][f as usize], p1, 0x33) }
            k => op(k << 5, r2, p1, 5, p1, 0x13),
        },
        14 | 15 => {
            let i = h >> 7 & 0x18 | h << 1 & 0xc0 | h >> 2 & 6 | h << 3 & 0x20 | 0u32.wrapping_sub(b12) << 8;
            (i & 0x1000) << 19 | (i & 0x7e0) << 20 | (i & 0x1e) << 7 | (i & 0x800) >> 4 | p1 << 15 | (h >> 13 & 1) << 12 | 0x63
        }
        16 if b12 == 0 => op(0, r2, r, 1, r, 0x13),
        18 if r != 0 => op(0, h >> 7 & 0x20 | h >> 2 & 0x1c | h << 4 & 0xc0, 2, 2, r, 0x03),
        20 => if r2 != 0 { op(0, r2, r * b12, 0, r, 0x33) } else if r != 0 { op(0, 0, r, 0, b12, 0x67) } else { b12 * 0x10_0073 },
        22 => store(h >> 7 & 0x3c | h >> 1 & 0xc0, r2, 2),
        _ => 0,
    }
}

impl<const W: bool> Machine<W> {
    pub fn new(s: [u32; WORDS], io: Vec<u32>, ram: Vec<u32>) -> Self {
        let pages = ram.len() / 1024;
        let mut m = Machine { ram_size: (ram.len() * 4) as u32, s, ram, io, campaign: false, ll_n: 0, ll_a: 0, ll_b: 0, ll_dirty: true, dirty: vec![false; pages], cyc: 0, cmp: 0, ins: 0, exc: NOEXC, tval: 0, stall: false, att: false,
            tlb: [[T { tag: 0, add: 0 }; TLBN]; 3], ctx_f: 0, ctx_d: 0, is_pt: vec![false; pages], pt_list: vec![], interpret: W || !jit::AVAILABLE, j: Default::default(), jit: None, watch: if W { vec![0; pages * 16] } else { vec![] }, touched: vec![], inst: None };
        m.flush();
        m
    }
    pub fn flush(&mut self) {
        for t in self.tlb.iter_mut() { for e in t.iter_mut() { e.tag = 0; } }
        for p in self.pt_list.drain(..) { self.is_pt[p as usize] = false; }
        if let Some(j) = &mut self.jit { j.forget_paths(&mut self.j); }
    }
    /// Call it for every RAM page that the caller itself writes to: code translated from there is gone.
    pub fn ram_changed(&mut self, page: usize) { if let Some(j) = &mut self.jit { j.drop_page(page, &mut self.j); j.drops.remove(&(page as u32)); } }
    fn rectx(&mut self) {
        let (ms, p) = (self.s[MSTATUS], self.s[PRIV]);
        let bits = |p: u32| p | ((ms >> 18) & 3) << 1;
        let sv = self.s[SATP] >> 31 != 0;
        let dp = if ms & MPRV != 0 && p == 3 { (ms >> 11) & 3 } else { p };
        self.ctx_f = 1 << 11 | (if p == 3 || !sv { 8 } else { bits(p) }) << 4;
        self.ctx_d = 1 << 11 | (if dp == 3 || !sv { 8 } else { bits(dp) }) << 4;
        self.j.ctx = self.j.ctx & !0xff | (self.ctx_f & 0xf0) | (self.ctx_d >> 4 & 15);
    }

    pub fn run(&mut self, budget: u32) -> u32 {
        let mut n = 0u32;
        if self.s[HALT] == 0 {
            self.cyc = self.s[CYCLE] as u64 | (self.s[CYCLE + 1] as u64) << 32;
            self.cmp = self.s[MTIMECMP] as u64 | (self.s[MTIMECMP + 1] as u64) << 32;
            self.ins = self.s[INSTRET] as u64 | (self.s[INSTRET + 1] as u64) << 32;
            self.rectx();
            self.ll_n = 0; self.ll_dirty = true;
            self.update_irq();
            let tip = if self.s[FLAGS] & F_SBI != 0 { 32 } else { 128 };
            while n < budget && self.s[HALT] == 0 {
                self.s[MIP] = if self.cyc >= self.cmp { self.s[MIP] | tip } else { self.s[MIP] & !tip };
                let pend = self.s[MIP] & self.s[MIE];
                if self.s[WFI] != 0 {
                    if pend == 0 {
                        if self.s[MIE] & tip != 0 && self.cmp != u64::MAX { self.cyc = self.cmp; n += 1; continue; }
                        break;
                    }
                    self.s[WFI] = 0;
                }
                if pend != 0 && self.interrupt(pend) { self.cyc = self.cyc.wrapping_add(1); n += 1; continue; }
                // Nothing the check above looks at can change until `att` is set or the timer expires, so skip it.
                let until = if self.cyc >= self.cmp { u64::MAX } else { self.cmp };
                self.att = false;
                let mut ok = true;
                if !self.interpret && self.s[DEFECT] == 0 {
                    let left = ((budget - n) as u64).min(until - self.cyc);
                    // SAFETY: `interpret` is always set if W, so this is a Machine<false>.
                    ok = unsafe { &mut *(self as *mut Self as *mut Machine<false>) }.run_translated(left);
                    n += (left - self.j.left) as u32;
                } else { while n < budget && !self.att && self.cyc < until { ok = self.exec(); if !ok { break; } n += 1; } }
                if !ok { break; }
            }
            self.s[CYCLE] = self.cyc as u32; self.s[CYCLE + 1] = (self.cyc >> 32) as u32;
            self.s[MTIMECMP] = self.cmp as u32; self.s[MTIMECMP + 1] = (self.cmp >> 32) as u32;
            self.s[INSTRET] = self.ins as u32; self.s[INSTRET + 1] = (self.ins >> 32) as u32;
        }
        self.s[LAST_STEPS] = n; self.s[TXH] = self.io[TX_HEAD]; self.s[RXT] = self.io[RX_TAIL];
        n
    }

    /// The pending interrupts that would be taken now.
    #[inline(always)]
    fn deliverable(&self, pend: u32) -> u32 {
        let (p, ms, d) = (self.s[PRIV], self.s[MSTATUS], self.s[MIDELEG]);
        if (p < 3 || ms & MIE_ != 0) && pend & !d != 0 { pend & !d } else if p < 1 || (p == 1 && ms & SIE != 0) { pend & d } else { 0 }
    }
    /// After an instruction that set `att`: true if run() would only go on, with `until` as it was when `cmp` was the timer.
    pub fn settled(&mut self, cmp: u64) -> bool {
        self.att = self.s[HALT] != 0 || self.s[WFI] != 0 || self.cmp != cmp || self.deliverable(self.s[MIP] & self.s[MIE]) != 0;
        !self.att
    }
    pub fn timer(&self) -> u64 { self.cmp }
    #[cold]
    fn interrupt(&mut self, pend: u32) -> bool {
        let c = self.deliverable(pend);
        for i in [11, 3, 7, 9, 1, 5] { if c >> i & 1 != 0 { self.trap(1 << 31 | i, 0); return true; } }
        false
    }
    #[cold]
    fn trap(&mut self, cause: u32, tval: u32) {
        self.att = true;
        let s = &mut self.s;
        let (p, int, code) = (s[PRIV], cause >> 31 != 0, cause & 0x7fff_ffff);
        let del = p <= 1 && (if int { s[MIDELEG] } else { s[MEDELEG] }) >> (code & 31) & 1 == 1;
        let ms = s[MSTATUS];
        let tv;
        if del {
            s[SEPC] = s[PC]; s[SCAUSE] = cause; s[STVAL] = tval;
            s[MSTATUS] = (ms & !(SPIE | SIE | SPP)) | (ms & SIE) << 4 | p << 8;
            s[PRIV] = 1; tv = s[STVEC];
        } else {
            s[MEPC] = s[PC]; s[MCAUSE] = cause; s[MTVAL] = tval;
            s[MSTATUS] = (ms & !(MPIE | MIE_ | MPP)) | (ms & MIE_) << 4 | p << 11;
            s[PRIV] = 3; tv = s[MTVEC];
        }
        s[PC] = (tv & !3).wrapping_add(if tv & 1 != 0 && int { 4 * code } else { 0 });
        s[WFI] = 0;
        self.rectx();
        if int || !del { self.ll_dirty = true; }
        else if self.campaign && p == 1 && ms & SIE == 0 { self.nested_trap(); }
    }
    /// Same as nested_trap in gpu/core.wgsl: halts a machine whose trap handler faults forever.
    #[cold]
    fn nested_trap(&mut self) {
        let (mut a, mut b) = (0x811c_9dc5u32, 0x9e37_79b9u32);
        for i in (1..32).chain([PC, SEPC, SCAUSE, STVAL, SSCRATCH, MSTATUS]) {
            let x = self.s[i];
            a = (a ^ x).wrapping_mul(0x0100_0193); b = (b ^ x).wrapping_mul(0x5bd1_e995); b ^= b >> 15;
        }
        if !self.ll_dirty && a == self.ll_a && b == self.ll_b { self.s[HALT] = HALT_LOOP; return; }
        self.ll_n += 1;
        if self.ll_n & (self.ll_n - 1) == 0 { self.ll_a = a; self.ll_b = b; self.ll_dirty = false; }
    }
    #[inline(always)]
    fn raise(&mut self, c: u32, t: u32) { if self.exc == NOEXC { self.exc = c; self.tval = t; } }

    // ---- memory
    fn walk(&mut self, va: u32, acc: usize) -> u32 {
        let ms = self.s[MSTATUS];
        let mut p = self.s[PRIV];
        if acc != FETCH && ms & MPRV != 0 && p == 3 { p = (ms >> 11) & 3; }
        let satp = self.s[SATP];
        if p == 3 || satp >> 31 == 0 { return va; }
        let mut ppn = satp & 0x3f_ffff;
        let mut level = 1;
        let mut pte;
        loop {
            if ppn >= 0x10_0000 { self.raise(AF[acc], va); return 0; }
            let pa = (ppn << 12) + ((va >> (if level == 1 { 22 } else { 12 }) & 0x3ff) << 2);
            let off = pa.wrapping_sub(M_RAM);
            if off >= self.ram_size { self.raise(AF[acc], va); return 0; }
            let pg = (off >> 12) as usize;
            if !self.is_pt[pg] { self.is_pt[pg] = true; self.pt_list.push(pg as u32); for e in self.tlb[STORE].iter_mut() { e.tag = 0; } }
            pte = self.ram[(off >> 2) as usize];
            if pte & 1 == 0 || pte & 6 == 4 { self.raise(PF[acc], va); return 0; }
            if pte & 0xa != 0 { break; }
            if level == 0 { self.raise(PF[acc], va); return 0; }
            if pte & 0xd0 != 0 { self.raise(PF[acc], va); return 0; }  // D, A, U are reserved in a pointer
            ppn = pte >> 10; level = 0;
        }
        let bad = if pte & 0x10 != 0 { p == 1 && (acc == FETCH || ms & SUM == 0) } else { p == 0 };
        let ok = match acc { FETCH => pte & 8 != 0, LOAD => pte & 2 != 0 || (ms & MXR != 0 && pte & 8 != 0), _ => pte & 4 != 0 };
        if bad || !ok || pte & 0x40 == 0 || (acc == STORE && pte & 0x80 == 0) { self.raise(PF[acc], va); return 0; }
        let l = pte >> 10;
        if level == 1 && l & 0x3ff != 0 { self.raise(PF[acc], va); return 0; }
        if l >= 0x10_0000 { self.raise(AF[acc], va); return 0; }
        if level == 1 { (l >> 10) << 22 | (va & 0x3f_ffff) } else { l << 12 | (va & 0xfff) }
    }
    #[inline(always)]
    fn touch(&mut self, o: u32, overwrite: bool) { if W { let w = o >> 2; if self.watch[(w >> 6) as usize] >> (w & 63) & 1 != 0 { self.touched.push((w, overwrite)); } } }
    /// Pages that page-table entries were read from so far.
    pub fn table_pages(&self) -> &[u32] { &self.pt_list }
    #[inline(always)]
    fn rw(&self, o: u32) -> u32 {
        debug_assert!(o < self.ram_size);
        // SAFETY: `o` comes from xlate(), which returns only offsets below ram_size (checked in xlate_slow before a
        // TLB entry is filled; ram_size is a whole number of pages and never changes).
        unsafe { *self.ram.get_unchecked((o >> 2) as usize) }
    }
    /// RAM byte offset of `va` if it is in RAM; otherwise None with `pa` for a device (or an exception raised).
    #[inline(always)]
    pub fn xlate(&mut self, va: u32, acc: usize) -> Result<u32, u32> {
        let tag = va & !0xfff | if acc == FETCH { self.ctx_f } else { self.ctx_d };
        let e = self.tlb[acc][(va >> 12) as usize & (TLBN - 1)];
        if e.tag == tag { return Ok(va.wrapping_add(e.add)); }
        self.xlate_slow(va, acc, tag)
    }
    #[cold]
    #[inline(never)]
    fn xlate_slow(&mut self, va: u32, acc: usize, tag: u32) -> Result<u32, u32> {
        let pa = self.walk(va, acc);
        if self.exc != NOEXC { return Err(0); }
        let off = pa.wrapping_sub(M_RAM);
        if off >= self.ram_size { return Err(pa); }
        let pg = (off >> 12) as usize;
        if acc == STORE {
            self.dirty[pg] = true;
            // A page table entry that was not valid is in no TLB: filling it needs no flush. The page stays out of the store TLB.
            if self.is_pt[pg] { if self.ram[(off >> 2) as usize] & 1 == 0 { return Ok(off); } self.flush(); }
            // Stores to translated code and to the word that halts the machine always come through here.
            let code = match &mut self.jit { Some(j) => j.store(off, &mut self.j), None => false };
            if code || (self.s[TOHOST] != 0 && self.s[TOHOST].wrapping_sub(M_RAM) >> 12 == pg as u32) { return Ok(off); }
        }
        self.tlb[acc][(va >> 12) as usize & (TLBN - 1)] = T { tag, add: off.wrapping_sub(va) };
        Ok(off)
    }
    #[inline(always)]
    fn load(&mut self, va: u32, size: u32) -> u32 {
        if va & (size - 1) != 0 {
            let mut v = 0;
            for i in 0..size { let b = self.load1(va.wrapping_add(i)); if self.exc != NOEXC { return 0; } v |= b << (8 * i); }
            return v;
        }
        match self.xlate(va, LOAD) {
            Ok(o) => { self.touch(o, false); let w = self.rw(o); match size { 4 => w, 2 => w >> ((o & 3) * 8) & 0xffff, _ => w >> ((o & 3) * 8) & 0xff } }
            Err(pa) => { if self.exc != NOEXC { return 0; } match self.mmio_read(pa) { Some(v) => v, None => { self.raise(5, va); 0 } } }
        }
    }
    #[inline(never)]
    fn load1(&mut self, va: u32) -> u32 { self.load(va, 1) }
    #[inline(always)]
    fn store(&mut self, va: u32, size: u32, v: u32) {
        if va & (size - 1) != 0 { for i in 0..size { if self.exc != NOEXC { return; } self.store1(va.wrapping_add(i), v >> (8 * i)); } return; }
        match self.xlate(va, STORE) {
            Ok(o) => {
                self.touch(o, size == 4);
                let w = if size == 4 { v } else {
                    let sh = (o & 3) * 8; let m = (if size == 1 { 0xff } else { 0xffff }) << sh;
                    (self.rw(o) & !m) | (v << sh & m)
                };
                debug_assert!(o < self.ram_size);
                if self.rw(o) != w { self.ll_dirty = true; }
                // SAFETY: as in rw().
                unsafe { *self.ram.get_unchecked_mut((o >> 2) as usize) = w; }
                if o.wrapping_add(M_RAM) == self.s[TOHOST] && v != 0 { self.s[HALT] = v; self.att = true; }
            }
            Err(pa) => { if self.exc == NOEXC && !self.mmio_write(pa, v) { self.raise(7, va); } }
        }
    }
    #[inline(never)]
    fn store1(&mut self, va: u32, v: u32) { self.store(va, 1, v) }

    // ---- devices
    fn rx_avail(&self) -> bool { self.io[RX_HEAD] != self.io[RX_TAIL] }
    fn tx_space(&self) -> u32 { TX_BYTES.wrapping_sub(self.io[TX_HEAD].wrapping_sub(self.io[TX_TAIL])) }
    fn rx_pop(&mut self) -> Option<u32> {
        if !self.rx_avail() { return None; }
        let t = self.io[RX_TAIL] & (RX_BYTES - 1);
        let b = self.io[DATA + (TX_BYTES / 4 + (t >> 2)) as usize] >> ((t & 3) * 8) & 0xff;
        self.io[RX_TAIL] = self.io[RX_TAIL].wrapping_add(1);
        Some(b)
    }
    fn tx_push(&mut self, b: u32) {
        let h = self.io[TX_HEAD] & (TX_BYTES - 1); let i = DATA + (h >> 2) as usize; let sh = (h & 3) * 8;
        self.io[i] = (self.io[i] & !(0xff << sh)) | (b & 0xff) << sh;
        self.io[TX_HEAD] = self.io[TX_HEAD].wrapping_add(1);
    }
    fn uart_line(&self) -> bool { let i = self.s[UART_IER]; (i & 1 != 0 && self.rx_avail()) || (i & 2 != 0 && self.tx_space() as i32 > 0) }
    fn update_irq(&mut self) {
        let pend = self.uart_line() && self.s[PLIC_CLAIMED] == 0;
        let pr = self.s[PLIC_PRIO];
        let m = pend && self.s[PLIC_EN0] >> UART_IRQ & 1 == 1 && pr > self.s[PLIC_TH0];
        let sv = pend && self.s[PLIC_EN1] >> UART_IRQ & 1 == 1 && pr > self.s[PLIC_TH1];
        self.s[MIP] = (self.s[MIP] & !(1 << 11 | 1 << 9)) | (m as u32) << 11 | (sv as u32) << 9 | self.s[EXTRA] & 1 << 9;
    }
    #[cold]
    #[inline(never)]
    fn mmio_read(&mut self, pa: u32) -> Option<u32> {
        self.att = true; self.ll_dirty = true;
        let mut o = pa.wrapping_sub(M_UART);
        if o < 0x100 {
            let dlab = self.s[UART_LCR] & 0x80 != 0;
            let v = match o & 7 {
                0 => if dlab { self.s[UART_DLL] } else { self.rx_pop().unwrap_or(0) },
                1 => if dlab { self.s[UART_DLM] } else { self.s[UART_IER] },
                2 => { let i = self.s[UART_IER]; (if i & 1 != 0 && self.rx_avail() { 4 } else if i & 2 != 0 && self.tx_space() as i32 > 0 { 2 } else { 1 }) | if self.s[UART_FCR] & 1 != 0 { 0xc0 } else { 0 } }
                3 => self.s[UART_LCR], 4 => self.s[UART_MCR],
                5 => self.rx_avail() as u32 | if self.tx_space() as i32 > 0 { 0x60 } else { 0 },
                6 => 0xb0, _ => self.s[UART_SCR],
            };
            self.update_irq();
            return Some(v);
        }
        o = pa.wrapping_sub(M_CLINT);
        if o < 0x1_0000 {
            return Some(match o { 0 => self.s[MIP] >> 3 & 1, 0x4000 => self.cmp as u32, 0x4004 => (self.cmp >> 32) as u32, 0xbff8 => self.cyc as u32, 0xbffc => (self.cyc >> 32) as u32, _ => 0 });
        }
        o = pa.wrapping_sub(M_PLIC);
        if o < 0x400_0000 {
            return Some(match o {
                0x28 => self.s[PLIC_PRIO],
                0x1000 => if self.uart_line() && self.s[PLIC_CLAIMED] == 0 { 1 << UART_IRQ } else { 0 },
                0x2000 => self.s[PLIC_EN0], 0x2080 => self.s[PLIC_EN1], 0x20_0000 => self.s[PLIC_TH0], 0x20_1000 => self.s[PLIC_TH1],
                0x20_0004 | 0x20_1004 => {
                    let en = if o == 0x20_0004 { self.s[PLIC_EN0] } else { self.s[PLIC_EN1] };
                    let mut id = 0;
                    if self.uart_line() && self.s[PLIC_CLAIMED] == 0 && en >> UART_IRQ & 1 != 0 && self.s[PLIC_PRIO] > 0 { id = UART_IRQ; self.s[PLIC_CLAIMED] = 1; }
                    self.update_irq();
                    id
                }
                _ => 0,
            });
        }
        None
    }
    #[cold]
    #[inline(never)]
    fn mmio_write(&mut self, pa: u32, v: u32) -> bool {
        self.att = true; self.ll_dirty = true;
        let mut o = pa.wrapping_sub(M_UART);
        if o < 0x100 {
            let dlab = self.s[UART_LCR] & 0x80 != 0;
            let v = v & 0xff;
            match o & 7 {
                0 => if dlab { self.s[UART_DLL] = v } else if self.tx_space() == 0 { self.stall = true; return true; } else { self.tx_push(v) },
                1 => if dlab { self.s[UART_DLM] = v } else { self.s[UART_IER] = v & 15 },
                2 => self.s[UART_FCR] = v & 1, 3 => self.s[UART_LCR] = v, 4 => self.s[UART_MCR] = v & 0x1f, 7 => self.s[UART_SCR] = v, _ => {}
            }
            self.update_irq();
            return true;
        }
        o = pa.wrapping_sub(M_CLINT);
        if o < 0x1_0000 {
            match o {
                0 => self.s[MIP] = (self.s[MIP] & !8) | (v & 1) << 3,
                0x4000 => self.cmp = (self.cmp & !0xffff_ffff) | v as u64,
                0x4004 => self.cmp = (self.cmp & 0xffff_ffff) | (v as u64) << 32,
                0xbff8 => { self.cyc = (self.cyc & !0xffff_ffff) | v as u64; self.j.clock = true }
                0xbffc => { self.cyc = (self.cyc & 0xffff_ffff) | (v as u64) << 32; self.j.clock = true }
                _ => {}
            }
            return true;
        }
        o = pa.wrapping_sub(M_PLIC);
        if o < 0x400_0000 {
            match o {
                0x28 => self.s[PLIC_PRIO] = v & 7, 0x2000 => self.s[PLIC_EN0] = v & 1 << UART_IRQ, 0x2080 => self.s[PLIC_EN1] = v & 1 << UART_IRQ,
                0x20_0000 => self.s[PLIC_TH0] = v & 7, 0x20_1000 => self.s[PLIC_TH1] = v & 7,
                0x20_0004 | 0x20_1004 if v == UART_IRQ => self.s[PLIC_CLAIMED] = 0, _ => {}
            }
            self.update_irq();
            return true;
        }
        false
    }

    // ---- SBI
    #[cold]
    fn sbi(&mut self) -> bool {
        self.att = true; self.ll_dirty = true;
        let (eid, fid, a0, a1) = (self.s[17], self.s[16], self.s[10], self.s[11]);
        let bad = (-2i32) as u32;
        let (mut err, mut val) = (0u32, 0u32);
        if eid < 0x10 {
            match eid {
                0 => self.cmp = a0 as u64 | (a1 as u64) << 32,
                1 => { if self.tx_space() == 0 { return false; } self.tx_push(a0) }
                2 => { err = self.rx_pop().unwrap_or(u32::MAX); self.update_irq() }
                8 => self.s[HALT] = HALT_SHUTDOWN,
                5 | 6 | 7 => {}
                _ => err = bad,
            }
            self.s[10] = err;
            return true;
        }
        match eid {
            0x10 => match fid {
                0 => val = 0x0200_0000, 1 => val = 0x5742, 2 => val = 1,
                3 => val = matches!(a0, 0x5449_4d45 | 0x73_5049 | 0x5246_4e43 | 0x5352_5354 | 1 | 2 | 8) as u32,
                4 | 5 | 6 => {} _ => err = bad,
            },
            0x5449_4d45 => if fid == 0 { self.cmp = a0 as u64 | (a1 as u64) << 32 } else { err = bad },
            0x73_5049 | 0x5246_4e43 => {}
            0x5352_5354 => if fid == 0 { self.s[HALT] = HALT_SHUTDOWN } else { err = bad },
            _ => err = bad,
        }
        self.s[10] = err; self.s[11] = val;
        true
    }

    // ---- CSRs
    fn counter_ok(&mut self, csr: u32) -> bool {
        self.ll_dirty = true;
        let (p, b) = (self.s[PRIV], 1 << (csr & 31));
        !(p < 3 && self.s[MCOUNTEREN] & b == 0 || p < 1 && self.s[SCOUNTEREN] & b == 0)
    }
    fn csr_read(&mut self, csr: u32) -> u32 {
        let s = &self.s;
        match csr {
            0x100 => return s[MSTATUS] & SSTATUS_W, 0x104 => return s[MIE] & s[MIDELEG], 0x105 => return s[STVEC], 0x106 => return s[SCOUNTEREN],
            0x10a => return s[EXTRA] >> 1 & 1, 0x140 => return s[SSCRATCH], 0x141 => return s[SEPC], 0x142 => return s[SCAUSE], 0x143 => return s[STVAL], 0x144 => return s[MIP] & s[MIDELEG],
            0x180 => if !(s[PRIV] == 1 && s[MSTATUS] & TVM != 0) { return s[SATP] },
            0x300 => return s[MSTATUS], 0x301 => return if s[FLAGS] & F_RVC != 0 { MISA | 4 } else { MISA }, 0x302 => return s[MEDELEG], 0x303 => return s[MIDELEG], 0x304 => return s[MIE], 0x305 => return s[MTVEC],
            0x306 => return s[MCOUNTEREN], 0x30a => return s[EXTRA] & 1, 0x310 | 0x31a => return 0, 0x340 => return s[MSCRATCH], 0x341 => return s[MEPC], 0x342 => return s[MCAUSE], 0x343 => return s[MTVAL],
            0x344 => return s[MIP], 0x3a0 => return s[PMPCFG0], 0x3b0 => return s[PMPADDR0],
            0xb00 => return self.cyc as u32, 0xb02 => return self.ins as u32, 0xb80 => return (self.cyc >> 32) as u32, 0xb82 => return (self.ins >> 32) as u32,
            _ => {}
        }
        match csr {
            0xc00 | 0xc01 => if self.counter_ok(csr) { return self.cyc as u32 },
            0xc02 => if self.counter_ok(csr) { return self.ins as u32 },
            0xc80 | 0xc81 => if self.counter_ok(csr) { return (self.cyc >> 32) as u32 },
            0xc82 => if self.counter_ok(csr) { return (self.ins >> 32) as u32 },
            0x3a1..=0x3a3 | 0x3b1..=0x3bf | 0x7a0..=0x7a3 | 0x320..=0x33f | 0xb03..=0xb1f | 0xb83..=0xb9f | 0xf11..=0xf15 => return 0,
            0xc03..=0xc1f | 0xc83..=0xc9f => if self.counter_ok(csr) { return 0 },
            _ => {}
        }
        self.raise(2, 0);
        0
    }
    fn csr_write(&mut self, csr: u32, v: u32) -> bool {
        self.att = true;
        if csr < 0x140 || csr > 0x143 { self.ll_dirty = true; }
        let lo = |o: u64| (o & !0xffff_ffff) | v as u64;
        let hi = |o: u64| (o & 0xffff_ffff) | (v as u64) << 32;
        let s = &mut self.s;
        match csr {
            0x100 => { s[MSTATUS] = (s[MSTATUS] & !SSTATUS_W) | (v & SSTATUS_W); self.rectx() }
            0x104 => s[MIE] = (s[MIE] & !s[MIDELEG]) | (v & s[MIDELEG]), 0x105 => s[STVEC] = v & !2, 0x106 => s[SCOUNTEREN] = v,
            0x10a => s[EXTRA] = s[EXTRA] & !2 | (v & 1) << 1, 0x30a => s[EXTRA] = s[EXTRA] & !1 | v & 1,
            0x140 => s[SSCRATCH] = v, 0x141 => s[SEPC] = v & if s[FLAGS] & F_RVC != 0 { !1 } else { !3 }, 0x142 => s[SCAUSE] = v, 0x143 => s[STVAL] = v,
            0x144 => s[MIP] = (s[MIP] & !(s[MIDELEG] & 2)) | (v & s[MIDELEG] & 2),
            0x180 => { let v = v & 0x803f_ffff; if v != s[SATP] { s[SATP] = v; self.flush(); self.rectx() } }
            0x300 => { let mut w = MSTATUS_W; if v >> 11 & 3 == 2 { w &= !MPP; } s[MSTATUS] = (s[MSTATUS] & !w) | (v & w); self.rectx() }
            0x302 => s[MEDELEG] = v & 0xb3ff, 0x303 => s[MIDELEG] = v & 0x222, 0x304 => s[MIE] = v & 0xaaa, 0x305 => s[MTVEC] = v & !2, 0x306 => s[MCOUNTEREN] = v,
            0x340 => s[MSCRATCH] = v, 0x341 => s[MEPC] = v & if s[FLAGS] & F_RVC != 0 { !1 } else { !3 }, 0x342 => s[MCAUSE] = v, 0x343 => s[MTVAL] = v,
            0x344 => { let m = if s[FLAGS] & F_SBI != 0 { 2 } else { 0x22 }; s[MIP] = (s[MIP] & !m) | (v & m); s[EXTRA] = s[EXTRA] & !0x200 | v & 0x200; self.update_irq() }
            0x3a0 => s[PMPCFG0] = v, 0x3b0 => s[PMPADDR0] = v,
            0xb00 => { self.cyc = lo(self.cyc); self.j.clock = true } 0xb80 => { self.cyc = hi(self.cyc); self.j.clock = true }
            0xb02 => { self.ins = lo(self.ins); return true } 0xb82 => { self.ins = hi(self.ins); return true }
            _ => {}
        }
        false
    }

    // ---- execute
    /// Steps done by translated code since the last call: `left` counts down.
    pub fn sync(&mut self, left: u64) {
        let d = self.j.left - left;
        self.cyc = self.cyc.wrapping_add(d); self.ins = self.ins.wrapping_add(d); self.j.left = left;
    }
    #[inline(always)]
    pub fn exec(&mut self) -> bool {
        let pc = self.s[PC];
        self.exc = NOEXC;
        let mut inst = match self.xlate(pc, FETCH) {
            Ok(o) => { self.touch(o, false); self.rw(o) }
            Err(_) => { self.raise(1, pc); self.trap(self.exc, self.tval); self.cyc = self.cyc.wrapping_add(1); return true; }
        };
        let (mut size, mut unaligned) = (4, 3);     // unaligned: address bits that must be 0 in a jump target
        if self.s[FLAGS] & F_RVC != 0 {
            unaligned = 1;
            if pc & 2 != 0 { inst >>= 16; }
            if inst & 3 != 3 {
                size = 2;
                let h = inst & 0xffff;
                inst = expand(h);
                if inst == 0 { self.raise(2, h); }
            } else if pc & 2 != 0 {                 // the other half: maybe on the next page
                match self.xlate(pc.wrapping_add(2), FETCH) {
                    Ok(o) => { self.touch(o, false); inst |= self.rw(o) << 16; }
                    Err(_) => { self.raise(1, pc.wrapping_add(2)); self.trap(self.exc, self.tval); self.cyc = self.cyc.wrapping_add(1); return true; }
                }
            }
        }
        if W { self.inst = Some(inst); }
        let rd = (inst >> 7 & 31) as usize; let f3 = inst >> 12 & 7; let rs1 = (inst >> 15 & 31) as usize; let rs2 = (inst >> 20 & 31) as usize;
        let (a, b) = (self.s[rs1], self.s[rs2]);
        let mut npc = pc.wrapping_add(size);
        let mut v = 0u32; let mut wr = true; let mut insw = false;
        match inst & 0x7f {
            0x37 => v = inst & 0xffff_f000,
            0x17 => v = pc.wrapping_add(inst & 0xffff_f000),
            0x6f => {
                let imm = ((inst as i32 >> 11) as u32 & 0xfff0_0000) | (inst & 0xff000) | (inst >> 9 & 0x800) | (inst >> 20 & 0x7fe);
                let t = pc.wrapping_add(imm);
                if t & unaligned != 0 { self.raise(0, t) } else { v = npc; npc = t; }
            }
            0x67 => if f3 != 0 { self.raise(2, inst) } else {
                let t = a.wrapping_add((inst as i32 >> 20) as u32) & !1;
                if t & unaligned != 0 { self.raise(0, t) } else { v = npc; npc = t; }
            },
            0x63 => {
                wr = false;
                let take = match f3 { 0 => a == b, 1 => a != b, 4 => (a as i32) < b as i32, 5 => a as i32 >= b as i32, 6 => a < b, 7 => a >= b, _ => { self.raise(2, inst); false } };
                if take {
                    let imm = ((inst as i32 >> 19) as u32 & 0xffff_f000) | (inst << 4 & 0x800) | (inst >> 20 & 0x7e0) | (inst >> 7 & 0x1e);
                    let t = pc.wrapping_add(imm);
                    if t & unaligned != 0 { self.raise(0, t) } else { npc = t; }
                }
            }
            0x03 => {
                let ad = a.wrapping_add((inst as i32 >> 20) as u32);
                match f3 {
                    0 => v = self.load(ad, 1) as i8 as i32 as u32, 1 => v = self.load(ad, 2) as i16 as i32 as u32, 2 => v = self.load(ad, 4),
                    4 => v = self.load(ad, 1), 5 => v = self.load(ad, 2), _ => self.raise(2, inst),
                }
            }
            0x23 => {
                wr = false;
                let ad = a.wrapping_add((inst as i32 >> 20) as u32 & !31 | rd as u32);
                match f3 { 0 => self.store(ad, 1, b), 1 => self.store(ad, 2, b), 2 => self.store(ad, 4, b), _ => self.raise(2, inst) }
                if self.stall { self.stall = false; return false; }
            }
            0x13 => {
                let imm = (inst as i32 >> 20) as u32; let f7 = inst >> 25;
                match f3 {
                    0 => v = a.wrapping_add(imm), 2 => v = ((a as i32) < imm as i32) as u32, 3 => v = (a < imm) as u32, 4 => v = a ^ imm, 6 => v = a | imm, 7 => v = a & imm,
                    1 => if f7 != 0 { self.raise(2, inst) } else { v = a << rs2 },
                    _ => match f7 { 0 => v = a >> rs2, 0x20 => v = (a as i32 >> rs2) as u32, _ => self.raise(2, inst) },
                }
            }
            0x33 => match (inst >> 25, f3) {
                (0, 0) => v = a.wrapping_add(b), (0, 1) => v = a << (b & 31), (0, 2) => v = ((a as i32) < b as i32) as u32, (0, 3) => v = (a < b) as u32,
                (0, 4) => v = a ^ b, (0, 5) => v = a >> (b & 31), (0, 6) => v = a | b, (0, 7) => v = a & b,
                (0x20, 0) => v = a.wrapping_sub(b), (0x20, 5) => v = (a as i32 >> (b & 31)) as u32,
                (1, 0) => v = a.wrapping_mul(b), (1, 1) => v = ((a as i32 as i64 * b as i32 as i64) >> 32) as u32,
                (1, 2) => v = ((a as i32 as i64).wrapping_mul(b as i64) >> 32) as u32, (1, 3) => v = ((a as u64 * b as u64) >> 32) as u32,
                (1, 4) => v = if b == 0 { u32::MAX } else { (a as i32).wrapping_div(b as i32) as u32 },
                (1, 5) => v = if b == 0 { u32::MAX } else { a / b },
                (1, 6) => v = if b == 0 { a } else { (a as i32).wrapping_rem(b as i32) as u32 },
                (1, 7) => v = if b == 0 { a } else { a % b },
                _ => self.raise(2, inst),
            },
            0x0f => { wr = false; if f3 > 1 { self.raise(2, inst) } }
            0x73 => match self.system(inst, a, rs1, rd, f3, pc, &mut npc) { None => return false, Some((x, w, i)) => { v = x; wr = w; insw = i; } },
            0x2f => v = self.amo(inst, a, b, rs2, f3),
            _ => self.raise(2, inst),
        }
        if self.exc != NOEXC { self.trap(self.exc, self.tval); self.cyc = self.cyc.wrapping_add(1); return true; }
        if self.s[DEFECT] != 0 && inst & 0x5f == 0x13 && (self.s[DEFECT_SATP] == 0 || self.s[PRIV] == 0 && self.s[SATP] == self.s[DEFECT_SATP]) {
            v = defective(self.s[DEFECT], inst, a, if inst & 0x20 != 0 { b } else { (inst as i32 >> 20) as u32 }, v);
        }
        if wr && rd != 0 { self.s[rd] = v; }
        self.s[PC] = npc;
        if !insw { self.ins = self.ins.wrapping_add(1); }
        self.cyc = self.cyc.wrapping_add(1);
        true
    }
    #[inline(never)]
    fn system(&mut self, inst: u32, a: u32, rs1: usize, rd: usize, f3: u32, pc: u32, npc: &mut u32) -> Option<(u32, bool, bool)> {
        let p = self.s[PRIV];
        let ms = self.s[MSTATUS];
        let no = Some((0, false, false));
        if f3 == 0 {
            self.att = true;
            match inst {
                0x73 => if p == 1 && self.s[FLAGS] & F_SBI != 0 { if !self.sbi() { return None; } } else { self.raise(8 + p, 0) },
                0x0010_0073 => self.raise(3, pc),
                0x3020_0073 => if p < 3 { self.raise(2, inst) } else {
                    let mpp = ms >> 11 & 3;
                    let mut n = (ms & !(MIE_ | MPP)) | (ms & MPIE) >> 4 | MPIE;
                    if mpp != 3 { n &= !MPRV; }
                    self.s[MSTATUS] = n; self.s[PRIV] = mpp; *npc = self.s[MEPC]; self.ll_dirty = true; self.rectx();
                },
                0x1020_0073 => if p < 1 || (p == 1 && ms & TSR != 0) { self.raise(2, inst) } else {
                    self.s[MSTATUS] = (ms & !(SIE | SPP | MPRV)) | (ms & SPIE) >> 4 | SPIE;
                    self.s[PRIV] = ms >> 8 & 1; *npc = self.s[SEPC]; self.ll_dirty = true; self.rectx();
                },
                0x1050_0073 => if p == 0 || (p == 1 && ms & TW != 0) { self.raise(2, inst) } else { self.s[WFI] = 1 },
                _ => if inst >> 25 == 9 && rd == 0 { if p == 0 || (p == 1 && ms & TVM != 0) { self.raise(2, inst) } } else { self.raise(2, inst) },
            }
            return no;
        }
        if f3 == 4 { self.raise(2, inst); return no; }
        let (csr, kind, src) = (inst >> 20, f3 & 3, if f3 & 4 != 0 { rs1 as u32 } else { a });
        let write = kind == 1 || rs1 != 0;
        if csr >> 8 & 3 > p || (write && csr >> 10 == 3) { self.raise(2, inst); return no; }
        let old = self.csr_read(csr);
        if self.exc != NOEXC { self.tval = inst; return no; }
        let mut i = false;
        // mip.SEIP reads as software | device, but only the software bit is modified
        let base = if csr == 0x344 { old & !0x200 | self.s[EXTRA] & 0x200 } else { old };
        if write { i = self.csr_write(csr, match kind { 1 => src, 2 => base | src, _ => base & !src }); }
        Some((old, true, i))
    }
    #[inline(never)]
    fn amo(&mut self, inst: u32, a: u32, b: u32, rs2: usize, f3: u32) -> u32 {
        let f5 = inst >> 27;
        if f3 != 2 { self.raise(2, inst); return 0; }
        if f5 == 2 {
            if rs2 != 0 { self.raise(2, inst); return 0; }
            if a & 3 != 0 { self.raise(4, a); return 0; }
            return match self.xlate(a, LOAD) {
                Ok(o) => { self.touch(o, false); self.s[RES_ADDR] = o + M_RAM; self.s[RES_VALID] = 1; self.ram[(o >> 2) as usize] }
                Err(_) => { self.raise(5, a); 0 }
            };
        }
        if !matches!(f5, 3 | 1 | 0 | 4 | 0xc | 8 | 0x10 | 0x14 | 0x18 | 0x1c) { self.raise(2, inst); return 0; }
        if a & 3 != 0 { self.raise(6, a); return 0; }
        let o = match self.xlate(a, STORE) { Ok(o) => o, Err(_) => { self.raise(7, a); return 0; } };
        let i = (o >> 2) as usize;
        self.touch(o, false);
        let m = self.ram[i];
        if f5 == 3 {
            let ok = self.s[RES_VALID] == 1 && self.s[RES_ADDR] == o + M_RAM;
            if ok { self.ll_dirty = true; self.ram[i] = b; }
            self.s[RES_VALID] = 0;
            return !ok as u32;
        }
        let n = match f5 {
            1 => b, 0 => m.wrapping_add(b), 4 => m ^ b, 0xc => m & b, 8 => m | b,
            0x10 => (m as i32).min(b as i32) as u32, 0x14 => (m as i32).max(b as i32) as u32, 0x18 => m.min(b), _ => m.max(b),
        };
        if n != m { self.ll_dirty = true; self.ram[i] = n; }
        m
    }
}
