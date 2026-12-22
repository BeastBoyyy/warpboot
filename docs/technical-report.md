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

On an RTX 4050 Laptop GPU, one emulated machine boots Linux to the shell in 18.2 s (46.7 M instructions,
2.6 MIPS), with console output identical to the reference. 320 machines boot Linux from scratch concurrently in
24 s before the copy-on-write pool (one ~2 GiB storage binding) is exhausted; 4,096 machines cloned from a booted
snapshot run a program concurrently. Bare-metal throughput reaches 7.6-8.2 G steps/s at 16,384 machines when
machines run the same code, about 10x less when every machine runs different code. The differential harness
compared both GPU cores and the reference over 2.84 x 10^9 steps (random programs, including live page-table changes, and a
Linux boot with shell input) with no mismatch.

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

**Totals.** `node bench/diff-total.ts` on the final cores (`bench/results/diff-total.md`), for each of the two GPU cores (§7): 8 batches of random
programs (1,024 machines without and with paging, 512 machines copy-on-write without and with paging; 8.19 x 10^8
steps) plus one machine booting Linux and running a typed shell loop (gzip, sha256sum, sort, md5sum, awk) for 600 chunks of 10^6 steps
(6 x 10^8 steps, prompt reached in chunk 46, guest busy in 4.67 x 10^8). Together **2,838,400,000 steps, 0 mismatches.** The Linux snapshot variant
of the determinism test passes as well (1.56 MB snapshot; console 0xf0461e68 and RAM hash 0x2063bb63 equal in
all three pages).

## 5. Performance

### 5.1 One machine

One machine runs warpmark (our integer benchmark) at about 3.4 M instructions per second on the RTX 4050
Laptop, about 290 ns per step. The reference interpreter on the CPU runs the same program at about 15-16 MIPS.
A single GPU lane sees the full latency of every dependent operation; this is the price of the design.

### 5.2 Many machines

`node bench/scaling.ts` measures aggregate steps per second for 1 to 16,384 machines (1.5 s after a 0.5 s
warm-up, budget 4,000 steps x 10 dispatches per submission):

| Machines | 1 | 16 | 64 | 256 | 1,024 | 4,096 | 16,384 |
|---|---|---|---|---|---|---|---|
| identical random program (M steps/s) | 2.87 | 43.8 | 162 | 648 | 2,610 | 7,545 | 8,163 |
| different random program per machine | 2.86 | 7.4 | 17.3 | 64.1 | 245 | 864 | 1,135 |
| warpmark, shared copy-on-write image | 3.00 | 44.7 | 159 | 635 | 2,543 | 7,030 | 7,631 |

Scaling is close to linear up to 1,024 machines (32 warps of 32 lanes cannot fill 20 SMs; 1,024 machines are
still latency-bound) and flattens between 4,096 and 16,384, when the SMs are full. With a different program on
every lane, a warp executes the union of its lanes' paths and throughput drops by about 10x; machines that run
the same code (as Linux clones mostly do) keep the GPU's lanes together.

### 5.3 What helped and what did not

Each change was measured before and after and kept only if it helped (`bench/results/optimizations.md`):

| Change | Effect | Kept |
|---|---|---|
| Machine state in private variables for a whole dispatch | 1.8x (1 machine) to 2.8x (64 and 256 machines) | yes |
| Registers in workgroup memory instead of a private array | +8% (1 machine), +3-4% (1,024), +10% on divergent programs | yes |
| Fetch cache (last fetch page) | +8-30% bare metal (1 to 256 machines) | yes |
| Pipelined readback (next batch queued before reading this one) | +3-7% | yes |
| One-entry fetch and data TLBs, store-snooped | 4-10% cost on bare metal; with the fetch cache 1.82x on the Linux boot (§6) | yes |
| Fixed large budgets instead of ~8 ms auto-tuning | up to +8% throughput, but long dispatches stall the page | auto-tune kept |
| 16-entry instruction-word cache in private memory | slower | no |
| Instruction line buffer in workgroup memory | slower (fetches already hit L1) | no |
| Interrupt check only on events (upper bound measured) | at most ~5% | not pursued |
| Dawn robustness off; FXC instead of DXC | no change; slower | no |

## 6. Linux

**Guest.** Linux 6.12.123 (allnoconfig plus a fragment: rv32, MMU, no FPU, no compressed instructions, 8250
UART, SBI console and timer, PLIC, initramfs built in) and a BusyBox 1.38.0 userland on musl, built by Buildroot
2026.11 on a GitHub Actions runner (`kernel/build.sh`). The kernel is entered in S-mode with a generated device
tree; no firmware runs.

**Boot.** From reset to the shell prompt takes 47.0 M instructions on the reference (5.6 s on the CPU, 8.4 MIPS)
and 46.7 M on the GPU (18.2 s, 2.57 MIPS; the GPU stops at a frame boundary after the prompt appears, hence the
small difference). The console text up to the prompt is identical (hash 0x337fc37c). In the page, a tab reaches
the prompt in 23-25 s including download and shader compilation, in Edge 159 and Chromium 161.

**Interactive use.** `tests/m5-interactive.test.ts` types into the real page through xterm.js: `uname -a`,
`ls /`, `cat /proc/cpuinfo` (reports `rv32ima_zicntr_zicsr_zifencei`, `sv32`), a C program compiled for the
guest (`hello`: counts primes), and a 300-character pipeline through `wc -c` with no dropped character.

**Address translation pays.** `node bench/linux-boot-ab.ts` boots Linux with the caches turned off one by one:

| Variant | Boot to prompt | MIPS |
|---|---|---|
| TLB + fetch cache (current) | 16.97-17.12 s | 2.73-2.76 |
| no TLB | 18.40-18.51 s | 2.52-2.54 |
| no fetch cache | 21.19-21.54 s | 2.17-2.21 |
| neither | 30.76-31.02 s | 1.51-1.52 |

**Many Linux machines.** Booting from scratch, every machine writes about 6.2 MB of private pages (kernel data,
page cache of the unpacked initramfs, page tables). 64, 256 and 320 machines all reach the shell in 24 s of
wall time, barely more than one machine needs, because the GPU was mostly idle with one machine. At 400
machines the pool runs out before any machine reaches the prompt, and all halt with the out-of-pool code (they
consume memory in lockstep). Starting from a snapshot taken at the prompt, each clone needs only the pages it
writes: 448 KiB after running `hello`, so 1,024 and 4,096 clones fit (`bench/results/linux-wall.log`).

## 7. Fault injection

Thousands of copies of one run, each with one flipped bit, are the workload that fits this design best, and it is measured in a
paper of its own (`paper/warpboot.pdf`, `docs/fault-study.md`). It uses a second core, `gpu/core-campaign.wgsl`, made for machines at different points of one program: all
common instructions share one straight path, and each lane has a 16-entry TLB. It is 1.7-1.9x faster there and 7-26% slower elsewhere
(`bench/results/optimizations.md`), so the page and the numbers in this report use the general core.

## 8. Related work

rvc (2021) first booted Linux in a GPU shader (an HLSL pixel shader in VRChat). ShaderEmu (2026) extends that
line with a desktop and NOMMU Linux. LinuxOnCUDA/Chimera (2026) boots hundreds of isolated NOMMU Linux machines
on CUDA, one per thread, verified by comparing boot logs between CPU and GPU builds; Vertigo (2026) runs one SMP
Linux machine with thousands of harts on CUDA. CPU emulators such as TinyEMU/JSLinux, mini-rv32ima and
riscv-rust show how small a Linux-capable RISC-V machine can be. We found no CPU emulator written for WebGPU;
the search is recorded in `docs/prior-art.md`. WarpBoot's contribution is the combination: a standard browser
API, MMU (Sv32) Linux, copy-on-write sharing across machines, and lockstep differential checking of the GPU
against a reference, including under live page-table changes.

## 9. Limits

- A single machine is slow (2.6 MIPS under Linux): a GPU lane exposes the full latency of every dependent
  step. The design pays off only with many machines.
- Fresh Linux boots are limited by the copy-on-write pool, which lives in one storage binding (about 2 GiB on
  this adapter): 320 machines on this GPU. Splitting the pool over several bindings is the obvious next step.
- RV32IMA only (no C, F, D), one hart per machine, console only; PMP not enforced; Svade instead of hardware
  A/D updates; no ASIDs. Guest time is counted in steps, so the guest clock runs at emulation speed.
- Measured on one GPU (NVIDIA RTX 4050 Laptop) and in Chromium-based browsers on Windows; other GPUs, Firefox,
  Safari and other host systems are untested. CI covers the GPU tests only on SwiftShader.
- The reference interpreter was written by us as well; the differential harness cannot catch a misreading of
  the specification that both share. The riscv-arch-test suite was not run.

## 10. Reproducing

Every table above names the script that produced it. `HANDOVER.md` lists all commands; `npm test` runs the
test suite (GPU tests need a WebGPU-capable GPU; CI runs the GPU tests on SwiftShader).
