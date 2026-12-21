# WarpBoot: a RISC-V Linux computer in WebGPU compute shaders

*Technical report, December 2026. All numbers come from scripts in `bench/` and `tests/` in this repository;
hardware: NVIDIA GeForce RTX 4050 Laptop GPU (6 GB, driver 621.14), Intel Core i5-13450HX, Windows 11,
Chromium 161 headless (Dawn D3D12 backend, DXC) unless stated.*

## Abstract

WarpBoot emulates a complete 32-bit RISC-V computer (RV32IMA, Zicsr, Zifencei, machine/supervisor/user modes,
Sv32 paging, CLINT, PLIC, 8250 UART, SBI) in a WGSL compute shader. One GPU thread runs one machine. The same
shader boots an unmodified Linux 6.12 kernel with a BusyBox userland to an interactive shell in a browser tab,
and runs thousands of independent machines at once, sharing RAM copy-on-write. A TypeScript reference
interpreter of the same machine is run in lockstep with the GPU by a differential harness that compares
complete machine state every chunk and bisects any difference to the first diverging instruction. This report
describes the design, how it is verified, what it costs, and where it stops.

<!-- REPORT-ABSTRACT-NUMBERS -->

## 1. Why a GPU is the wrong shape, and what to do about it

An instruction-set interpreter is a long chain of dependent steps (fetch, decode, branch on the opcode, read
registers, maybe touch memory, write back) with unpredictable control flow. GPUs hide latency with
parallelism across thousands of threads executing the same instruction; one thread on its own sees the full
latency of every memory access and every branch. WGSL adds constraints of its own: no 64-bit integers, no
recursion, no pointers into storage beyond function arguments, no way to wait for the host inside a dispatch,
and a watchdog (on Windows, the 2 s TDR) that kills long dispatches.

WarpBoot does not try to make one emulated hart fast. It makes one thread a whole, self-contained machine
that can run for a bounded number of steps without the host, and gets throughput from running many machines,
the way a GPU wants to be used. The host is reduced to moving console bytes.

## 2. The machine

- **ISA**: RV32I + M + A, Zicsr, Zifencei; M, S and U privilege modes; exceptions and interrupts with
  delegation (`medeleg`/`mideleg`); `misa` = RV32IMASU.
- **Memory**: RAM at 0x80000000 (size per machine); Sv32 page tables with Svade semantics (a clear A bit, or a
  clear D bit on a store, raises a page fault instead of being set by hardware; Linux handles this). Misaligned
  loads and stores are performed (byte by byte); misaligned atomics trap.
- **Devices**: CLINT (`mtime` is the step counter, `mtimecmp`, `msip`), a PLIC with one source (the UART) and
  two contexts (M, S), an 8250/16550-compatible UART whose transmit and receive sides are ring buffers shared
  with the host.
- **Firmware**: there is none. S-mode `ecall`s are answered by the machine itself (legacy console/timer/
  shutdown calls, base, TIME, IPI, RFENCE, SRST), so Linux is entered directly in S-mode with `a1` pointing at
  a device tree we generate in TypeScript (`ref/dtb.ts`, flattened device tree v17).
- **Time** is the number of steps (instructions plus traps), at a nominal 10 MHz. `wfi` with the timer armed
  jumps time forward to `mtimecmp`. Nothing depends on wall-clock time, so every run is a function of its
  inputs (program, RAM size, and the step at which each console byte arrives).

## 3. Running it on a GPU

**State.** Each machine is 96 32-bit words (registers, CSRs, device registers, bookkeeping) in one state
buffer; the layout is generated from one table (`ref/layout.ts`) shared by the reference and the shader. At
the start of a dispatch a thread copies its machine's words into private variables (registers into workgroup
memory, see §5.3) and writes them back at the end.

**Dispatch.** The host dispatches all machines with a step budget, reads back the state buffer (a copy plus
`mapAsync`), and repeats. The budget is tuned so one dispatch takes about 8 ms; the next batch is queued before
the previous one is read back, so the GPU does not wait for the host.

**Console.** Each machine has an 8 KiB transmit ring and a 1 KiB receive ring in an IO buffer. The guest's UART
writes advance the transmit head; when the ring is full the instruction stalls (it is retried next dispatch and
no step is counted, so stalls do not change the program's timing). The host writes only the words it owns
(transmit tail, receive head and data), so no word is written by both sides. The state words carry copies of
the ring heads, so the host fetches ring data only from machines that printed.

**Memory sharing.** All machines can share one base RAM image. A per-machine page map points each 4 KiB page
either at the base image or at a page in a pool; the first store that changes a shared page takes a pool page
with an atomic counter and copies it. A store that writes the value already there does not copy. When the
pool runs out the machine halts with a distinct code instead of corrupting memory.

**Address translation.** Without help, every instruction fetch in a paged guest costs a two-level page-table
walk. WarpBoot caches the last translation for fetches and for data, and the page of the last fetch together
with its RAM index (so fetches within a page skip both translation and the copy-on-write lookup). The caches
are invisible to the guest: an entry is dropped by any store to a page its page-table entries were read from,
by `satp` writes, privilege changes and page copies. The reference has no caches at all, so the differential
harness checks that the caches change nothing.

## 4. Verification

**Reference.** `ref/machine.ts` is a straightforward interpreter of the same machine. It passes the 83
rv32ui/um/ua/mi/si tests of riscv-tests (physical-memory environment); so does the shader.

**Differential harness.** `gpu/diff.ts` runs N machines on the GPU and on the reference, `chunk` steps at a
time, and compares all state words, the IO rings, and a RAM hash computed on the GPU (FNV-1a over 4 KiB chunks).
On a mismatch it restores the last matching checkpoint, bisects to the first diverging step on a one-machine
GPU instance, and prints the reference's last 16 instructions with privilege levels. Inputs are random
programs (`ref/randprog.ts`) that loop forever over a random body: every instruction class, illegal words,
misaligned jumps and accesses, atomics and LR/SC, CSR traffic over most machine and supervisor CSRs, `ecall`,
`ebreak`, `mret`, `sret`, `wfi`, fences, and accesses to the UART, CLINT and PLIC; a paging mode adds live Sv32
tables that the program rewrites (including the PTE of the superpage it is executing from) while running
translated in S and U mode. The Linux boot is checked the same way (§6.2).

**The harness must catch real bugs.** Three planted bugs are part of the test suite and are found: a MULHU
off by one for one operand value, a TLB that ignores stores to page tables, and a fetch cache that survives
`mret`/`sret`. The full random run also found a real one early on: the shader used 0xffffffff as a "no device
answered" sentinel for MMIO reads, so reading `mtimecmp` after it had been set to 0xffffffff raised a bogus
access fault.

**Determinism and snapshots.** A snapshot is the state words, IO rings and the RAM pages that differ from the
boot image, deflated. `tests/m7-snapshot.test.ts` boots a guest with a fixed budget, snapshots it, plays an
input script (bytes typed at fixed frames), and compares against (a) a fresh browser page that restores the
snapshot and plays the same script and (b) a fresh page that boots from scratch with the same schedule: the
console, all state words and the RAM hash must be identical.

<!-- REPORT-DIFF-TOTAL -->

## 5. Performance

### 5.1 One machine

One machine runs warpmark (our integer benchmark) at about 3.4 M instructions per second on the RTX 4050
Laptop, about 290 ns per step. The reference interpreter on the CPU runs the same program at about 15-16 MIPS.
A single GPU lane sees the full latency of every dependent operation; this is the price of the design.

### 5.2 Many machines

<!-- REPORT-SCALING -->

### 5.3 What helped and what did not

Each change was measured before and after and kept only if it helped (`bench/results/optimizations.md`):

| Change | Effect | Kept |
|---|---|---|
| Machine state in private variables for a whole dispatch | 1.8x (1 machine) to 2.8x (64 and 256 machines) | yes |
| Registers in workgroup memory instead of a private array | +8% (1 machine), +3-4% (1,024), +10% on divergent programs | yes |
| Fetch cache (last fetch page) | +8-30% bare metal (1 to 256 machines) | yes |
| Pipelined readback (next batch queued before reading this one) | +3-7% | yes |
| One-entry fetch and data TLBs, store-snooped | small cost on bare metal; the gain is under Sv32 (§6) | yes |
| Fixed large budgets instead of ~8 ms auto-tuning | up to +8% throughput, but long dispatches stall the page | auto-tune kept |
| 16-entry instruction-word cache in private memory | slower | no |
| Instruction line buffer in workgroup memory | slower (fetches already hit L1) | no |
| Interrupt check only on events (upper bound measured) | at most ~5% | not pursued |
| Dawn robustness off; FXC instead of DXC | no change; slower | no |

## 6. Linux

<!-- REPORT-LINUX -->

## 7. Related work

rvc (2021) first booted Linux in a GPU shader (an HLSL pixel shader in VRChat). ShaderEmu (2026) extends that
line with a desktop and NOMMU Linux. LinuxOnCUDA/Chimera (2026) boots hundreds of isolated NOMMU Linux machines
on CUDA, one per thread, verified by comparing boot logs between CPU and GPU builds; Vertigo (2026) runs one SMP
Linux machine with thousands of harts on CUDA. CPU emulators such as TinyEMU/JSLinux, mini-rv32ima and
riscv-rust show how small a Linux-capable RISC-V machine can be. We found no CPU emulator written for WebGPU;
the search is recorded in `docs/prior-art.md`. WarpBoot's contribution is the combination: a standard browser
API, MMU (Sv32) Linux, copy-on-write sharing across machines, and lockstep differential checking of the GPU
against a reference, including under live page-table changes.

## 8. Limits

<!-- REPORT-LIMITS -->

## 9. Reproducing

Every table above names the script that produced it. `HANDOVER.md` lists all commands; `npm test` runs the
test suite (GPU tests need a WebGPU-capable GPU; CI runs the GPU tests on SwiftShader).
