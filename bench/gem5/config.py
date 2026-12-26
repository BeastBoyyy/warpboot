"""The machine: one out-of-order RV32IMA core of gem5 with its default sizes (192-entry reorder buffer, 256 physical integer
registers), 32 KiB first-level caches and 256 KiB second-level cache. gem5.opt config.py <program> <output file> [max ticks]"""
import sys

import m5
from m5.objects import *

program, output = sys.argv[1:3]
s = System(mem_mode="timing", mem_ranges=[AddrRange("64MiB")])
s.clk_domain = SrcClockDomain(clock="1GHz", voltage_domain=VoltageDomain())
s.cpu = RiscvO3CPU()
s.cpu.isa = [RiscvISA(riscv_profile="RVI20U32", extra_extensions=["M", "A", "Zicsr", "Zifencei"])]
l1 = dict(tag_latency=1, data_latency=1, response_latency=1, mshrs=8, tgts_per_mshr=8, assoc=4, size="32KiB")
s.cpu.icache, s.cpu.dcache = Cache(**l1), Cache(**l1)
s.cpu.icache.cpu_side, s.cpu.dcache.cpu_side = s.cpu.icache_port, s.cpu.dcache_port
s.l2bus = L2XBar()
s.cpu.icache.mem_side = s.cpu.dcache.mem_side = s.l2bus.cpu_side_ports
s.l2 = Cache(tag_latency=10, data_latency=10, response_latency=10, mshrs=16, tgts_per_mshr=8, assoc=8, size="256KiB")
s.l2.cpu_side = s.l2bus.mem_side_ports
s.membus = SystemXBar()
s.l2.mem_side = s.membus.cpu_side_ports
s.cpu.createInterruptController()
s.system_port = s.membus.cpu_side_ports
s.mem = SimpleMemory(range=s.mem_ranges[0], latency="50ns")
s.mem.port = s.membus.mem_side_ports
s.workload = SEWorkload.init_compatible(program)
s.cpu.workload = Process(cmd=[program], output=output)
s.cpu.createThreads()
root = Root(full_system=False, system=s)
m5.instantiate()
e = m5.simulate(int(sys.argv[3])) if len(sys.argv) > 3 else m5.simulate()
limit = "limit" in e.getCause()
print(f"END {'limit' if limit else 'exit'} {e.getCode()} {m5.curTick() // 1000} {int(s.cpu.totalInsts())}", flush=True)
