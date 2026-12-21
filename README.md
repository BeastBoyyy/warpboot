<p align="center"><img src="docs/media/header.svg" alt="WarpBoot" width="900"></p>

<p align="center">
  <a href="https://github.com/BeastBoyyy/warpboot/actions/workflows/ci.yml"><img src="https://github.com/BeastBoyyy/warpboot/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-blue.svg" alt="MIT licence"></a>
  <img src="https://img.shields.io/badge/WebGPU-WGSL-8a2be2" alt="WebGPU / WGSL">
  <img src="https://img.shields.io/badge/RISC--V-RV32IMA%20%2B%20Sv32-orange" alt="RV32IMA + Sv32">
</p>

**WarpBoot is a RISC-V computer emulated entirely in WebGPU compute shaders: it boots a real Linux kernel to
an interactive shell in a browser tab, and runs thousands of independent machines on one GPU.**

<!-- HERO -->

A GPU is the wrong shape for an emulator. An interpreter is one long chain of dependent, branchy steps; a GPU
wants thousands of identical, independent threads and punishes divergence, has no 64-bit integers in WGSL, no
recursion, no interrupts and no way to call back to the host in the middle of a dispatch. WarpBoot accepts
that: one GPU thread is one whole machine (RV32IMA, M/S/U modes, Sv32 virtual memory, CLINT timer, PLIC,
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

<!-- QUICKSTART-NOTES -->

Other pages: `?wall=1024&elf=./warpmark-loop.elf&ram=1` (1,024 bare-metal machines), `harness.html?plant=mulhu`
(the differential harness catching a planted bug), `?elf=./hello.elf&ram=1` (bare metal, no kernel needed).

Tests: `npx playwright install chromium`, then `npm test` (GPU tests open headless Chromium on the real GPU).
Building the guest from source (Buildroot + Linux, ~1 h on a GitHub runner): `kernel/build.sh` (Linux host) or
the `kernel` workflow. See [HANDOVER.md](HANDOVER.md) for every command.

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

<!-- RESULTS -->

## Limits

<!-- LIMITS -->

## Roadmap

<!-- ROADMAP -->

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
- We did not find another CPU emulator in WebGPU/WGSL compute shaders (search of 2026-12-21).

Third-party components and their licences: [THIRD_PARTY.md](THIRD_PARTY.md). Tests use
[riscv-tests](https://github.com/riscv-software-src/riscv-tests) (BSD-3-Clause). The guest is built with
[Buildroot](https://buildroot.org), [Linux](https://kernel.org), [BusyBox](https://busybox.net) and
[musl](https://musl.libc.org). The terminal is [xterm.js](https://xtermjs.org).

## Licence

WarpBoot is MIT-licensed ([LICENSE](LICENSE)). The guest images in the releases (Linux, BusyBox) are GPL-2.0;
their complete corresponding source, configs and Buildroot's legal-info are in `gpl-sources.tar.gz` in the same
release.

## How to cite

See [CITATION.cff](CITATION.cff) (GitHub shows a "Cite this repository" button). The technical report is
[docs/report.md](docs/report.md).
