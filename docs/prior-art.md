# Prior art search

Search date: 2026-12-21 (searches re-run before any claim in the README or report). Method: web search (several
engines through the agent's search tool), GitHub API for each repository found, arXiv via search. Queries
are listed with what they returned. Repository facts below come from each project's own README (via
`gh api repos/<owner>/<repo>/readme`) and are their authors' claims, not verified by us.

## Queries

| # | Query | Relevant results |
|---|---|---|
| 1 | `RISC-V emulator WebGPU compute shader boots Linux` | ShaderEmu, RISC-V-GPGPU-MACHINE (a copy of ShaderEmu's README), rvc (pimaker), riscv-rust. None uses WebGPU. |
| 2 | `GPU RISC-V emulator thousands of instances parallel Linux GPU simulation` | LinuxOnCUDA, Vertigo, ShaderEmu, Gigantua/RiscVEmulator (CPU), Vortex (a RISC-V GPGPU hardware design, not an emulator). |
| 3 | `WGSL RISC-V emulator github` | risky-v (GLSL), rvc (HLSL), CPU emulators (rv32emu, rvemu, riscv-rust, libriscv). No WGSL emulator. |
| 4 | `arXiv GPU-accelerated instruction set emulation many instances fuzzing RISC-V GPU interpreter paper` | Lyra (arXiv 2512.13686, GPU-CPU-FPGA processor fuzzing), TurboFuzz (FPGA), Icicle (CPU emulator for fuzzing), GenFuzz (GPU hardware fuzzing, DAC 2023). None runs guest machines in GPU shaders. |
| 5 | `"WebGPU" emulator CPU "compute shader" Linux browser RISC-V OR x86 OR 6502 2026` | ShaderEmu (has a compute-shader mode, desktop), browser emulators on the CPU (emulate.computer, TinyEMU/JSLinux, rvemu). No WebGPU CPU emulator. |

## Closest projects

| Project | Where it runs | Linux | Many machines | Verification | Licence |
|---|---|---|---|---|---|
| **rvc** (pimaker, 2021) | HLSL pixel shader in VRChat/Unity (Custom Render Texture) | 5.13, Sv32 MMU | one | — | MIT |
| **ShaderEmu** (MichaelMoroz, 2026) | D3D11 pixel shader (VRChat); also a desktop compute-shader mode | 5.17 NOMMU (MMU build "no longer supported"), emulator answers SBI itself | one machine, 256 cores used as workers | — | MIT |
| **LinuxOnCUDA / Chimera** (2026) | CUDA (NVIDIA only, native) | 6.6.35 **NOMMU** | ~450–480 isolated machines on an RTX 3060 Ti (16 MB each, VRAM bound); shared read-only prefix | GPU and CPU boot logs byte-identical | GPL-3.0 |
| **Vertigo** (2026) | CUDA | one SMP Linux | thousands of harts in **one** machine | — | GPL-3.0 |
| **risky-v** (Vogtinator) | GLSL | goal: boot Linux | one | — | — |
| **mini-rv32ima** (cnlohr) | C on the CPU | NOMMU | one | — | MIT |
| **TinyEMU / JSLinux** (Bellard) | CPU (C, WASM in browser) | yes | one | — | MIT |
| **riscv-rust** (takahirox) | CPU (Rust/WASM in browser) | yes | one | — | MIT |

## What this supports, and what it does not

- We found **no** emulator that runs a CPU inside **WebGPU / WGSL compute shaders in a browser**, Linux or
  otherwise (queries 1, 3, 5). README wording: "we did not find another …", with this file as the reference.
- Running **many isolated Linux machines on one GPU is not new**: LinuxOnCUDA does it with NOMMU Linux on
  CUDA (hundreds of machines, VRAM bound). What we can say is narrower: ours runs MMU (Sv32) Linux, in a
  standard browser API, with copy-on-write pages over one shared image (with silent-store elision) instead
  of a fixed private slice per machine.
- **Bit-exact lockstep differential testing** of a GPU emulator against a reference: LinuxOnCUDA compares boot
  logs (output-level). We compare full architectural state + IO + RAM hash every K steps over random
  programs and the Linux boot, and bisect to the first diverging step. We did not find this done for a GPU
  emulator, but we did not search exhaustively in the simulator-verification literature; the README says
  "we did not find" rather than "first".
- **Deterministic snapshots** (time = retired steps, restore in a new tab, same console hash): no GPU
  emulator found with this; CPU emulators commonly support snapshots (e.g. QEMU record/replay), so it is
  not claimed as new in general.
- The emulator answering SBI calls itself (no OpenSBI) is also done by ShaderEmu; not claimed as ours.

No code from these projects was read while writing ours or copied into this repository; they are credited in
the README's "Prior work and credits" section.

## Paper or technical report?

The brief allows a research paper only if a contribution is new according to this search and backed by our
measurements. We wrote a technical report (`docs/technical-report.md`) instead, for two reasons:

- What distinguishes WarpBoot from the projects above (a WebGPU/WGSL target, MMU Linux, copy-on-write sharing,
  state-level lockstep checking) is a combination of known techniques, not a new method. The many-machines
  scaling study has a close predecessor in LinuxOnCUDA, and determinism on GPUs follows from the design
  (time counted in steps) rather than from a new result.
- The search behind "we did not find a WebGPU CPU emulator" is five queries on one day, mostly on the web and
  GitHub, with one arXiv query and no Google Scholar or Semantic Scholar search. That is enough for the README's
  careful wording; it is not enough to support novelty claims in a paper.
