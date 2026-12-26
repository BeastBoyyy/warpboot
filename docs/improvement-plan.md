# What holds WarpBoot back, and what to do about it

2026-12-23. Speeds were measured on the RTX 4050 laptop (i5-13450HX, 16 threads), one run each. The translator behind them is a
throwaway prototype in `build/translate-study/` (not committed).

State of the work: [whats-left.md](whats-left.md).

## Summary

1. **Both engines interpret, and that is the root of most other problems.** They decode every instruction again each time it runs.
   A prototype that translates the guest program first was 7 to 21 times faster on the GPU and 16 to 19 times faster on the CPU.
2. **The paper's speedup would probably not survive a good CPU baseline.** On our benchmark a translating CPU beats today's GPU core,
   even when all machines run in step.
3. **The fault model does not describe real hardware faults**, so the outcome tables cannot be used as reliability advice.
4. **The guest cannot run real software.** One missing extension (C) stands between it and an Alpine Linux with Python and git.
5. **The evidence is thin**: one laptop, and a reference model that we wrote ourselves.
6. **Nobody can try it without installing a toolchain.**

## The key experiment: interpret or translate?

The prototype turns a RISC-V program into straight-line code, once as a WGSL shader and once as C. It ran `warpmark-loop`, our bare-metal
benchmark. Registers and all RAM equalled the reference at four stopping points on the GPU and at one on the CPU.

| Million steps per second | Interpreter (today) | Translated | Gain |
|---|---|---|---|
| CPU, 1 thread | 143 | 2,348-2,482 | 16-17x |
| CPU, 16 threads | 1,226 | 21,473-23,288 | 18-19x |
| GPU, 1 machine | 3.5 | 74 | 21x |
| GPU, 1,024 machines in step | 2,917 | 39,232 | 13x |
| GPU, 4,096 machines in step | 8,593 | 59,593 | 6.9x |
| GPU, 1,024 machines at different points | 1,026 (campaign core) | 7,985 | 7.8x |
| GPU, 4,096 machines at different points | not measured | 28,766 | |

What follows from it:

- Today's GPU core at its best (8,593) is slower than a translating CPU (23,288). **The GPU has to translate too, or it has no speed argument.**
- With both translated, the GPU leads by 2.6x in step and 1.2x out of step, and only with thousands of machines. Interpreted, it leads by 7x in step.
- **This is a best case.** The program is small, has hot loops, and uses no Linux, no paging and no interrupts. Linux will gain less.

Can it work for Linux?

- **Hot code is small enough.** Our ten workloads run 57,000-66,000 distinct instructions each, but 4,300-9,600 of them make up 90% of the steps
  (80% needs only 1,200-4,200).
- **Estimate, not a measurement:** if 90% of the steps ran 8-13 times faster and the rest stayed as it is, the whole would be about 5 to 6 times faster.
- **Compiling is the obstacle, and it looks solvable.** The full shader took 60 s to compile. A smaller version, with the slow memory path
  removed, took 9.2 s as one shader and 0.8 s as 16 shaders compiled at once. That version was only compiled, not run. The price of splitting is
  unknown: a machine must wait until the shader that holds its code runs.

## The problems, most important first

### 1. Both engines interpret

- **Fix, CPU first:** a block cache, then translation of hot blocks to machine code (for example with Cranelift). Keep the interpreter for rare
  instructions and for stopping at an exact step.
- **Fix, GPU:** translate the hot blocks of the golden run in advance, compile them as several shaders in the background, and leave everything else to the
  present core. A fault campaign suits this well, because latent machines follow a path that is known beforehand.
- **Hard parts:** exact step counts (checkpoints fall inside blocks), interrupts, page-table changes, and code that a flipped bit has changed.
- **Stop if:** the GPU gains less than 3x on `sha256` under Linux.

### 2. The paper compares against a weak CPU engine

- Our engine reaches 85-117 MIPS on one thread on two of our Linux workloads (`awk`, `sha256`). A 2025 paper reports 407 MIPS for a RISC-V *interpreter*, about 1.65 times Spike [1].
- The paper names this limit, but its main result (1.21x for registers, 2.77x for memory) depends on it.
- **Fix:** rerun the campaigns after step 1 with both sides translated, and publish whatever comes out. Do not submit the paper before that.

### 3. Most register-fault work cannot use the GPU

- Strayed runs stay on the CPU, so the gain is capped at `1 / (1 - latent share)`. For registers the latent share is 18-35% in nine of ten programs.
- **Fix to test:** translated code, thousands of strays at once, sorted by program position. The 28,766 above suggests that strays could be worth running on
  the GPU. That number comes from healthy machines at different points; real strays run rarer code.
- **Stop if:** 4,096 real strays run slower than on the translated CPU.

### 4. The fault model says little about real hardware

- We flip bits in architectural registers and RAM. Papadimitriou and Gizopoulos (ISCA 2021) show that injection at this level gives distorted results: when two
  programs are compared, it often ranks them the opposite way to a full analysis that includes the microarchitecture [2].
- So "the stack pointer is the most dangerous register" is true of our model, not of a chip.
- **Fix:** add faults in the *results* of instructions, as a defective arithmetic unit would produce them, with error patterns taken from gate-level simulation. Recent work on
  silent data corruption combines gate-level models with gem5 in this way [3]. Check a sample against gem5.
- **Until then:** present the project as a fast engine for campaigns, not as a source of reliability figures.

### 5. The guest cannot run real software

- It has BusyBox only: no Python, no package manager, no disk, no network.
- Mainstream distributions do not help. Debian targets 64-bit RISC-V only [4], Fedora builds for RV64GC [5], and Ubuntu needs RVA23 since 25.10 [6]. WGSL has no 64-bit integers [7].
- **An unofficial Alpine port for 32-bit RISC-V exists** [8]. It needs `rv32imac` with software floating point, which is exactly our machine plus the C extension. Its author reports
  Python 3, git, gdb and cmake, and its package server answered today.
- **Risk:** it is one person's project, with no licence file that GitHub recognises. We could build the packages ourselves from its patches.
- **Fix:** add the C extension to all four cores (TypeScript, Rust, two WGSL), then a block device, then more RAM.
- This makes the README's roadmap line about "stock distributions" true only for Alpine; it should say so.

### 6. The agent environment has strong competitors

- It runs on the CPU engine, so the GPU gives it nothing. Even `true` costs 2.4 million instructions (26 ms).
- Forking takes 0.3 ms with a reused machine and 19 ms with a new one. Projects based on Firecracker report about 0.8 ms per fork, with full-speed x86 Linux (their own figures) [9].
- **What we have that they do not advertise:** the same commands give the same machine bit for bit, sleeping costs no time, and it runs without virtualization.
- **Fix:** build on exact repeatability (replay, comparing two runs, finding the first difference), after problems 1 and 5. Do not compete on speed.

### 7. The evidence is thin

- **One laptop.** Nothing was measured on AMD, Intel, Apple or a desktop GPU.
- **Our own reference.** A misreading of the RISC-V manual could be in all our engines. The official certification tests were rewritten in April 2026 (ACT 4.0): they now check
  themselves, take expected results from the official Sail model, and were validated on Spike, QEMU and Whisper [10]. We have not run them.
- **Gaps in CI:** the Linux guest, the Python client, the sessions and the swarm page are not tested on GitHub.
- **Fix:** run ACT 4.0, let volunteers run a benchmark page on their GPUs, and download the guest image in CI.

### 8. Nobody can try it

- No live demo; the repository has no stars and GitHub counts one visitor in the last 14 days. Using it from Python needs Rust, Node and a clone.
- **Fix:** switch on GitHub Pages (the workflow exists), then publish a Python package with a built engine inside.

## Order of work

| Step | What | Why now | Done when |
|---|---|---|---|
| 1 | Live demo; guest, Python and session tests in CI | small, and protects all later steps | the link works, CI is green |
| 2 | ACT 4.0 on all cores | finds shared mistakes before translators copy them | passes, or bugs fixed |
| 3 | Translating CPU engine | fixes the baseline, speeds up campaigns and agents | at least 5x on the ten workloads, 0 mismatches |
| 4 | GPU translation of golden-run code | decides whether the GPU still has a purpose | at least 3x on `sha256` under Linux |
| 5 | Campaigns again, with strays on the GPU | the new main result, good or bad | new tables, 0 mismatches |
| 6 | C extension and Alpine | real software in the guest | Python runs in the guest |
| 7 | Defective-unit faults, checked against gem5 | makes the fault results mean something | rankings compared |

Steps 3 and 4 are the milestone. If step 4 fails, the honest result is that a GPU does not pay for this kind of work, which is still worth publishing.

## Not worth doing now

- **More than 320 fresh boots at once:** clones of a snapshot already reach 4,096.
- **Several cores per machine, or 64-bit:** large work that fixes none of the problems above.
- **F and D extensions:** the 32-bit Alpine port uses software floating point.
- **More tuning of the interpreter shader:** past attempts gained 3-10% each.

## What was not checked

- QEMU is not installed here, so no direct comparison with it.
- Of the sources, only [2] was opened as a full document (abstract, introduction and conclusion read) and [8] as its README. The others were read as search excerpts.
- We did not search for earlier work on translating a guest system to GPU code beyond Trail of Bits (2020), who translate ARM programs to GPU code ahead of time and report about
  5 times the CPU fuzzer's throughput per dollar, by their own account not a fair comparison [11]. Do not call translation new.

## Sources

1. [Fast interpreter-based ISS, DATE 2025](https://ics.jku.at/files/2025DATE_Fast_Interpreter-based_ISS.pdf)
2. [Demystifying the System Vulnerability Stack, ISCA 2021](https://www.ceid.upatras.gr/webpages/faculty/gpapad/assets/papers/isca2021_papadimitriou.pdf)
3. [Veritas, HPCA 2025](https://www.ceid.upatras.gr/webpages/faculty/gpapad/assets/papers/hpca2025_chatzopoulos.pdf); [From Gates to SDCs, DATE 2025](https://www.ceid.upatras.gr/webpages/faculty/gpapad/assets/papers/date2025_chatzopoulos.pdf)
4. [V8 mailing list on 32-bit RISC-V, 2025](https://www.mail-archive.com/v8-dev@googlegroups.com/msg162665.html)
5. [Fedora on RISC-V, FOSDEM 2026](https://fosdem.org/2026/events/attachments/SQGLW7-fedora-on-riscv/slides/266759/fedora-ri_x3tr93d.pdf)
6. [Canonical and Ubuntu RISC-V](https://ubuntu.com/blog/canonical-and-ubuntu-risc-v-a-2025-retro-and-looking-forward-to-2026)
7. [What's new in WebGPU, December 2026](https://developer.chrome.com/blog/new-in-webgpu-157-160)
8. [alpine-riscv32](https://github.com/naelolaiz/alpine-riscv32)
9. [Zeroboot](https://raw.githubusercontent.com/zerobootdev/zeroboot/main/README.md)
10. [riscv-arch-test changelog](https://github.com/riscv/riscv-arch-test/blob/act4/CHANGELOG.md)
11. [Trail of Bits, 2020](https://blog.trailofbits.com/2020/10/22/lets-build-a-high-performance-fuzzer-with-gpus/)
