"""Adds two faults to the out-of-order CPU of gem5 v26.0.0.0: python patch.py <gem5 checkout>
Environment variable FAULT of the simulator:
  unit <defect>              a defective arithmetic unit, exactly as in ref/defect.ts, for every instruction that executes
  prf <cycle> <reg> <bit>    one bit flip in the physical integer register file at the start of a cycle"""
import pathlib, sys

root = pathlib.Path(sys.argv[1]) / "src/cpu/o3"

def edit(name, *pairs):
    f = root / name
    t = f.read_text()
    for old, new in pairs:
        assert t.count(old) == 1, (name, old, t.count(old))
        t = t.replace(old, new)
    f.write_text(t)

(root / "fault_study.hh").write_text(r'''
#ifndef __CPU_O3_FAULT_STUDY_HH__
#define __CPU_O3_FAULT_STUDY_HH__
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>

namespace gem5::o3::fault_study
{
struct Fault { uint32_t unit = 0; bool prf = false; unsigned long long cycle = 0; unsigned reg = 0, bit = 0; };
inline Fault read()
{
    Fault f;
    const char *e = std::getenv("FAULT");
    if (!e || !*e) return f;
    if (std::sscanf(e, "unit %u", &f.unit) == 1) return f;
    if (std::sscanf(e, "prf %llu %u %u", &f.cycle, &f.reg, &f.bit) == 3) { f.prf = true; return f; }
    std::fprintf(stderr, "bad FAULT\n");
    std::exit(99);
}
inline const Fault fault = read();

// The same function as defective() in native/src/defect.rs.
inline uint32_t defective(uint32_t d, uint32_t inst, uint32_t a, uint32_t y, uint32_t v)
{
    const uint32_t unit = d & 7, stage = d >> 3 & 127, bit = d >> 10 & 63, kind = d >> 16 & 3, value = d >> 18 & 1;
    const uint32_t f3 = inst >> 12 & 7;
    const bool reg = (inst & 0x7f) == 0x33;
    const uint32_t f7 = reg ? inst >> 25 : 0;
    auto stuck64 = [&](uint64_t x, uint32_t s, uint32_t k) { return s != stage || k != kind ? x : value ? x | 1ull << bit : x & ~(1ull << bit); };
    auto stuck = [&](uint32_t x, uint32_t s, uint32_t k) { return (uint32_t)stuck64(x, s, k); };
    auto reverse = [](uint32_t x) { uint32_t r = 0; for (int i = 0; i < 32; i++) r |= (x >> i & 1) << (31 - i); return r; };
    if (f7 == 1) {
        if (unit != 4 || f3 > 3) return v;
        uint64_t s = 0, c = 0;
        for (uint32_t r = 0; r < 32; r++) {
            const uint64_t pp = stuck64(y >> r & 1 ? (uint64_t)a << r : 0, r, 0), t = s ^ c ^ pp;
            c = stuck64(((s & c) | (s & pp) | (c & pp)) << 1, r, 2);
            s = stuck64(t, r, 1);
        }
        const uint64_t p = s + c;
        if (f3 == 0) return (uint32_t)p;
        return (uint32_t)(p >> 32) - (f3 < 3 && a >> 31 ? y : 0) - (f3 == 1 && y >> 31 ? a : 0);
    }
    if (unit == 1 && f3 == 0) {
        const uint32_t sub = f7 == 0x20, b = sub ? ~y : y, p = stuck(a ^ b, 0, 0);
        uint32_t g = stuck(a & b, 0, 1) | (p & sub), q = p;
        for (uint32_t l = 0; l < 5; l++) { const uint32_t s = 1u << l; g |= q & (g << s); q &= q << s; q = stuck(q, l + 1, 0); g = stuck(g, l + 1, 1); }
        return stuck(p ^ (g << 1 | sub), 6, 0);
    }
    if (unit == 2 && (f3 == 1 || f3 == 5)) {
        const uint32_t fill = f3 == 5 && (inst >> 30 & 1) && a >> 31 ? ~0u : 0;
        uint32_t x = stuck(f3 == 1 ? reverse(a) : a, 0, 0);
        for (uint32_t k = 0; k < 5; k++) { if (y >> k & 1) x = x >> (1u << k) | fill << (32 - (1u << k)); x = stuck(x, k + 1, 0); }
        return stuck(f3 == 1 ? reverse(x) : x, 6, 0);
    }
    if (unit == 3 && (f3 == 4 || f3 >= 6)) return stuck(stuck(v, f3 == 4 ? 0 : f3 - 5, 0), 3, 0);
    return v;
}
} // namespace gem5::o3::fault_study
#endif
''')

edit("dyn_inst.cc",
     ('#include "base/intmath.hh"', '#include "base/intmath.hh"\n#include "cpu/o3/fault_study.hh"'),
     ("    fault = staticInst->execute(this, traceData);\n", """    fault = staticInst->execute(this, traceData);

    if (fault_study::fault.unit && fault == NoFault) {
        // RV32 without 16-bit instructions: the low half of the EMI is the instruction. OP and OP-IMM only.
        const uint32_t inst = (uint32_t)staticInst->getEMI();
        const bool reg = inst & 0x20;
        if ((inst & 0x5f) == 0x13 && (inst >> 7 & 31) && numSrcRegs() == (reg ? 2 : 1)) {
            const uint32_t a = (uint32_t)getRegOperand(staticInst.get(), 0);
            const uint32_t b = reg ? (uint32_t)getRegOperand(staticInst.get(), 1) : (uint32_t)((int32_t)inst >> 20);
            const uint32_t v = (uint32_t)cpu->getReg(renamedDestIdx(0), threadNumber);
            const uint32_t w = fault_study::defective(fault_study::fault.unit, inst, a, b, v);
            if (w != v) setRegOperand(staticInst.get(), 0, (RegVal)(int64_t)(int32_t)w);
        }
    }
"""))
edit("regfile.hh",
     ("    void\n    setReg(PhysRegIdPtr phys_reg, RegVal val)\n", """    /** Flips one bit of a 32-bit value, which is kept sign-extended. */
    void
    flipInt(unsigned r, unsigned bit)
    {
        intRegFile.reg(r) = (RegVal)(int64_t)(int32_t)((uint32_t)intRegFile.reg(r) ^ 1u << bit);
    }

    void
    setReg(PhysRegIdPtr phys_reg, RegVal val)
"""))
edit("cpu.cc",
     ('#include "cpu/o3/limits.hh"', '#include "cpu/o3/fault_study.hh"\n#include "cpu/o3/limits.hh"'),
     ("    ++baseStats.numCycles;\n    updateCycleCounters(BaseCPU::CPU_STATE_ON);\n", """    ++baseStats.numCycles;
    updateCycleCounters(BaseCPU::CPU_STATE_ON);
    static unsigned long long fault_study_cycle = 0;
    if (fault_study::fault.prf && fault_study_cycle++ == fault_study::fault.cycle)
        regFile.flipInt(fault_study::fault.reg, fault_study::fault.bit);
"""))
