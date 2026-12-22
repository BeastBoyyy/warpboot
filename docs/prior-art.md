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
| **GPUOS** (mirror2008, 2026; found 2026-12-22) | OpenCL (Intel Arc A770) | 6.1.14 NOMMU | `--vms N`: its README reports 448 machines, 16 MB each | — | MIT |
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

# Second search: fault injection on a GPU (2026-12-22)

Done before and after the fault-injection work (`docs/fault-study-plan.md` was committed first). The question: has anyone
run a fault-injection campaign of a whole computer (CPU, MMU, operating system, programs) with the *simulated machines on
a GPU*, and has anyone measured whether the faulty runs keep a GPU's lanes together?

| # | Where | Queries | Found |
|---|---|---|---|
| 6-21 | Web search | 16 queries combining: fault injection, soft error, campaign, full system, instruction set simulator, emulator, GPU, SIMT, lockstep, RISC-V, Linux, fuzzing, early termination, checkpoint | the works below; none does this |
| 22 | arXiv API | GPU accelerated fault injection full system simulation; fault injection campaign GPU SIMT instruction set simulator; GPU emulator operating system fault injection | 3, 0 and 0 results, none related. Five more queries failed (rate limit, timeouts), so arXiv was mainly searched through the web queries |
| 23 | GitHub API | gpu fault injection emulator; riscv emulator cuda; riscv emulator webgpu; linux gpu emulator riscv; gpu fuzzing emulator riscv; fault injection riscv qemu | GPUOS (above); nothing with fault injection of machines on a GPU |
| 24-27 | OpenAlex | GPU-accelerated fault injection campaign full system simulator; fault injection operating system emulator running on GPU many instances; SIMT parallel fault simulation of processor software soft errors; massively parallel instruction set simulation GPU fault injection | first 7 of 375, 1,343, 156 and 1,310 results read: faults injected *into* GPUs, or FPGA/QEMU campaigns; none runs the campaign's machines on a GPU |
| 28-33 | Web search, extended mode, the same idea under other names | SIMD lanes sharing a golden instruction stream; GPU soft-error evaluation of processor software; instruction-level concurrent fault simulation; GPU RTL fault campaigns on RISC-V; GPU concurrent RTL fault simulation; fault campaigns on GPU-hosted virtual machines | concurrent fault simulation of circuits (Ulrich and Baker, 1974; commercial tools today), SimpliFI (ICCAD 2024), InjectV (gem5, arXiv 2606.12011), RTLflow, GEM (GPU RTL simulators, no faults). None runs a campaign's machines on a GPU |
| 34-40 | OpenAlex, exact phrases in titles *and abstracts* | (fault injection, soft error, fault simulation, bit flip, ...) AND (GPU, CUDA, OpenCL, SIMT, WebGPU, ...) AND one of: full system / operating system / Linux; instruction set simulator / emulator / virtual machine; RISC-V / processor simulation; campaign and acceleration; divergence / lockstep / golden run / warp. Plus: instruction set or full system simulation AND GPU; concurrent fault simulation AND software | all 141 results listed. Most are about faults *inside* GPUs. New to us: FAST-GP (DATE 2012) and Hu et al. (TCAD 2023), below. None runs whole computers of a campaign on a GPU |
| 41-46 | Crossref | six title searches on the same idea | first 100 of each listed (672 distinct works together with OpenAlex, filtered by GPU and fault or simulator words to 118 titles; the 12 closest abstracts read): nothing closer |
| 47-54 | Semantic Scholar, web page | GPU accelerated fault injection instruction set simulator; fault injection campaign full system simulation on GPU; GPU parallel virtual machines soft error operating system emulator; fault simulation GPU path divergence; GPU accelerated RTL fault simulation processor RISC-V; thousands of emulators on GPU fuzzing embedded firmware; GPU fuzzing emulator; the title of Hu et al. | 67, 25, 9, 61, 138, 0 and 804 results; the first 10 of each read (title and summary), and the 8 citations and 10 of the 35 references of Hu et al. New to us: Chao et al. (TODAES 2025), Gulati and Khatri (DAC 2008). None runs whole computers of a campaign on a GPU |
| 55-57 | Semantic Scholar, API with exact phrases | "fault injection" AND GPU AND (full system / whole system / operating system); ... AND (simulator / emulator) AND (accelerated / parallel) AND processor; "fault injection" AND (SIMT / SIMD / CUDA) AND (simulator / emulator / instruction set) | 3, 5 and 7 results, all read: none related. Nine more queries were refused (HTTP 429) |
| 58 | Trail of Bits blog, opened directly | - | "Let's build a high-performance fuzzer with GPUs" (2020), below |
| 59-62 | Google Scholar, opened by hand and read from the screen (2026-12-22) | "fault injection" "full system" simulator "on a GPU"; "fault injection" "instruction set simulator" GPU SIMT accelerated; "soft error" emulator "thousands of" "virtual machines" "on the GPU" lockstep; the title of Hu et al. | 16, 4, 1 and 1 results. All read (title and excerpt; one of the 16 by title only). Faults in GPUs, reliability of processors, checkpointing of GPU programs, fuzzing of GPU drivers, or unrelated: none runs whole computers of a campaign on a GPU |
| 63 | Web search for the full text of Hu et al. | the title | the author's copy, below. Also RIROS (arXiv 2508.16376) and US patent 12,650,908 (parallel fault injection): both about circuit designs; abstracts read, no GPU in either |
| 64 | OpenAlex, works that cite Hu et al. | - | 11 works, abstracts read (one has none, title only): fault simulation of circuits, a survey of CPU + GPU simulators, and unrelated work. None runs whole computers of a campaign on a GPU. Google Scholar also counts 11; its list was not opened, so it may differ |
| - | DBLP | tried with a browser and a script | **not searched**: it refuses automated access, and we did not try to get around that |

| Known before us | Where |
|---|---|
| Stopping a faulty run when its state equals the golden run or another run | GangES (ISCA 2014), which itself credits earlier golden-state comparison; FAIL* (EDCC 2015) |
| Faulty copies are nearly identical to the good one, so simulate them next to it and track where they differ | concurrent fault simulation of circuits: Ulrich and Baker (Computer, 1974). **The closest ancestor of our split**; theirs simulates differences in a netlist, ours runs whole machines and asks whether the program counter differs |
| Checking processor RTL against checkpoints of the golden run | SimpliFI (ICCAD 2024) |
| Def/use pruning of the fault space | Berrojo et al. (DATE 2002), Schirmeier et al. (DSN 2015), Pusz et al. (LCTES 2021) |
| Starting from checkpoints near the fault; where to place them | GemFI (DSN 2014), Dietrich et al. (ICCAD 2023) |
| Detecting endless loops to cut time-outs | ACTOR (SAFECOMP 2022) |
| Fault injection into a running Linux kernel | Gu et al. (DSN 2003, 2004); QEMU-based tools (survey: Bekele et al., IEEE Access 2023) |
| Fault simulation of *circuits* on GPUs, thousands of stimuli in parallel | Gulati and Khatri (DAC 2008), Schneider et al. (TCAD 2017), RTLflow (ICPP 2022, no faults) |
| Fault injection into RTL compiled to GPU code, with attention to branch divergence | FAST-GP: Bombieri et al. (DATE 2012) |
| That different faults take different simulation paths and so waste a GPU, grouping faults against that, and balancing the load between CPU and GPU | Hu et al. (TCAD 2023), for gate-level circuits. **The closest work to our split.** They group faults by circuit structure, and faults that touch too many gates for the GPU's fixed-length queue are simulated again on the CPU. So **sending the faults that do not suit the GPU to the CPU is theirs too**; their criterion is memory, ours is whether the program counter of a running computer still equals the golden run's |
| Fitting more faulty circuits into GPU memory, in a CPU + GPU framework | Chao et al. (TODAES 2025), for gate-level circuits |
| Thousands of isolated copies of one *program* on a GPU, with a software MMU and copy-on-write memory | Trail of Bits (R. Eberhardt, 2020): a fuzzer that translates ARM binaries to GPU code. No operating system, no faults |
| An instruction-set simulator on a GPU, one thread per simulated core | Pinto et al. (CCGrid 2011), Raghav et al. (GPGPU-5 2012), SIMTSim (TACO 2026), and the Linux emulators above |
| Regrouping GPU threads by program position | Fung et al. (MICRO 2007), in hardware |

What we did not find in any of these: a campaign whose faulty *whole machines* run on a GPU; a measurement of how far
latent and strayed runs of software keep SIMT lanes together; or a campaign split between CPU and GPU by that property. Using CPU and GPU together for fault simulation, and grouping
faults against divergence, and leaving the faults that do not suit the GPU to the CPU, is *not* new as such: Hu et al. do all three for circuits. Nor is copy-on-write memory
for many program instances on a GPU (Trail of Bits, 2020); what we add is memory kept relative to a golden run that moves on, with pages given back when they are equal again. The
wording in the README and the paper is "we did not find", with the gaps above stated.

Every reference in `paper/refs.bib` that has a DOI was checked against Crossref (title, authors, venue, year). GangES was
read; of Hu et al. the passages on divergence, grouping and the division between CPU and GPU; the others (FAST-GP and Chao et al. too) were read as abstracts, summaries or search excerpts only, a few by title.

## Paper or technical report?

Both, for different things. The emulator itself (Linux on a GPU, many machines, copy-on-write, lockstep checking) is a combination of
known techniques: it stays a technical report (`docs/technical-report.md`). The fault-injection study is a paper (`paper/warpboot.pdf`), because it has a
measurement and a method we did not find elsewhere, both backed by our own data:

1. how whole-system fault runs behave on SIMT hardware: latent ones cost 1-3x a healthy copy, strayed ones about 6x, and a mix is nearly as slow as the strayed ones;
2. a campaign engine that splits the runs between CPU and GPU by that property, and the bound `1/(1 - latent share)` on its gain.

What speaks against overrating it: the speedup is modest (1.2x for register flips, 2.8x for memory flips, against our own CPU interpreter), measured on one laptop; every other
ingredient (early stops, pruning, checkpoints, the observation that faulty copies are nearly identical) is known and cited; CPU + GPU fault simulation that groups faults against divergence and hands unsuitable faults to the CPU exists for circuits; and Google Scholar
was searched with four queries only, DBLP not at all. The paper is a preprint that nobody has reviewed. For a conference it would need more GPUs, longer programs, a faster CPU baseline
(binary translation) and a longer search of Google Scholar by hand.
