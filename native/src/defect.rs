//! A defective arithmetic unit: one wire of its circuit is stuck. The circuits are explained in ref/defect.ts.

/// State words: the defect (0 = none), and the satp value of the one process that suffers from it (0 = everything does).
pub const DEFECT: usize = 93; pub const DEFECT_SATP: usize = 94;
/// Fault targets of a campaign.
pub const T_DEFECT: usize = 33; pub const T_DEFECT_PROCESS: usize = 34;

pub fn defective(d: u32, inst: u32, a: u32, y: u32, v: u32) -> u32 {
    let (unit, stage, bit, kind, value) = (d & 7, d >> 3 & 127, d >> 10 & 63, d >> 16 & 3, d >> 18 & 1);
    let (f3, reg) = (inst >> 12 & 7, inst & 0x7f == 0x33);
    let f7 = if reg { inst >> 25 } else { 0 };
    let stuck64 = |x: u64, s: u32, k: u32| if s != stage || k != kind { x } else if value != 0 { x | 1 << bit } else { x & !(1 << bit) };
    let stuck = |x: u32, s: u32, k: u32| stuck64(x as u64, s, k) as u32;
    if f7 == 1 {
        if unit != 4 || f3 > 3 { return v; }
        let (mut s, mut c) = (0u64, 0u64);
        for r in 0..32 {
            let pp = stuck64(if y >> r & 1 != 0 { (a as u64) << r } else { 0 }, r, 0);
            let t = s ^ c ^ pp;
            c = stuck64((s & c | s & pp | c & pp) << 1, r, 2);
            s = stuck64(t, r, 1);
        }
        let p = s.wrapping_add(c);
        if f3 == 0 { return p as u32; }
        return ((p >> 32) as u32).wrapping_sub(if f3 < 3 && a >> 31 != 0 { y } else { 0 }).wrapping_sub(if f3 == 1 && y >> 31 != 0 { a } else { 0 });
    }
    match (unit, f3) {
        (1, 0) => {
            let sub = (f7 == 0x20) as u32;
            let b = if sub != 0 { !y } else { y };
            let p = stuck(a ^ b, 0, 0);
            let (mut g, mut q) = (stuck(a & b, 0, 1) | p & sub, p);
            for l in 0..5 { let s = 1 << l; g |= q & g << s; q &= q << s; q = stuck(q, l + 1, 0); g = stuck(g, l + 1, 1); }
            stuck(p ^ (g << 1 | sub), 6, 0)
        }
        (2, 1 | 5) => {
            let fill = if f3 == 5 && inst >> 30 & 1 != 0 && a >> 31 != 0 { u32::MAX } else { 0 };
            let mut x = stuck(if f3 == 1 { a.reverse_bits() } else { a }, 0, 0);
            for k in 0..5 { if y >> k & 1 != 0 { x = x >> (1 << k) | fill << (32 - (1 << k)); } x = stuck(x, k + 1, 0); }
            stuck(if f3 == 1 { x.reverse_bits() } else { x }, 6, 0)
        }
        (3, 4 | 6 | 7) => stuck(stuck(v, [0, 0, 1, 2][f3 as usize - 4], 0), 3, 0),
        _ => v,
    }
}
