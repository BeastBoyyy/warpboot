//! Translates guest code to x86-64 while it runs. The result is exactly the interpreter's, step for step: a translated block does
//! only what cannot fail or wait (arithmetic, branches, RAM accesses that hit the software TLB) and calls Machine::exec for the rest.
//!
//! A block has one entry and many exits and stays in one page. It is found by guest address, physical page and translation context, so
//! the address checks of the fetch are done when it is looked up. `Path` caches lookups; a new Link::ctx forgets all of them.
//! A store to a word that code was translated from drops the blocks of that page (Jit::store, from Machine::xlate_slow).
//!
//! In a block: rbx = Machine::s, r12 = RAM, r15 = steps left. Guest registers live in HOST registers and go back to memory at exits.
use crate::machine::*;
use std::collections::HashMap;
use std::mem::offset_of;

pub const AVAILABLE: bool = cfg!(target_arch = "x86_64");
const CODE: usize = 32 << 20;    // bytes of translated code per machine; when full, everything is dropped
const COLD: usize = 12 << 20;    // the part of it from here on is for what rarely runs
const PATHS: usize = 4096;
const MAX: u32 = 64;             // guest instructions per block
const HOT: u32 = 12;             // a block is translated when it is reached for the 12th time; until then it is interpreted

/// What translated code and the machine share.
#[repr(C)]
pub struct Link { pub left: u64, out: u64, ram: *mut u32, paths: *mut Path, pub ctx: u32, link: u32, stalled: bool, pub clock: bool }  // clock: the guest set its cycle counter
impl Default for Link { fn default() -> Self { Link { left: 0, out: 0, ram: std::ptr::null_mut(), paths: std::ptr::null_mut(), ctx: 256, link: 0, stalled: false, clock: false } } }
unsafe impl Send for Link {}
#[repr(C)]
#[derive(Clone, Copy)]
struct Path { pc: u32, ctx: u32, code: *const u8 }

type M = Machine<false>;
/// Offset of a field from rbx.
macro_rules! at { ($($f:tt)+) => { (offset_of!(M, $($f)+) as i32 - offset_of!(M, s) as i32) } }
const fn reg(g: u32) -> i32 { g as i32 * 4 }

pub struct Jit { code: *mut u8, pos: usize, cold: usize,  // where the next block and its rare parts go
    first: usize, start: usize, miss: usize, leave: usize, blocks: HashMap<u64, u32, Hash>, pages: HashMap<u32, Page, Hash>, paths: Vec<Path>, seen: Vec<u32>,
    /// How often a page lost its blocks to a store. Each time doubles HOT there, so code that keeps changing costs little.
    pub drops: HashMap<u32, u32, Hash> }
/// The keys are addresses; one multiplication spreads them well enough.
#[derive(Default, Clone, Copy)]
pub struct Hash(u64);
impl std::hash::BuildHasher for Hash { type Hasher = Hash; fn build_hasher(&self) -> Hash { Hash(0) } }
impl std::hash::Hasher for Hash {
    fn finish(&self) -> u64 { self.0 }
    fn write(&mut self, _: &[u8]) { unreachable!() }
    fn write_u32(&mut self, x: u32) { self.write_u64(x as u64) }
    fn write_u64(&mut self, x: u64) { let h = x.wrapping_mul(0x9e37_79b9_7f4a_7c15); self.0 = h ^ h >> 32; }
}
#[derive(Default)]
struct Page { keys: Vec<u64>, words: [u64; 16] }
// SAFETY: the code buffer belongs to this Jit alone.
unsafe impl Send for Jit {}
impl Drop for Jit { fn drop(&mut self) { unsafe { memory::free(self.code, CODE) } } }

const RAX: u8 = 0; const RCX: u8 = 1; const RDX: u8 = 2; const RBX: u8 = 3; const R12: u8 = 12; const R15: u8 = 15;
const HOST: [u8; 9] = [6, 7, 8, 9, 10, 11, 13, 14, 5];
const NONE: u8 = 255;
#[derive(Clone, Copy)]
struct Regs { of: [u8; 32], guest: [u8; 9], used: [u32; 9], dirty: u32, clock: u32 }  // of: guest -> index in HOST
/// Code that is rarely reached goes behind the block.
enum Cold { Slow { from: usize, back: usize, regs: Regs, pc: u32, next: u32, k: u32 }, Exit { from: usize, regs: Regs, to: u32, k: u32 } }

/// `next` of an instruction that always jumps: no jump goes there.
const NOWHERE: u32 = 1;

/// The instruction at `pc` (RAM offset `off` is on its page) and its length. 0 if it is illegal or half on the next page.
fn decode(ram: &[u32], off: u32, pc: u32, rvc: bool) -> (u32, u32) {
    let at = ((off & !0xfff) >> 2 | pc >> 2 & 1023) as usize;
    let i = ram[at];
    if !rvc { return (i, 4); }
    let i = if pc & 2 != 0 { i >> 16 } else { i };
    if i & 3 != 3 { return (expand(i & 0xffff), 2); }
    if pc & 2 == 0 { (i, 4) } else if pc >> 2 & 1023 == 1023 { (0, 4) } else { (i | ram[at + 1] << 16, 4) }
}

fn key(pc: u32, page: u32, ctx: u32) -> u64 { (pc as u64) << 32 | (page as u64) << 8 | (ctx & 0xff) as u64 }

/// One guest instruction outside of translated code's reach. Returns 0 to go on in the block (at `next`), 2 to go on at the new pc, 1 to leave.
extern "sysv64" fn slow(m: *mut M, left: u64, next: u32) -> u32 {
    // SAFETY: called from a block that Machine::run_translated entered with this machine; nothing else uses it meanwhile.
    let m = unsafe { &mut *m };
    m.sync(left);
    let (ctx, cmp) = (m.j.ctx, m.timer());
    if !m.exec() { m.j.stalled = true; return 1; }
    m.j.left -= 1;
    if m.att && !m.j.clock { m.settled(cmp); }
    if m.att { 1 } else if m.s[PC] != next || m.j.ctx != ctx { 2 } else { 0 }
}

impl M {
    /// Runs up to `left` steps (Link::left counts them down) or until `att`. False: the console is full, as in exec().
    pub fn run_translated(&mut self, left: u64) -> bool {
        self.j.left = left;
        if self.jit.is_none() { self.jit = Some(Box::new(Jit::new())); }
        self.j.ram = self.ram.as_mut_ptr();
        self.j.paths = self.jit.as_mut().unwrap().paths.as_mut_ptr();
        let mut link = 0;
        self.j.clock = false;
        while self.j.left > 0 && !self.att {
            let Some(b) = self.block(link) else {
                // Cold code, up to the next jump.
                link = 0;
                loop {
                    let pc = self.s[PC];
                    if !self.exec() { return false; }
                    self.j.left -= 1;
                    if self.s[PC].wrapping_sub(pc) > 4 || self.j.left == 0 || self.att { break; }
                }
                continue
            };
            link = 0;
            let (code, start, before) = { let j = self.jit.as_ref().unwrap(); (j.code, j.start, self.j.left) };
            self.j.link = 0;
            // SAFETY: `start` and the block are code made by Jit for this very struct.
            let slow = unsafe {
                let enter: extern "sysv64" fn(*mut u32, *const u8) -> u32 = std::mem::transmute(code.add(start));
                enter((self as *mut M as *mut u8).add(offset_of!(M, s)) as *mut u32, b)
            };
            if slow == 0 {
                self.sync(self.j.out);
                link = self.j.link as usize;
                if self.j.left == before {  // the block is longer than what is left
                    while self.j.left > 0 && !self.att { if !self.exec() { return false; } self.j.left -= 1; }
                }
            }
            else if self.j.stalled { self.j.stalled = false; return false; }
        }
        true
    }

    /// The block at the current pc, translated if it is hot; None if not, or if it cannot be fetched. `link`: the jump to it, to be made direct.
    fn block(&mut self, link: usize) -> Option<*const u8> {
        let (pc, ctx) = (self.s[PC], self.j.ctx);
        let slot = pc as usize >> 1 & (PATHS - 1);
        let p = self.jit.as_ref().unwrap().paths[slot];
        if link == 0 && p.pc == pc && p.ctx == ctx { return Some(p.code); }
        self.exc = NOEXC;
        let Ok(off) = self.xlate(pc, FETCH) else { return None };
        let (k, j) = (key(pc, off >> 12, ctx), self.jit.as_mut().unwrap());
        let mut link = link;
        let b = match j.blocks.get(&k) {
            Some(at) => *at,
            None => {
                let n = &mut j.seen[(k ^ k >> 32) as usize >> 2 & 0xffff];
                *n += 1;
                if *n < HOT << j.drops.get(&(off >> 12)).map_or(0, |&n| n.min(12)) { return None; }
                *n = 0;
                if j.pos + (32 << 10) > COLD || j.cold + (32 << 10) > CODE { j.clear(&mut self.j); link = 0; }
                let new = !j.pages.contains_key(&(off >> 12));
                let b = j.translate(&self.ram, pc, off, self.ctx_f, self.ctx_d, self.s[FLAGS] & F_RVC != 0);
                j.blocks.insert(k, b);
                j.pages.get_mut(&(off >> 12)).unwrap().keys.push(k);
                if new { for e in self.tlb[STORE].iter_mut() { e.tag = 0; } }
                b
            }
        };
        if link != 0 && self.j.ctx == ctx { j.patch(link, b as usize); }
        let code = unsafe { j.code.add(b as usize) } as *const u8;
        j.paths[slot] = Path { pc, ctx: self.j.ctx, code };
        Some(code)
    }
}

/// The start of the block being translated: `top` is where its loop starts; `fixed`: its registers stay in place all through.
struct Head { pc: u32, top: usize, fixed: bool, max_at: std::cell::RefCell<Vec<usize>> }

impl Jit {
    fn new() -> Self {
        let mut j = Jit { code: unsafe { memory::alloc(CODE) }, pos: 0, cold: COLD, first: 0, start: 0, miss: 0, leave: 0, blocks: HashMap::default(), pages: HashMap::default(), paths: vec![Path { pc: 0, ctx: 0, code: std::ptr::null() }; PATHS], seen: vec![0; 1 << 16], drops: HashMap::default() };
        // enter(rdi = Machine::s, rsi = block): save, set up, go. `miss`: leave to pc = eax.
        // `leave`: eax = what slow() said; 2 looks up the next block.
        for r in [5, 3, 12, 13, 14, 15, 6, 7] { j.push(r); }
        j.bytes(&[0x48, 0x83, 0xec, 0x08]);            // sub rsp, 8: aligned for calls
        j.rr(1, &[0x8b], RBX, 7);
        j.rm(1, &[0x8b], R12, RBX, at!(j.ram));
        j.rm(1, &[0x8b], R15, RBX, at!(j.left));
        j.bytes(&[0xff, 0xe6]);                        // jmp rsi
        j.miss = j.pos;
        j.rm(0, &[0x89], RAX, RBX, reg(PC as u32));
        j.rm(1, &[0x89], R15, RBX, at!(j.out));
        j.bytes(&[0x31, 0xc0]);
        let out = j.pos;
        j.bytes(&[0x48, 0x83, 0xc4, 0x08]);
        for r in [7, 6, 15, 14, 13, 12, 3, 5] { j.pop(r); }
        j.b(0xc3);
        j.leave = j.pos;
        j.bytes(&[0x83, 0xf8, 0x02]);                  // cmp eax, 2
        j.jump_to(0x85, out);
        j.rm(1, &[0x8b], R15, RBX, at!(j.left));
        j.rm(0, &[0x8b], RAX, RBX, reg(PC as u32));
        j.dispatch();
        j.first = j.pos;
        j
    }
    fn clear(&mut self, l: &mut Link) { self.pos = self.first; self.cold = COLD; self.blocks.clear(); self.pages.clear(); self.forget_paths(l); }
    /// Address translation changed: what was looked up may not be valid any more.
    pub fn forget_paths(&mut self, l: &mut Link) {
        l.ctx = l.ctx.wrapping_add(256);
        if l.ctx < 256 { l.ctx += 256; for p in &mut self.paths { p.ctx = 0; } }
    }
    pub fn drop_page(&mut self, page: usize, l: &mut Link) {
        if let Some(p) = self.pages.remove(&(page as u32)) { for k in p.keys { self.blocks.remove(&k); } self.forget_paths(l); }
    }
    /// A store to RAM offset `off`. True: the page has translated code, but not from this word.
    pub fn store(&mut self, off: u32, l: &mut Link) -> bool {
        let Some(p) = self.pages.get(&(off >> 12)) else { return false };
        let w = off >> 2 & 1023;
        if p.words[(w >> 6) as usize] >> (w & 63) & 1 == 0 { return true; }
        self.drop_page((off >> 12) as usize, l);
        *self.drops.entry(off >> 12).or_default() += 1;
        false
    }

    // ---- x86-64
    fn b(&mut self, x: u8) { debug_assert!(self.pos < CODE); unsafe { *self.code.add(self.pos) = x; } self.pos += 1; }
    #[inline(always)]
    fn bytes(&mut self, x: &[u8]) { debug_assert!(self.pos + x.len() < CODE); unsafe { std::ptr::copy_nonoverlapping(x.as_ptr(), self.code.add(self.pos), x.len()); } self.pos += x.len(); }
    fn d(&mut self, x: u32) { self.bytes(&x.to_le_bytes()); }
    fn push(&mut self, r: u8) { if r > 7 { self.b(0x41); } self.b(0x50 | r & 7); }
    fn pop(&mut self, r: u8) { if r > 7 { self.b(0x41); } self.b(0x58 | r & 7); }
    fn rex(&mut self, w: u8, r: u8, x: u8, b: u8, byte: bool) { let v = w << 3 | (r >> 3) << 2 | (x >> 3) << 1 | b >> 3; if v != 0 || byte { self.b(0x40 | v); } }
    /// op reg, rm (registers)
    fn rr(&mut self, w: u8, op: &[u8], r: u8, m: u8) { self.rex(w, r, 0, m, false); self.bytes(op); self.b(0xc0 | (r & 7) << 3 | m & 7); }
    /// op reg, [base + disp]; base is not rsp or r12
    fn rm(&mut self, w: u8, op: &[u8], r: u8, base: u8, disp: i32) {
        self.rex(w, r, 0, base, false); self.bytes(op);
        if let Ok(x) = i8::try_from(disp) { self.b(0x40 | (r & 7) << 3 | base & 7); self.b(x as u8); } else { self.b(0x80 | (r & 7) << 3 | base & 7); self.d(disp as u32); }
    }
    /// op reg, [r12 + rdx]
    fn ram(&mut self, op: &[u8], r: u8, byte: bool) { self.rex(0, r, 0, R12, byte); self.bytes(op); self.b((r & 7) << 3 | 4); self.b(0x14); }
    /// op reg, imm; n: add 0, or 1, and 4, sub 5, xor 6, cmp 7
    fn ri(&mut self, w: u8, n: u8, r: u8, imm: u32) {
        self.rex(w, 0, 0, r, false);
        if let Ok(x) = i8::try_from(imm as i32) { self.b(0x83); self.b(0xc0 | n << 3 | r & 7); self.b(x as u8); } else { self.b(0x81); self.b(0xc0 | n << 3 | r & 7); self.d(imm); }
    }
    fn mov(&mut self, to: u8, from: u8) { if to != from { self.rr(0, &[0x8b], to, from); } }
    fn movi(&mut self, r: u8, imm: u32) { if imm == 0 { self.rr(0, &[0x33], r, r); } else { self.rex(0, 0, 0, r, false); self.b(0xb8 | r & 7); self.d(imm); } }
    /// mov dword [rbx + disp], imm
    fn store_imm(&mut self, disp: i32, imm: u32) { self.rm(0, &[0xc7], 0, RBX, disp); self.d(imm); }
    /// jcc (or jmp: 0xe9), target unknown yet; returns where its offset is
    fn jump(&mut self, cc: u8) -> usize { if cc != 0xe9 { self.b(0x0f); } self.b(cc); self.d(0); self.pos - 4 }
    fn jump_to(&mut self, cc: u8, to: usize) { let j = self.jump(cc); self.patch(j, to); }
    fn patch(&mut self, at: usize, to: usize) { let d = (to as i64 - at as i64 - 4) as i32; unsafe { (self.code.add(at) as *mut i32).write_unaligned(d); } }

    // ---- guest registers
    /// A host register for guest register `g`; `keep`: guest registers that must stay where they are.
    fn take(&mut self, r: &mut Regs, g: u32, keep: [u32; 2], load: bool) -> u8 {
        r.clock += 1;
        let mut h = r.of[g as usize];
        if h == NONE {
            h = (0..9).filter(|&i| r.guest[i] == NONE || !keep.contains(&(r.guest[i] as u32))).min_by_key(|&i| r.used[i]).unwrap() as u8;
            let old = r.guest[h as usize];
            if old != NONE { if r.dirty >> old & 1 != 0 { self.rm(0, &[0x89], HOST[h as usize], RBX, reg(old as u32)); r.dirty &= !(1 << old); } r.of[old as usize] = NONE; }
            r.of[g as usize] = h; r.guest[h as usize] = g as u8;
            if load { self.rm(0, &[0x8b], HOST[h as usize], RBX, reg(g)); }
        }
        r.used[h as usize] = r.clock;
        HOST[h as usize]
    }
    fn src(&mut self, r: &mut Regs, g: u32, zero: u8, keep: u32) -> u8 { if g == 0 { self.movi(zero, 0); zero } else { self.take(r, g, [keep, 0], true) } }
    fn dst(&mut self, r: &mut Regs, g: u32, keep: [u32; 2]) -> u8 { let h = self.take(r, g, keep, false); r.dirty |= 1 << g; h }
    fn write_back(&mut self, r: &Regs) { for g in 1..32 { if r.dirty >> g & 1 != 0 { self.rm(0, &[0x89], HOST[r.of[g] as usize], RBX, reg(g as u32)); } } }

    /// Go on at guest address eax.
    fn dispatch(&mut self) {
        self.mov(RCX, RAX);
        self.bytes(&[0xc1, 0xe1, 0x03]);                                   // shl ecx, 3: pc / 2 * 16
        self.ri(0, 4, RCX, (PATHS as u32 - 1) << 4);
        self.rm(1, &[0x03], RCX, RBX, at!(j.paths));
        self.rm(0, &[0x39], RAX, RCX, 0);
        let miss = self.miss;
        self.jump_to(0x85, miss);
        self.rm(0, &[0x8b], RDX, RBX, at!(j.ctx));
        self.rm(0, &[0x39], RDX, RCX, 4);
        self.jump_to(0x85, miss);
        self.rm(0, &[0xff], 4, RCX, 8);                                    // jmp [rcx + 8]
    }
    /// Leaves the block after `k` steps for guest address `to`.
    fn exit(&mut self, r: &Regs, to: u32, k: u32, head: &Head) {
        if to == head.pc && head.fixed { self.again(r, k, head); return; }
        self.write_back(r);
        if k > 0 { self.ri(1, 5, R15, k); }
        if to == head.pc { self.jump_to(0xe9, head.top); }
        else if (to ^ head.pc) >> 12 == 0 {
            // Made direct by Machine::block once the target is known.
            let site = self.jump(0xe9);
            let here = self.pos;
            self.patch(site, here);
            self.store_imm(at!(j.link), site as u32);
            self.movi(RAX, to);
            let miss = self.miss;
            self.jump_to(0xe9, miss);
        } else { self.movi(RAX, to); self.dispatch(); }
    }
    /// The back edge of a loop whose registers all have their fixed place.
    fn again(&mut self, r: &Regs, k: u32, head: &Head) {
        self.ri(1, 5, R15, k);
        self.ri(1, 7, R15, 0x7fff_ffff);
        head.max_at.borrow_mut().push(self.pos - 4);
        self.jump_to(0x83, head.top);
        self.write_back(r);
        self.movi(RAX, head.pc);
        let miss = self.miss;
        self.jump_to(0xe9, miss);
    }
    /// The guest registers that the block at `head` uses and writes (bit masks) if it jumps back to its own start.
    fn loop_registers(ram: &[u32], head: u32, off: u32, rvc: bool) -> Option<(u32, u32)> {
        let (mut pc, mut k, mut used, mut written, mut loops) = (head, 0, 0u32, 0u32, false);
        while k < MAX && (pc ^ head) >> 12 == 0 {
            let (i, size) = decode(ram, off, pc, rvc);
            let (op, rd) = (i & 0x7f, i >> 7 & 31);
            used |= 1 << (i >> 15 & 31) | 1 << (i >> 20 & 31);           // more than it reads in some formats: harmless
            if op != 0x63 && op != 0x23 { written |= 1 << rd; }
            k += 1;
            match op {
                0x63 => { let to = pc.wrapping_add(((i as i32 >> 19) as u32 & 0xffff_f000) | (i << 4 & 0x800) | (i >> 20 & 0x7e0) | (i >> 7 & 0x1e)); if to == head { loops = true; } }
                0x6f => {
                    let to = pc.wrapping_add(((i as i32 >> 11) as u32 & 0xfff0_0000) | (i & 0xff000) | (i >> 9 & 0x800) | (i >> 20 & 0x7fe));
                    if to == head { loops = true; }
                    if (to ^ head) >> 12 == 0 && to != head && to & if rvc { 1 } else { 3 } == 0 && k < MAX / 2 { pc = to; continue; }
                    break;
                }
                0x67 => break,
                0x73 if i >> 12 & 7 == 0 => break,
                _ => {}
            }
            pc = pc.wrapping_add(size);
        }
        let (used, written) = ((used | written) & !1, written & !1);
        (loops && used.count_ones() <= 9).then_some((used, written))
    }
    /// eax = guest address. Leaves the RAM offset in edx, or goes to the slow path; returns that jump.
    fn tlb(&mut self, acc: usize, size: u32, ctx: u32) -> usize {
        let e = at!(tlb) + (acc * TLBN * 8) as i32;
        self.mov(RCX, RAX);
        self.bytes(&[0xc1, 0xe9, 0x09]);                                   // shr ecx, 9
        self.ri(0, 4, RCX, (TLBN as u32 - 1) << 3);
        self.mov(RDX, RAX);
        self.ri(0, 4, RDX, 0xffff_f000 | (size - 1));                      // a misaligned address hits nothing
        self.ri(0, 0, RDX, ctx);
        let entry = |j: &mut Self, op: u8, r: u8, d: i32| { j.b(op); j.b(0x84 | r << 3); j.b(0x0b); j.d(d as u32); };  // op r, [rbx + rcx + d]
        entry(self, 0x3b, RDX, e);
        let miss = self.jump(0x85);
        entry(self, 0x8b, RDX, e + 4);
        self.rr(0, &[0x03], RDX, RAX);
        miss
    }

    fn translate(&mut self, ram: &[u32], head: u32, off: u32, ctx_f: u32, ctx_d: u32, rvc: bool) -> u32 {
        self.pos = (self.pos + 15) & !15;
        let start = self.pos;
        let mut r = Regs { of: [NONE; 32], guest: [NONE; 9], used: [0; 9], dirty: 0, clock: 0 };
        let mut cold = vec![];
        self.ri(1, 7, R15, 0x7fff_ffff);
        let mut at = Head { pc: head, top: start, fixed: false, max_at: vec![self.pos - 4].into() };
        let bail = self.jump(0x82);
        if let Some((used, written)) = Self::loop_registers(ram, head, off, rvc) {
            // All registers are loaded here and stay in place; what the loop writes counts as changed from the start.
            for g in 1..32 { if used >> g & 1 != 0 { self.take(&mut r, g, [0; 2], true); } }
            r.dirty = written;
            at.top = self.pos;
            at.fixed = true;
        }
        let (mut pc, mut k, user, unaligned) = (head, 0u32, ctx_f & 0x90 == 0, if rvc { 1 } else { 3 });
        let mut words = [0u64; 16];
        // Every arm either falls out of the match (go on behind the instruction) or breaks (the block ends).
        loop {
            if k >= MAX || (pc ^ head) >> 12 != 0 { self.exit(&r, pc, k, &at); break; }
            let w = pc >> 2 & 1023;
            words[(w >> 6) as usize] |= 1 << (w & 63);
            let (i, size) = decode(ram, off, pc, rvc);
            if rvc && size == 4 && w < 1023 { words[(w + 1 >> 6) as usize] |= 1 << (w + 1 & 63); }
            let (op, rd, f3, a, b, f7, imm) = (i & 0x7f, i >> 7 & 31, i >> 12 & 7, i >> 15 & 31, i >> 20 & 31, i >> 25, (i as i32 >> 20) as u32);
            let next = pc.wrapping_add(size);
            let mut known = true;
            match op {
                0x37 | 0x17 => if rd != 0 { let v = if op == 0x37 { i & 0xffff_f000 } else { pc.wrapping_add(i & 0xffff_f000) }; let d = self.dst(&mut r, rd, [0; 2]); self.movi(d, v); },
                0x6f => {
                    let to = pc.wrapping_add(((i as i32 >> 11) as u32 & 0xfff0_0000) | (i & 0xff000) | (i >> 9 & 0x800) | (i >> 20 & 0x7fe));
                    if to & unaligned != 0 { known = false; } else {
                        if rd != 0 { let d = self.dst(&mut r, rd, [0; 2]); self.movi(d, next); }
                        k += 1;
                        if (to ^ head) >> 12 == 0 && to != head && k < MAX / 2 { pc = to; continue; }
                        self.exit(&r, to, k, &at);
                        break;
                    }
                }
                0x67 if f3 == 0 => {
                    let ha = self.src(&mut r, a, RAX, 0);
                    self.mov(RAX, ha);
                    if imm != 0 { self.ri(0, 0, RAX, imm); }
                    self.ri(0, 4, RAX, !1);
                    if !rvc {
                        self.bytes(&[0xa8, 0x02]);                         // test al, 2
                        let from = self.jump(0x85);
                        cold.push(Cold::Slow { from, back: 0, regs: r, pc, next: NOWHERE, k });
                    }
                    if rd != 0 { let d = self.dst(&mut r, rd, [0; 2]); self.movi(d, next); }
                    k += 1;
                    self.write_back(&r);
                    self.ri(1, 5, R15, k);
                    self.dispatch();
                    break;
                }
                0x63 if f3 != 2 && f3 != 3 => {
                    let to = pc.wrapping_add(((i as i32 >> 19) as u32 & 0xffff_f000) | (i << 4 & 0x800) | (i >> 20 & 0x7e0) | (i >> 7 & 0x1e));
                    if to & unaligned != 0 { known = false; } else {
                        let ha = self.src(&mut r, a, RAX, b);
                        if b == 0 { self.rr(0, &[0x85], ha, ha); } else { let hb = self.src(&mut r, b, RCX, a); self.rr(0, &[0x3b], ha, hb); }
                        let cc = 0x80 | [4, 5, 0, 0, 12, 13, 2, 3][f3 as usize];
                        if to == head && at.fixed {
                            let past = self.jump(cc ^ 1);
                            self.again(&r, k + 1, &at);
                            let here = self.pos; self.patch(past, here);
                        } else {
                            let from = self.jump(cc);
                            cold.push(Cold::Exit { from, regs: r, to, k: k + 1 });
                        }
                    }
                }
                0x03 if !matches!(f3, 3 | 6 | 7) => {
                    let ha = self.src(&mut r, a, RAX, 0);
                    self.mov(RAX, ha);
                    if imm != 0 { self.ri(0, 0, RAX, imm); }
                    // On the slow path rd still has its old value, in memory if it has no host register yet.
                    let was = r;
                    let d = if rd != 0 { self.take(&mut r, rd, [0; 2], false) } else { RAX };
                    let mut regs = r;
                    if rd != 0 && was.of[rd as usize] == NONE { regs.dirty &= !(1 << rd); }
                    let from = self.tlb(LOAD, 1 << (f3 & 3), ctx_d);
                    self.ram(match f3 { 0 => &[0x0f, 0xbe], 1 => &[0x0f, 0xbf], 2 => &[0x8b], 4 => &[0x0f, 0xb6], _ => &[0x0f, 0xb7] }, d, false);
                    if rd != 0 { r.dirty |= 1 << rd; }
                    cold.push(Cold::Slow { from, back: self.pos, regs, pc, next, k });
                }
                0x23 if f3 < 3 => {
                    let ha = self.src(&mut r, a, RAX, b);
                    self.mov(RAX, ha);
                    let hb = if b != 0 { self.src(&mut r, b, RCX, a) } else { RCX };
                    let imm = imm & !31 | rd;
                    if imm != 0 { self.ri(0, 0, RAX, imm); }
                    let from = self.tlb(STORE, 1 << f3, ctx_d);
                    if b == 0 { self.movi(RCX, 0); }
                    self.ram_store(f3, hb, user);
                    cold.push(Cold::Slow { from, back: self.pos, regs: r, pc, next, k });
                }
                0x13 if !(f3 == 1 && f7 != 0 || f3 == 5 && f7 & !0x20 != 0) => if rd != 0 {
                    let ha = self.src(&mut r, a, RCX, 0);
                    let d = self.dst(&mut r, rd, [a, 0]);
                    match f3 {
                        0 => { self.mov(d, ha); if imm != 0 { self.ri(0, 0, d, imm); } }
                        2 | 3 => { self.ri(0, 7, ha, imm); self.set(if f3 == 2 { 12 } else { 2 }, d); }
                        4 | 6 | 7 => { self.mov(d, ha); self.ri(0, [6, 0, 1, 4][f3 as usize - 4], d, imm); }
                        _ => { self.mov(d, ha); if b != 0 { self.rex(0, 0, 0, d, false); self.b(0xc1); self.b(0xc0 | (if f3 == 1 { 4 } else if f7 == 0 { 5 } else { 7 }) << 3 | d & 7); self.b(b as u8); } }
                    }
                },
                0x33 if f7 == 0 || f7 == 1 || (f7 == 0x20 && (f3 == 0 || f3 == 5)) => if rd != 0 {
                    let ha = self.src(&mut r, a, RAX, b);
                    let hb = self.src(&mut r, b, RCX, a);
                    let d = self.dst(&mut r, rd, [a, b]);
                    match (f7, f3) {
                        (0, 0 | 4 | 6 | 7) | (0x20, 0) | (1, 0) => {
                            let op: &[u8] = match (f7, f3) { (0, 0) => &[0x03], (0, 4) => &[0x33], (0, 6) => &[0x0b], (0, 7) => &[0x23], (1, _) => &[0x0f, 0xaf], _ => &[0x2b] };
                            if d == hb && d != ha { if f7 == 0x20 { self.mov(RAX, ha); self.rr(0, op, RAX, hb); self.mov(d, RAX); } else { self.rr(0, op, d, ha); } }
                            else { self.mov(d, ha); self.rr(0, op, d, hb); }
                        }
                        (0, 2 | 3) => { self.rr(0, &[0x3b], ha, hb); self.set(if f3 == 2 { 12 } else { 2 }, d); }
                        (0, _) | (0x20, _) => {
                            self.mov(RCX, hb); self.mov(RAX, ha);
                            self.b(0xd3); self.b(0xc0 | (if f3 == 1 { 4 } else if f7 == 0 { 5 } else { 7 }) << 3);
                            self.mov(d, RAX);
                        }
                        (_, 1 | 2 | 3) => {   // high half of the product: sign- or zero-extend to 64 bits, multiply, shift
                            if f3 == 3 { self.rr(0, &[0x8b], RAX, ha); } else { self.rr(1, &[0x63], RAX, ha); }
                            if f3 == 1 { self.rr(1, &[0x63], RCX, hb); } else { self.rr(0, &[0x8b], RCX, hb); }
                            self.rr(1, &[0x0f, 0xaf], RAX, RCX);
                            self.bytes(&[0x48, 0xc1, 0xe8, 0x20]);         // shr rax, 32
                            self.mov(d, RAX);
                        }
                        _ => {                // divide in 64 bits, so that -2^31 / -1 does not trap
                            let signed = f3 & 1 == 0;
                            if signed { self.rr(1, &[0x63], RAX, ha); self.rr(1, &[0x63], RCX, hb); } else { self.rr(0, &[0x8b], RAX, ha); self.rr(0, &[0x8b], RCX, hb); }
                            self.bytes(&[0x85, 0xc9]);                     // test ecx, ecx
                            let zero = self.jump(0x84);
                            if signed { self.bytes(&[0x48, 0x99, 0x48, 0xf7, 0xf9]); } else { self.bytes(&[0x31, 0xd2, 0xf7, 0xf1]); }  // cqo; idiv rcx | xor edx, edx; div ecx
                            if f3 & 2 != 0 { self.mov(RAX, RDX); }
                            let done = self.jump(0xe9);
                            let here = self.pos; self.patch(zero, here);
                            if f3 & 2 == 0 { self.movi(RAX, u32::MAX); }   // the remainder is the dividend, already in eax
                            let here = self.pos; self.patch(done, here);
                            self.mov(d, RAX);
                        }
                    }
                },
                0x0f if f3 < 2 => {}
                // sscratch, sepc, scause, stval in S-mode: plain words (sepc is masked when written)
                0x73 if (0x140..0x144).contains(&(i >> 20)) && ctx_f & 0x90 == 0x10 && matches!(f3, 1 | 2) && (f3 == 1 || a == 0) => {
                    let at = reg([SSCRATCH, SEPC, SCAUSE, STVAL][(i >> 20 & 3) as usize] as u32);
                    if f3 == 1 { let ha = self.src(&mut r, a, RAX, rd); self.mov(RAX, ha); if i >> 20 == 0x141 { self.ri(0, 4, RAX, !unaligned); } }
                    if rd != 0 { let d = self.dst(&mut r, rd, [0; 2]); self.rm(0, &[0x8b], d, RBX, at); }
                    if f3 == 1 { self.rm(0, &[0x89], RAX, RBX, at); }
                }
                // csrrsi / csrrci sstatus, 2: interrupts on (if none waits: else the slow path) and off
                0x73 if i >> 20 == 0x100 && f3 >= 6 && a == SIE && ctx_f & 0xf0 == 0x10 => {
                    if f3 == 6 {
                        self.rm(0, &[0x8b], RAX, RBX, reg(MIP as u32));
                        self.rm(0, &[0x85], RAX, RBX, reg(MIE as u32));
                        let from = self.jump(0x85);
                        cold.push(Cold::Slow { from, back: 0, regs: r, pc, next, k });
                    }
                    self.rm(0, &[0x8b], RAX, RBX, reg(MSTATUS as u32));
                    if rd != 0 { let d = self.dst(&mut r, rd, [0; 2]); self.mov(d, RAX); self.ri(0, 4, d, SSTATUS_W); }
                    self.ri(0, if f3 == 6 { 1 } else { 4 }, RAX, if f3 == 6 { SIE } else { !SIE });
                    self.rm(0, &[0x89], RAX, RBX, reg(MSTATUS as u32));
                    if !user { self.rm(0, &[0xc6], 0, RBX, at!(ll_dirty)); self.b(1); }
                    if f3 == 6 { if let Some(Cold::Slow { back, .. }) = cold.last_mut() { *back = self.pos; } }
                }
                0x2f if f3 == 2 && (matches!(i >> 27, 0 | 1 | 4 | 8 | 12 | 3) || i >> 27 == 2 && b == 0) => {
                    let kind = i >> 27;
                    let ha = self.src(&mut r, a, RAX, b);
                    self.mov(RAX, ha);
                    let hb = if kind == 2 { RCX } else { self.src(&mut r, b, RCX, a) };
                    let was = r;
                    let d = if rd != 0 { self.take(&mut r, rd, [a, b], false) } else { RAX };
                    let mut regs = r;
                    if rd != 0 && was.of[rd as usize] == NONE { regs.dirty &= !(1 << rd); }
                    let from = self.tlb(if kind == 2 { LOAD } else { STORE }, 4, ctx_d);
                    if b == 0 { self.movi(RCX, 0); } else { self.mov(RCX, hb); }
                    let (addr, valid) = (reg(RES_ADDR as u32), reg(RES_VALID as u32));
                    match kind {
                        2 => { self.rm(0, &[0x89], RDX, RBX, addr); self.rm(0, &[0x81], 0, RBX, addr); self.d(0x8000_0000); self.store_imm(valid, 1); self.ram(&[0x8b], RAX, false); }
                        3 => {   // succeeds if the reservation is there and for this address
                            self.rr(0, &[0x8b], RAX, RDX);
                            self.ri(0, 0, RAX, 0x8000_0000);
                            self.rm(0, &[0x33], RAX, RBX, addr);
                            self.rm(0, &[0x83], 7, RBX, valid); self.b(1);
                            let no = self.jump(0x85);
                            self.bytes(&[0x85, 0xc0]);
                            let no2 = self.jump(0x85);
                            self.ram(&[0x89], RCX, false);
                            self.rm(0, &[0xc6], 0, RBX, at!(ll_dirty)); self.b(1);
                            let done = self.jump(0xe9);
                            let here = self.pos; self.patch(no, here); self.patch(no2, here);
                            self.movi(RAX, 1);
                            let here = self.pos; self.patch(done, here);
                            self.store_imm(valid, 0);
                        }
                        _ => {
                            self.ram(&[0x8b], RAX, false);
                            match kind { 0 => self.rr(0, &[0x03], RCX, RAX), 4 => self.rr(0, &[0x33], RCX, RAX), 8 => self.rr(0, &[0x0b], RCX, RAX), 12 => self.rr(0, &[0x23], RCX, RAX), _ => {} }
                            self.ram_store(2, RCX, user);
                        }
                    }
                    if rd != 0 { self.mov(d, RAX); r.dirty |= 1 << rd; }
                    cold.push(Cold::Slow { from, back: self.pos, regs, pc, next, k });
                }
                _ => known = false,
            }
            if !known {
                // The rest, inline: also ends the block if it always leaves it (jumps, ECALL and the like, CSR writes).
                self.call_slow(&r, pc, next, k);
                if op == 0x63 || op == 0x6f || op == 0x67 || (op == 0x73 && f3 == 0) { self.exit(&Regs { dirty: 0, ..r }, next, k + 1, &at); k += 1; break; }
                self.reload(&r);
                r.dirty = 0;
            }
            pc = next; k += 1;
        }
        let hot = std::mem::replace(&mut self.pos, self.cold);
        for c in cold {
            let here = self.pos;
            match c {
                Cold::Slow { from, back, regs, pc, next, k } => {
                    self.patch(from, here);
                    self.call_slow(&regs, pc, next, k);
                    if back == 0 { let l = self.leave; self.jump_to(0xe9, l); } else { self.reload(&regs); self.jump_to(0xe9, back); }
                }
                Cold::Exit { from, regs, to, k } => { self.patch(from, here); self.exit(&regs, to, k, &at); }
            }
        }
        let here = self.pos;
        self.patch(bail, here);
        self.movi(RAX, head);
        let miss = self.miss;
        self.jump_to(0xe9, miss);
        for at in at.max_at.take() { unsafe { (self.code.add(at) as *mut u32).write_unaligned(k); } }
        let p = self.pages.entry(off >> 12).or_default();
        for (a, b) in p.words.iter_mut().zip(words) { *a |= b; }
        self.cold = std::mem::replace(&mut self.pos, hot);
        start as u32
    }
    /// Stores `h` at RAM offset edx. The loop detector (Machine::nested_trap) must know whether that changed anything, except
    /// in user mode: returning there has already told it that something did.
    fn ram_store(&mut self, size: u32, h: u8, user: bool) {
        let op = |j: &mut Self, op: u8| { if size == 1 { j.b(0x66); } j.ram(&[if size == 0 { op } else { op | 1 }], h, size == 0); };
        if user { op(self, 0x88); return; }
        op(self, 0x38);
        let same = self.jump(0x84);
        op(self, 0x88);
        self.rm(0, &[0xc6], 0, RBX, at!(ll_dirty)); self.b(1);
        let here = self.pos; self.patch(same, here);
    }
    /// d = condition
    fn set(&mut self, cc: u8, d: u8) { self.bytes(&[0x0f, 0x90 | cc, 0xc0, 0x0f, 0xb6, 0xc0]); self.mov(d, RAX); }
    /// Has Machine::exec do the instruction at `pc`, with everything in memory; leaves the block if it says so.
    fn call_slow(&mut self, r: &Regs, pc: u32, next: u32, k: u32) {
        self.write_back(r);
        self.store_imm(reg(PC as u32), pc);
        self.rm(1, &[0x8d], 7, RBX, offset_of!(M, s) as i32 * -1);         // lea rdi, the machine
        self.rm(1, &[0x8d], 6, R15, -(k as i32));                          // lea rsi, steps left here
        self.movi(RDX, next);
        self.bytes(&[0x48, 0xb8]); self.bytes(&(slow as *const () as u64).to_le_bytes());
        self.bytes(&[0xff, 0xd0, 0x85, 0xc0]);                             // call rax; test eax, eax
        let leave = self.leave;
        self.jump_to(0x85, leave);
    }
    fn reload(&mut self, r: &Regs) { for h in 0..9 { if r.guest[h] != NONE { self.rm(0, &[0x8b], HOST[h], RBX, reg(r.guest[h] as u32)); } } }
}

/// Memory that can be written and run.
mod memory {
    #[cfg(windows)]
    mod os {
        #[link(name = "kernel32")]
        extern "system" { fn VirtualAlloc(at: *mut u8, size: usize, kind: u32, protect: u32) -> *mut u8; fn VirtualFree(at: *mut u8, size: usize, kind: u32) -> i32; }
        pub unsafe fn alloc(n: usize) -> *mut u8 { VirtualAlloc(std::ptr::null_mut(), n, 0x3000, 0x40) }
        pub unsafe fn free(p: *mut u8, _n: usize) { VirtualFree(p, 0, 0x8000); }
    }
    #[cfg(unix)]
    mod os {
        extern "C" { fn mmap(at: *mut u8, n: usize, prot: i32, flags: i32, fd: i32, off: i64) -> *mut u8; fn munmap(at: *mut u8, n: usize) -> i32; }
        const ANON: i32 = if cfg!(target_os = "macos") { 0x1000 } else { 0x20 };
        pub unsafe fn alloc(n: usize) -> *mut u8 { let p = mmap(std::ptr::null_mut(), n, 7, 2 | ANON, -1, 0); if p as isize == -1 { std::ptr::null_mut() } else { p } }
        pub unsafe fn free(p: *mut u8, n: usize) { munmap(p, n); }
    }
    pub unsafe fn alloc(n: usize) -> *mut u8 { let p = os::alloc(n); assert!(!p.is_null(), "no memory for translated code"); p }
    pub use os::free;
}
