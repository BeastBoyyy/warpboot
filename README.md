<p align="center"><img src="docs/media/header.svg" alt="WarpBoot" width="900"></p>

<p align="center">
  <a href="https://github.com/BeastBoyyy/warpboot/actions/workflows/ci.yml"><img src="https://github.com/BeastBoyyy/warpboot/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-blue.svg" alt="MIT licence"></a>
  <img src="https://img.shields.io/badge/WebGPU-WGSL-8a2be2" alt="WebGPU / WGSL">
  <img src="https://img.shields.io/badge/RISC--V-RV32IMAC%20%2B%20Sv32-orange" alt="RV32IMAC + Sv32">
</p>

**WarpBoot is a RISC-V computer emulated entirely in WebGPU compute shaders: it boots a real Linux kernel to
an interactive shell in a browser tab, runs thousands of independent machines on one GPU, and uses them to find out what a flipped bit
does to a whole computer.**

<p align="center"><b><a href="https://beastboyyy.github.io/warpboot/">Try it in your browser</a></b> (needs WebGPU; <a href="https://beastboyyy.github.io/warpboot/faults.html">fault lab</a>, <a href="https://beastboyyy.github.io/warpboot/swarm.html">agent swarm</a>)</p>

<p align="center"><img src="docs/media/hero.gif" alt="Linux booting to a shell on the GPU in a browser tab, then 1,024 Linux machines answering hello" width="880"></p>
<p align="center"><sub>Real time, not sped up: one machine boots Linux 6.12 to a shell on the GPU (Edge/Chromium, RTX 4050 Laptop),
then 1,024 machines cloned from a booted snapshot all get <code>hello</code> typed to them at once (F2). Full-quality MP4 in the release.</sub></p>

A GPU is the wrong shape for an emulator. An interpreter is one long chain of dependent, branchy steps; a GPU
wants thousands of identical, independent threads and punishes divergence, has no 64-bit integers in WGSL, no
recursion, no interrupts and no way to call back to the host in the middle of a dispatch. WarpBoot accepts
that: one GPU thread is one whole machine (RV32IMA, optionally C, M/S/U modes, Sv32 virtual memory, CLINT timer, PLIC,
8250 UART, and the SBI firmware interface built into the machine), the host only moves console bytes, and
the throughput comes from running many machines side by side, sharing one RAM image copy-on-write. Every
instruction the GPU runs can be checked against a TypeScript reference interpreter in lockstep; the harness
finds the first diverging step and prints the instructions that led there.

## Quickstart

Needs Node.js 24+, git, and a browser with WebGPU (Chrome or Edge 113+ on Windows, macOS or ChromeOS; on Linux
Chrome with `--enable-unsafe-webgpu`). Tested on Windows 11 with Edge 159 and Chromium 161.

```sh
git clone https://github.com/BeastBoyyy/warpboot && cd warpboot
npm ci
npm run fetch-guest          # downloads the Linux image (kernel + BusyBox initramfs) from the latest release
npm run dev                  # opens http://localhost:5173
```

Verified word for word on a fresh clone by `node bench/quickstart.ts` (2026-12-22: Edge 159 with default flags
reached the Linux prompt 25 s after opening the page, with a full boot; `bench/results/quickstart.log`).

The page resumes a Linux machine that has already booted, so the shell is there in a few seconds, and then is an ordinary
terminal. **Watch it boot** (`?boot`) starts from reset instead (about 18 s to the shell on an RTX 4050 Laptop). **Save snapshot** / **Load snapshot** store and restore the whole machine. If the status line says no
WebGPU adapter was found, the browser has WebGPU off or the GPU is blocklisted (in Chromium, `chrome://gpu`).

Other pages (all but the second and the last are linked in the header):

- `?wall=1024&snapshot=./booted.snap`: 1,024 Linux machines cloned from a booted snapshot; click a cell to talk
  to that machine, press F2 to type to all of them.
- `?wall=1024&elf=./warpmark-loop.elf&ram=1`: 1,024 bare-metal machines running our benchmark.
- `swarm.html`: the **agent swarm**. Eight simulated agents repair a script in four rounds, and every attempt is tested in 128 Linux
  computers at once. Click a square to go into that computer and see why the test failed. The scripts were written in advance; the runs
  are real. (Different inputs put the computers out of step, so this shows many machines at once, not a speed-up over a CPU.)
- `faults.html`: the **fault lab**. A thousand copies of one Linux computer, each with one flipped bit, on your GPU;
  click a square to see what its flip did.
- `harness.html?plant=mulhu`: the differential harness catching a planted bug.
- `?elf=./hello.elf&ram=1`: bare metal, no kernel needed.

Hosted copy: <https://beastboyyy.github.io/warpboot/> (GitHub Pages, `.github/workflows/pages.yml`).

Tests: `npx playwright install chromium`, then `npm test` (GPU tests open headless Chromium on the real GPU).
Building the guest from source (Buildroot + Linux, ~1 h on a GitHub runner): `kernel/build.sh` (Linux host) or
the `kernel` workflow. See [HANDOVER.md](HANDOVER.md) for every command.

## Flip a bit, see what breaks: fault injection on the GPU

What does a computer do when one bit flips in a register or in memory? The way to find out is to run it thousands of times with a
different flip each time. WarpBoot does that with whole Linux computers, split between the CPU and the GPU.

> **These speedups are out of date.** They compare the GPU with our old CPU interpreter. The CPU engine now translates guest code and is 3.4x to 6.9x
> faster on these programs; against it, adding the GPU makes register campaigns slightly *slower* (0.89x to 0.96x). The campaigns are being
> run again: [what is left to do](docs/whats-left.md). The outcomes and the split into latent and strayed machines do not depend on the CPU engine.

**The finding.** A faulty machine is in one of two states. *Latent*: some data is wrong, but it still executes the same
instructions as the fault-free machine. *Strayed*: it is on another path. Latent machines can run together on a GPU by the thousand;
strayed ones cost about 6x as much as healthy copies and belong on the CPU. A campaign can gain at most `1 / (1 - latent share)` from the GPU,
and the measured gains follow that curve:

<p align="center"><img src="docs/media/fault-speedup.svg" alt="speedup of CPU + GPU over 16 CPU threads against the share of latent steps, with the theoretical limit" width="560"></p>

| Ten programs under Linux, median of 3 runs | 16 CPU threads | same threads + GPU | Speedup | Range over programs |
|---|---|---|---|---|
| register flips, 16,384 per program | 228 s | 189 s | **1.21x** | 1.05x-2.06x |
| memory flips, 1,000,000 per program | 385 s | 139 s | **2.77x** | 2.05x-3.70x |

All outcomes agree between the two: 216,120 simulated faults, three runs each, **0 mismatches**, and 200 of them replayed on the TypeScript
reference. The GPU *alone* is about 6-8x slower than the CPU at this job, and small campaigns (4,096 faults) gain nothing.

<p align="center"><img src="docs/media/fault-outcomes.svg" alt="outcomes of register and memory flips for ten programs" width="820"></p>

The programs are real ones on real data (handwritten-digit recognition, gzip, SHA-256, word counts and awk on a novel and a dataset, and five Embench
programs). 63.5% of register flips vanish without a trace; 3.6% silently corrupt the output, but 25% do in `sha256`; 99% of flips in the
stack pointer are fatal. Of five hypotheses [written down beforehand](docs/fault-study-plan.md), two failed: taken as they come, faulty machines do *not*
keep a GPU in step (17-28% of full speed, we expected 50%), and flips during kernel code are *not* more often fatal than in user code.

- Try it: open `faults.html`, the **fault lab**, in the running page. Every square is a Linux computer with one flipped bit:

<p align="center"><img src="docs/media/fault-lab.png" alt="the fault lab: 1,024 Linux computers, each with one flipped bit, coloured by what the flip did" width="820"></p>

- How it works and how to reproduce it: [docs/fault-study.md](docs/fault-study.md). All tables: [summary](bench/results/faults/summary.md).
- Paper: [paper/warpboot.pdf](paper/warpboot.pdf). What was known before, and what we did not find: [docs/prior-art.md](docs/prior-art.md).

## Use a machine from a program

A script, or an agent, can run commands in the Linux guest, save the whole machine, and continue from the saved state as often as
it likes. This runs on the native CPU engine, which translates guest code to x86-64, not on the GPU (`cargo build --release` in `native/`, then Node):

```ts
import { Session } from './native/session.ts';

const s = await Session.boot({ files: [{ path: 'log', data: 'ok\nERROR disk\nok\n' }] });
await s.exec(0, 'cd /tmp && grep ERROR /log > found');
const before = await s.snapshot(0);

// Two different next steps from exactly the same state, side by side.
const a = await s.fork(before), b = await s.fork(before);
const [x, y] = await Promise.all([s.exec(a, 'wc -l < found'), s.exec(b, 'rm found; cat found')]);
console.log(x.code, x.out, y.code, y.out);  // 0 "1", 1 "cat: can't open 'found': ..."
s.end();
```

The same commands from the same snapshot give the same output, the same step count and the same machine, bit for bit
(`tests/session.test.ts`), so a different result comes from a different command. A sleeping guest skips
ahead, so `sleep 600` does not take ten minutes. A fork copies only the pages that differ. The guest has BusyBox and no network. A command is root in its machine and could fake its own exit code, so check a result with
`check`, which runs a command in a new shell that earlier commands cannot have changed.

**Python and git in the guest.** `node scripts/fetch-alpine.mjs` puts together an Alpine Linux system with Python 3.14, SQLite and git, and
`Session.boot({ alpine: true })` (in Python `Session(alpine=True)`) starts it: about 1.3 s to the prompt. The packages come from
[an unofficial port of Alpine to 32-bit RISC-V](https://github.com/naelolaiz/alpine-riscv32), one person's project without a licence; the script
downloads them to your computer, and nothing of it is in this repository or its releases. There is still no network.

### An environment for agents (Python)

`python/` has a client with the same operations and an environment in the style of Gymnasium. It needs only Python 3.10+, and Node to prepare the machine.

```python
import random
from warpboot import Env, Session
from tasks import TASKS          # ten operations tasks; every seed is another variant

with Session() as s:
    env = Env(s, TASKS["broken_config"](random.Random(0)))
    prompt, _ = env.reset()
    observation, reward, terminated, truncated, info = env.step("sh /work/app/start.sh")
    other = env.at(0)            # a second attempt, from exactly the state after step 0
```

After every step a check that the agent never sees runs in a fork of the machine, so it changes nothing, and gives reward 1 when the
task is solved. The tasks: find the hosts with the most errors in a log, repair a configuration, clean up old logs, stop a worker that a
supervisor restarts, replace a leaked key, join two CSV files, fix permissions, find the first failure across several logs, restore the newest
backup that is whole, write a log rotation script. `python -m unittest discover python` solves all of them. The check runs in a shell where
no command of the agent ever ran. But the agent is root in its machine, so it may have other ways to fool the check, for example replacing the programs that the check uses
(`/bin/busybox`) or tampering with that shell from outside. Do not treat a reward as proof against an agent that tries to cheat.

## How it works

One compute dispatch runs every machine for up to a budget of steps. The page reads back the state buffer,
moves console bytes, and dispatches again; the budget is tuned so one dispatch takes about 8 ms.

```mermaid
flowchart LR
  subgraph Page["Page (TypeScript)"]
    K[keyboard] --> RXQ[RX queue]
    TERM[xterm.js]
    RUN[Runner: budget auto-tune, pipelined readback]
  end
  subgraph GPU["GPU (WGSL compute)"]
    D["dispatch: thread m runs machine m<br/>for up to BUDGET steps"]
    ST[(state buffer<br/>96 words / machine)]
    RAM[(RAM buffer<br/>base images + COW pool)]
    IO[(IO buffer<br/>TX 8 KiB / RX 1 KiB rings)]
  end
  RUN -- "queue.submit" --> D
  D <--> ST
  D <--> RAM
  D <--> IO
  ST -- "copy + mapAsync<br/>(TX head, RX tail, PC, HALT...)" --> RUN
  IO -- "TX bytes of machines that printed" --> TERM
  RXQ -- "writeBuffer RX data + head" --> IO
```

Inside a dispatch each thread loads its machine into private variables, then loops: timer and interrupt check,
fetch (through the TLB/fetch cache), decode, execute, trap; WFI fast-forwards time to the next timer
interrupt. Time is counted in steps (instructions plus traps), so a run is a pure function of its inputs.

```mermaid
flowchart TD
  A[load state into private vars] --> B{steps < budget<br/>and not halted?}
  B -- no --> Z[save state]
  B -- yes --> C{interrupt pending<br/>and enabled?}
  C -- yes --> T[trap: mcause/scause, xepc, xtval,<br/>delegation via mideleg/medeleg]
  C -- no --> F[fetch: fetch cache → TLB → Sv32 walk]
  F -- page/access fault --> T
  F --> E[decode + execute]
  E -- exception --> T
  E -- "ECALL from S (SBI)" --> S[built-in SBI: console, timer, IPI,<br/>remote fence, reset]
  E -- "TX ring full" --> Z
  T --> B
  S --> B
  E --> B
```

Many machines share one RAM image. A machine's page map points either at the shared base page or at a page
of its own in the pool; the first store that changes a shared page copies it (an atomic counter hands out pool
pages). Stores that write the value already there copy nothing.

```mermaid
flowchart LR
  subgraph RAMbuf["RAM buffer (one storage binding)"]
    BASE["base image (e.g. kernel + initramfs, or a booted snapshot)"]
    POOL["copy-on-write pool: 4 KiB pages handed out by atomicAdd"]
  end
  M0["machine 0 page map"] -- "page untouched" --> BASE
  M0 -- "page written" --> POOL
  M1["machine 1 page map"] --> BASE
  M1 --> POOL
```

**Correctness.** `ref/` is a plain TypeScript interpreter of the same machine, sharing the state layout. The
harness runs N machines on both, compares registers, CSRs, IO rings and a RAM hash (computed on the GPU) every
chunk, and on a mismatch bisects to the first diverging step and prints the reference trace. Random programs
cover every instruction class, traps, privilege changes, CSRs, devices, and (in paging mode) live Sv32 page
tables that the program itself rewrites. Here it catches a planted MULHU bug among 1,024 machines:

<p align="center"><img src="docs/media/harness.gif" alt="the differential harness catching a planted bug" width="880"></p>

## Results

All numbers below come from the scripts named with them, rerun from a clean build on 2026-12-22
([bench/results/clean-rerun.md](bench/results/clean-rerun.md)). Hardware: NVIDIA GeForce RTX 4050 Laptop GPU
(6 GB, driver 621.14), Intel Core i5-13450HX, Windows 11, Chromium 161 headless unless stated.

**Linux on one machine** (`node bench/boot-ref.ts`, `node --test tests/m4-linux.test.ts`): from reset to the
`root@warpboot:~#` prompt.

| | Reference interpreter (TypeScript, CPU, Node 24) | WarpBoot (WGSL, GPU) |
|---|---|---|
| Instructions to the prompt | 47.0 M | 46.7 M |
| Wall time | 4.7 s | 17.9 s |
| Emulated MIPS | 10.0 | 2.61 |
| Console up to the prompt | hash 0x337fc37c | hash 0x337fc37c (identical) |

In the page with `?boot`, from opening the tab (including download and shader compilation, ~4 s) to the prompt takes 22-23 s
(browser matrix below). Without the TLB and fetch cache the same GPU boot takes 32 s instead of 17 s
([optimizations](bench/results/optimizations.md#under-linux-tlb-and-fetch-cache)).

**Many Linux machines** (`node bench/linux-wall.ts boot|clones N`, page `?wall=N`; `node --test tests/m6-wall-linux.test.ts`):

| Machines | Workload | Outcome | Time | Private RAM per machine | Aggregate MIPS (status line at the end) |
|---|---|---|---|---|---|
| 64 / 256 / 320 | boot Linux from scratch, all at once | all reach the shell | 24 s | 6.2 MB | 114 / 465 / 555 |
| 400 | boot Linux from scratch | **all run out of pool** and halt (copy-on-write pool ~2 GiB, one binding) | | | |
| 64 / 256 / 1,024 / 4,096 | clones of a booted snapshot each run `hello` | all print the right answer | within 2 s (checked every 2 s) | 448 KiB | 118 / 477 / 1,833 / 6,190 |

The machines share the kernel image (and, for clones, the booted RAM) copy-on-write; "private RAM" is the pages
each machine wrote. So on this 6 GB laptop GPU the measured maximum is **320 concurrent fresh Linux boots**
(limit: the pool binding), and **4,096 concurrent Linux machines** when they start from one snapshot.

**Throughput against machine count** (`node bench/scaling.ts`; aggregate million steps per second, 1.5 s
measured after warm-up; bare metal):

<p align="center"><img src="bench/results/scaling-nvidia-lovelace.svg" alt="aggregate steps per second against machine count" width="560"></p>

| Machines | 1 | 16 | 64 | 256 | 1,024 | 4,096 | 16,384 |
|---|---|---|---|---|---|---|---|
| identical random program (lanes in lockstep) | 2.82 | 44.1 | 159 | 643 | 2,540 | 7,592 | 9,286 |
| a different random program per machine | 2.84 | 7.2 | 17.1 | 63.4 | 242 | 857 | 1,126 |
| warpmark, shared copy-on-write image | 2.98 | 46.1 | 163 | 647 | 2,548 | 7,776 | 8,649 |

Throughput grows almost linearly to 1,024 machines and saturates the GPU's 20 SMs at about 4,096. Divergence
costs a factor of 8 to 10: when every lane of a warp runs a different program the lanes serialise.
`node bench/mips.ts` (warpmark to completion including readbacks): 2.74 / 186 / 756 / 2,978 MIPS on
1 / 64 / 256 / 1,024 machines.

**Memory per machine**: state 384 B, console rings 9 KiB, plus RAM: 64 KiB private in the random-program runs,
26 KB of copied pages for warpmark clones, 6.2 MB for a fresh Linux boot, 448 KiB for a Linux clone after
`hello` (`bytes_per_machine` in the scaling CSV, `pool_pages_used` in `bench/results/linux-wall.log`).

**Correctness** (`node bench/diff-total.ts`, [bench/results/diff-total.md](bench/results/diff-total.md)): both GPU cores and the
reference compared in lockstep over **2,838,400,000 steps with 0 mismatches**: 1.64 x 10^9 steps of random
programs (1,024 machines plain and with live Sv32 page tables, 512 machines copy-on-write, with and without
paging) and 1.2 x 10^9 steps of one machine booting Linux and running shell commands (compression, hashing, sorting, awk; the guest was busy
in 9.3 x 10^8 of them and otherwise asleep). 83/83 riscv-tests
pass on both. The three planted bugs (MULHU, stale TLB, stale fetch cache) are caught. Snapshot determinism
(`tests/m7-snapshot.test.ts`, `GUEST=linux`): a 1.56 MB Linux snapshot restored in a fresh page and a fresh boot
with the same input schedule give the same console (0xf0461e68), state and RAM hash (0x2063bb63).

**Browser matrix** (`node bench/browser-matrix.ts`, Windows 11, RTX 4050 Laptop; Chrome and Firefox are not
installed on the test PC):

| Browser | Flags | WebGPU adapter | Bare-metal hello | Linux |
|---|---|---|---|---|
| Microsoft Edge 159 (installed, headless) | default | NVIDIA (lovelace) | yes | shell prompt in 22 s |
| Microsoft Edge 159 (installed, headless) | GPU flags | NVIDIA (lovelace) | yes | shell prompt in 23 s |
| Chromium 161 (Playwright, headless) | GPU flags | NVIDIA (lovelace) | yes | shell prompt in 22 s |
| Chromium 161 (Playwright, headless) | default | none found | no | not run |

"GPU flags" = `--enable-unsafe-webgpu --use-angle=d3d11 --disable-gpu-watchdog`. The CI also runs the GPU tests
on SwiftShader (software Vulkan) in headless Chromium on Linux.

**What made it faster** ([bench/results/optimizations.md](bench/results/optimizations.md), each measured before
and after): machine state in private variables for a whole dispatch (1.8-2.8x), the fetch cache and TLB
(1.82x on the Linux boot), registers in workgroup memory (+3-10%), pipelined readback (+3-7%). An instruction
cache in private or workgroup memory made it slower and was dropped. The shader compiles in 3.8-4.2 s
(`node bench/compile.ts`).

## Limits

Read these before the numbers.

- **One machine is slow.** Linux boots to the shell in about 18 s on an RTX 4050 Laptop (about 2.6 M emulated
  instructions per second); our own TypeScript interpreter does the same boot on the CPU in under 5 s, and
  native-code emulators are far faster still. A GPU lane sees the full latency of every dependent step; the
  design trades single-machine speed for running many machines.
- **Fresh boots stop at ~320 machines on this GPU.** A Linux boot writes about 6.2 MB of private pages, and the
  copy-on-write pool lives in one storage binding (about 2 GiB on this adapter). 400 machines booting at once
  all run out of pool and halt (with a distinct code; nothing is corrupted). The 1,024- and 4,096-machine
  Linux runs are *clones of one booted snapshot* (448 KiB of private pages each after running `hello`).
- **Small machine.** RV32IMA, with 16-bit instructions (C) as an option: no floating point (F/D), one hart per
  machine (no SMP), 64 MiB RAM (256 MiB with Alpine), console only (no disk, no network). PMP registers are stored but not enforced,
  mcycle and mtime are one counter, performance counters other than cycle/time/instret read as zero, A/D bits fault instead of being set by
  hardware (Svade), no ASIDs.
- **Guest time is not wall time.** The clock counts steps at a nominal 10 MHz, which makes runs deterministic,
  but the guest's "seconds" pass at the emulator's speed.
- **Tested on one machine.** Windows 11, NVIDIA RTX 4050 Laptop, Edge 159 and Playwright's Chromium 161
  (Chrome, Firefox and Safari were not available on the test PC; Linux and macOS hosts are untested). The
  CI runs the GPU tests on SwiftShader (software Vulkan) only. Playwright's bundled headless Chromium finds no
  WebGPU adapter unless started with `--enable-unsafe-webgpu --use-angle=d3d11`.
- **The reference is ours too.** The differential harness proves that our engines agree; a misreading of the RISC-V
  spec shared by all would not show up there. Against that stand the official tests: RISC-V International's architectural tests (ACT 4,
  expected results from the Sail model) pass on all four engines, 501 of 501 (235 for RV32IMA, 266 with C; `node scripts/fetch-act4.mjs`,
  `tests/act4.test.ts`), and the 83 riscv-tests on the reference and the GPU. Tests for what the machine does not have (PMP and others) are not in that number.
- **Snapshots are tied to the core.** A snapshot records raw state words; it restores only into a build with
  the same state layout.
- **Guest build host.** The kernel and userland were built only on GitHub Actions (ubuntu-24.04, ~1 h).
- **Fault injection: modest speedups, one laptop.** The GPU helps only with latent faults; programs whose faults mostly
  stray gain little, and a GPU alone is slower than the CPU. The published speedups are against our own interpreter on 16 threads;
  against our newer translating engine they disappear for register flips ([state](docs/whats-left.md)). Programs are small (up to 21 M steps), faults are single bit flips in registers, the program
  counter and RAM, and caches and pipelines are not modelled. A machine that sleeps through two intervals counts
  as hung, which can be wrong for a program that would have woken up later (1 of 8,192 in a check on `sha256`).
- **Two GPU cores.** The campaign core is 1.7-1.9x faster for machines at different points of one program, and slower for everything
  else (12% on the Linux boot, 18-26% for machines in step), so the page and the wall use the general one
  ([numbers](bench/results/optimizations.md)). Both are tested against the reference.

## Roadmap

- Split the copy-on-write pool across several storage bindings, so more than ~320 machines can boot Linux
  from scratch on a 6 GB GPU (and all 1,024 on larger ones).
- F/D. (Large distributions have no 32-bit RISC-V port, so C alone does not bring them.)
- virtio console/block over host rings; a shared file between host and guest.
- Several harts per machine, one per lane of a workgroup (SMP Linux).
- Measure on AMD, Intel and Apple GPUs and in Firefox and Safari as their
  WebGPU support lands.
- Fault injection: other GPUs and desktop CPUs, longer programs, multi-bit upsets, and a comparison with gem5.

## Prior work and credits

WarpBoot's code is our own; the projects below were not copied from. The search behind this section, with
queries and dates, is in [docs/prior-art.md](docs/prior-art.md).

- **rvc** (pimaker, 2021) booted Linux in an HLSL pixel shader in VRChat and showed it can be done on a GPU at all.
- **ShaderEmu** (2026) runs a RISC-V machine with a desktop in D3D11 pixel shaders (NOMMU Linux, SBI in the emulator).
- **LinuxOnCUDA / Chimera** (2026) boots hundreds of isolated NOMMU Linux machines on CUDA, one per thread; so
  many Linux machines on one GPU is not new. WarpBoot differs in running MMU (Sv32) Linux, in a browser API
  (WebGPU), with copy-on-write sharing, and with lockstep differential checking against a reference.
- **Vertigo** (2026) runs one SMP Linux machine with thousands of harts on CUDA.
- **mini-rv32ima** (cnlohr), **TinyEMU / JSLinux** (Bellard), **riscv-rust** (takahirox) are CPU emulators that showed
  how small a Linux-capable RISC-V machine can be.
- **GPUOS** (2026) runs NOMMU Linux machines on an Intel GPU through OpenCL.
- We did not find another CPU emulator in WebGPU/WGSL compute shaders (search of 2026-12-21).
- Fault injection: early stops, pruning and checkpoints are known techniques (GangES, Relyzer, FAIL*, and others), and that a
  faulty copy is nearly identical to the good one has been used for circuits since Ulrich and Baker (1974). Fault
  campaigns on circuits run on GPUs too, and Hu et al. (2023) use CPU and GPU together, group faults against divergence and
  leave the faults that do not suit the GPU to the CPU. We did not find
  a campaign whose faulty *computers* run on a GPU (63 searches on 2026-12-21 and 22, four of them in Google
  Scholar; DBLP was not searched; [log](docs/prior-art.md)).
- **Trail of Bits** (2020) ran thousands of isolated copies of a program on one GPU for fuzzing, with a software MMU and copy-on-write memory.

Third-party components and their licences: [THIRD_PARTY.md](THIRD_PARTY.md). Tests use
[riscv-tests](https://github.com/riscv-software-src/riscv-tests) (BSD-3-Clause). The guest is built with
[Buildroot](https://buildroot.org), [Linux](https://kernel.org), [BusyBox](https://busybox.net) and
[musl](https://musl.libc.org). The terminal is [xterm.js](https://xtermjs.org).

## Licence

WarpBoot is MIT-licensed ([LICENSE](LICENSE)). The guest images in the releases (Linux, BusyBox) are GPL-2.0;
their complete corresponding source, configs and Buildroot's legal-info are in `gpl-sources.tar.gz` in the same
release.

## How to cite

See [CITATION.cff](CITATION.cff) (GitHub shows a "Cite this repository" button). The paper on fault injection is
[paper/warpboot.pdf](paper/warpboot.pdf) (not peer-reviewed); the technical report on the emulator is
[docs/technical-report.md](docs/technical-report.md).
