# WarpBoot: Linux booted by a graphics card, in a browser tab

> Prompt for an AI coding agent. Give it this whole file. It is self-contained.

You are building **WarpBoot**: a complete RISC-V computer emulated **entirely inside WebGPU compute shaders (WGSL)**. It boots a real Linux kernel to an interactive shell in a browser tab, then runs **thousands of independent Linux-capable machines on one GPU at once**. The CPU of the host only moves keystrokes and console bytes; every instruction of the guest runs on the GPU.

Slug: `warpboot`. Folder: `D:\Projects\warpboot`.

---

## 0. Rules that override everything else in this file

**Do not stop until §9 Definition of done is fully met.** A box is ticked only with evidence: the command you ran and its output, or a file in the repo. A long task is normal. If your context fills up, update `HANDOVER.md` (§2) so the next session continues exactly where you stopped, and keep going.

You may pause only for:
1. An owner action from the list in §0 "Free, local, no accounts" (that list is complete: nothing else may be asked of the owner). Put it under "Waiting on the owner" in `HANDOVER.md`, continue with all work that does not depend on it, and stop only when nothing else is left.
2. A line in §8 Safety and law.

**Honesty.**
- Never invent a result, number, screenshot, citation or quote. Every number in the README or paper is printed by a script in `bench/` or `tests/` that anyone can rerun, with the hardware stated next to it.
- What does not work goes in the README's "Limits" section.
- Never call anything "first", "novel" or "state of the art" unless `docs/prior-art.md` records the search that supports it (queries, date, what was found).

**Our own work, with credit where it is due.**
- Write the code yourself. You may read the projects and papers in §3 to understand methods; do not copy their code, and do not have their source open while writing the same part of ours.
- If you include any third-party file, data, model or code (dependency or vendored), check its licence allows it, keep its licence text, and list it in `THIRD_PARTY.md`.
- The README and paper are about our work. Prior work gets a short "Prior work and credits" section at the end of the README and a proper Related Work section in the paper. This is not optional: licences (MIT, BSD, Apache, GPL, CC BY) demand attribution for what is used, and a paper that does not cite what it improves on is rejected and counts as plagiarism.
- Our licence: MIT, unless a dependency forces otherwise (say which and why). The Linux kernel and BusyBox are GPL: see §8.

**Lean code.** No abstraction without a second use, no dependency for what a few lines do, no scaffolding for later.

**Free, local, no accounts.**
- Everything costs nothing and runs on this PC: free and open-source tools, libraries, fonts and data only. No paid services, no cloud GPUs, no API keys, no trials.
- No sign-ups, logins, forms or e-mail requests. Choose tools and data that download anonymously (winget, pip, npm, cargo, GitHub releases, Zenodo, university pages). If something needs an account, find a free anonymous alternative; if none exists, drop that part, write why in `HANDOVER.md` and the README's "Limits", and carry on.
- No manual work for the owner. You do the installs, downloads, builds, tests, screenshots, GIFs and videos yourself.
- Size the work to this machine. If training, simulation or rendering is too slow on the local GPU/CPU, scale the problem down and report the scale honestly; never ask for more hardware.
- The complete list of things the owner may be asked to do (collect them at the end of `HANDOVER.md`, never stop midway for them):
  - `gh auth login` once, only if the GitHub CLI is not already signed in, so `publish.ps1` can run (§7);
  - making the repository public after reviewing it;
  - `wsl --install` (admin + reboot), only in the one case described in §2.

---

## 1. Why this is hard (know it before you start)

- WGSL has **no 64-bit integers**, no byte addressing, no pointers into buffers by computed type, no recursion and no `goto`. RV32 `MULH`, `MULHSU`, `MULHU` need 32×32→64 multiplication built from 16-bit limbs. Byte and halfword loads/stores are shifts and masks on `u32` words, and stores of bytes need read-modify-write.
- A GPU thread that runs too long gets the whole device reset by Windows (**TDR, 2 seconds by default**). Execution must be cut into dispatches of a few milliseconds, with the full machine state persisting in storage buffers between them.
- Default WebGPU limits: `maxStorageBufferBindingSize` 128 MiB, `maxBufferSize` 256 MiB. Request the adapter's real limits. Linux wants tens of MiB of RAM per machine, so "thousands of machines" needs small machines or shared read-only memory (§4, C2).
- Thousands of harts running different code paths **diverge** inside a GPU wave/warp: performance depends on how similar their instruction streams are. This must be measured, not assumed.
- Getting a privileged-mode RISC-V (M/S/U modes, traps, CSRs, Sv32 page tables, timer interrupts) exactly right is what makes Linux boot. One wrong bit in `mstatus` handling and the kernel hangs silently. That is why §5 starts with a reference interpreter and differential testing.

---

## 2. Working method

- Git from the first minute; commit after every step that works. Message = what changed + how it was verified.
- `HANDOVER.md` at the repo root, updated after every finished step (not at the end): status per milestone, exact build/test/run commands, decisions and why, open problems, "Waiting on the owner". A fresh AI with no other context must be able to continue from it.
- Machine: Windows 11, PowerShell and Git Bash, project on D:. First inventory what exists (node, npm, python, git, gh, ffmpeg, WSL2, GPU model and driver via `Get-CimInstance Win32_VideoController` and `nvidia-smi` if present, browsers with WebGPU) and record it in HANDOVER. Install what you need with winget, npm, pip. Cross-compiler for tests and bare-metal programs: the xPack RISC-V GCC (free Windows zip, no account). The Linux kernel and BusyBox need a Linux build host: use WSL2 if it is already installed; else, if `gh` is signed in, build them in a GitHub Actions Ubuntu job of this repo (free minutes) and fetch the artefacts with `gh run download`; only if neither exists, the owner runs `wsl --install` once. M0 to M3 do not need a kernel, so never wait for this.
- Loop per milestone: write the check that fails → implement the smallest thing that passes → run → measure → commit → update HANDOVER.
- CI: a GitHub Actions workflow runs the reference-interpreter tests on every push. GPU tests run locally; their logs go to `bench/results/`.
- Stack: TypeScript + Vite for the page, WGSL for the machine, Node for tests. Headless GPU tests: Playwright with Chromium and WebGPU enabled; if headless WebGPU fails on this machine, try the `webgpu` npm package (Dawn for Node). Record which one works.

---

## 3. Prior work (read-only; credit at the end of the README)

- **mini-rv32ima** (Charles Lohr): single-header C RV32IMA emulator, no MMU, boots nommu Linux.
- **rvc** (pimaker, MIT): C emulator ported to an HLSL **pixel** shader inside VRChat/Unity, Sv32 MMU, boots Linux 5.x. Uses a Unity Custom Render Texture for state and Udon scripts for control.
- **risky-v** (Vogtinator): RISC-V system emulator in GLSL aimed at Linux.
- **riscv-rust** (takahirox): RISC-V emulator in Rust/WASM running Linux in the browser.
- **TinyEMU / JSLinux** (Fabrice Bellard): RISC-V Linux in the browser on the CPU.
- **Specs**: RISC-V Unprivileged ISA and Privileged Architecture (Sv32, CLINT/ACLINT, SBI). **Tests**: `riscv-tests`, `riscv-arch-test`.

What none of them does, and we do: run on **standard WebGPU in any browser**, with **no game engine**, **massively parallel** machines, **bit-exact differential verification** against a reference, and **deterministic snapshots**. Confirm this in `docs/prior-art.md` with a fresh search before claiming it.

---

## 4. Our contributions (what makes it a heavy improvement)

- **C1. A WGSL machine that runs in any WebGPU browser.** RV32IMA + Zicsr + Zifencei, M/S/U privilege modes, Sv32 MMU with a small TLB, CLINT timer and software interrupts, PLIC-lite, 8250-style UART, all in compute shaders. Firefox and Safari are tested where their WebGPU works; report which browsers pass.
- **C2. Many machines, one GPU.** One invocation = one hart = one machine. Measure aggregate instructions per second against machine count (1, 16, 256, 1k, 4k, 16k...) on every GPU available. Shared read-only kernel image plus copy-on-write pages per machine (page-granular dirty map in a storage buffer) so RAM per extra machine is small. Report memory per machine and the divergence penalty (identical workloads vs mixed workloads).
- **C3. Bit-exact differential verification.** Our own TypeScript reference interpreter runs the same program in lockstep; every K instructions the GPU state (pc, x1..x31, CSRs, a RAM hash) is compared, and the first mismatch is reported with a disassembly of the last N instructions. Both implementations pass `riscv-tests` (rv32ui, rv32um, rv32ua, rv32mi, rv32si) and as much of `riscv-arch-test` as applies.
- **C4. Determinism and snapshots.** Time is the retired-instruction count, not wall-clock, so the same snapshot plus the same input bytes gives the same output, bit for bit. A snapshot (registers, CSRs, compressed dirty RAM pages) saves to a file and loads back; a test boots, snapshots, restores in a new tab, and compares console hashes.
- **C5. Throughput engineering, measured one by one** (each change keeps or drops based on the benchmark): instruction budget per dispatch auto-tuned to stay under ~8 ms; decoded-instruction cache; timer and interrupt delivery without a host round-trip; UART as lock-free ring buffers read with `mapAsync` on a staging buffer without stalling the GPU; splitting the giant `switch` into functions if shader compile time or register pressure demands it.
- **C6. A device tree written in TypeScript.** Generate the DTB in our own code (the format is small), so there is no `dtc` dependency and each machine can get its own memory size and bootargs.
- **C7 (stretch, only after §9 is met otherwise).** A simple framebuffer device (e.g. 320×240, 16-bit) drawn straight from the GPU buffer to a canvas, with a small graphical demo program we write ourselves; a "wall" view of 1,024 machines' framebuffers at once.

---

## 5. Architecture

```
page (TS) ──keystrokes──► RX ring (storage buf) ─┐
          ◄──console──── TX ring (storage buf) ◄─┤
                                                 │   dispatch loop (rAF / setTimeout)
WGSL compute: for each hart: run up to BUDGET instructions
   fetch → (Sv32 translate) → decode → execute → CSR/trap/interrupt check
   state: Hart{pc, x[32], csr..., reservation, cycle_lo/hi}  (storage buffer, one per machine)
   RAM:   array<u32> (shared base image + per-machine dirty pages)
ref interpreter (TS) ── lockstep compare ──► mismatch report
```

Directory plan: `ref/` (TS interpreter, also used by Node tests), `gpu/` (WGSL + TS host), `web/` (page, xterm.js terminal, wall view), `kernel/` (Buildroot config, kernel config, scripts; images built into a release, never committed), `tests/`, `bench/`, `docs/`, `paper/` (only if earned).

Decisions already made (change only with a measured reason, written in HANDOVER):
- Time base = retired instructions (determinism, C4). The page may scale it to feel real-time.
- RAM layout: physical address `0x80000000` upward, as Linux expects for RISC-V virt-like machines. OpenSBI is **not** used; implement the few SBI calls Linux needs (console putchar/getchar, set_timer, shutdown) in the emulator's M-mode trap path, or write a tiny M-mode firmware in assembly. Record which one you picked and why.
- Terminal: xterm.js (MIT).

---

## 6. Milestones (each ends with an exit check that is run and logged)

- **M0 Setup.** Vite + TS project, WebGPU detection with a clear message when missing, Playwright headless run that prints the adapter info. Exit: `npm test` runs one GPU no-op kernel headless and passes.
- **M1 Reference interpreter.** RV32IMA + Zicsr + Zifencei + M/S/U + Sv32 in TS. Build `riscv-tests` with the xPack toolchain (or under WSL2 if it is already installed). Exit: all rv32ui/um/ua/mi/si tests pass on the reference.
- **M2 GPU core.** Same ISA in WGSL. Exit: all M1 tests pass on the GPU, and the differential harness runs 10^8 instructions of a randomized instruction-stream test (write a generator of valid random RV32 programs) with 0 mismatches.
- **M3 Bare metal on GPU.** A hello-world and a small benchmark (e.g. CoreMark-like loop we write, or real CoreMark if its licence allows) over UART. Exit: output appears in the page terminal; instructions per second logged.
- **M4 Linux.** Buildroot (on the Linux build host from §2) for rv32 with MMU, BusyBox initramfs, our DTB. Boot on the reference first, then on the GPU. Exit: shell prompt on GPU; boot time and instruction count logged; console output hash equals the reference's for the same boot.
- **M5 Interactive.** Typing works with no dropped characters at sustained input; `ls /`, `cat /proc/cpuinfo`, `uname -a`, and a small C program compiled with the Buildroot toolchain run. Exit: Playwright script types commands and checks their output.
- **M6 Many machines.** Copy-on-write RAM, N machines per dispatch, the wall view (a grid showing each machine's state, PC heat map, console tail). Exit: scaling curve in `bench/results/scaling-<gpu>.csv` and a plot; at least 1,024 machines booting a small workload concurrently on the dGPU.
- **M7 Snapshots.** Save/restore and determinism test. Exit: boot → snapshot → restore in a fresh page → same console hash after the same input script.
- **M8 Performance.** Each C5 idea measured before/after, kept or dropped. Exit: table in `bench/results/optimizations.md`.
- **M9 Showcase.** README, GIFs, prior-art refresh, paper or technical report, publish (§7).

---

## 7. Showcase, paper, publishing

**README** (written last, from real runs only):
1. Animated header: a hand-made SVG with CSS/SMIL animation (no external generator service): a grid of tiny terminals lighting up one after another as machines boot.
2. Hero GIF (≤ 8 MB) recorded from the real program with ffmpeg: a browser tab booting Linux to a shell, then the wall of 1,024 machines. MP4 in the release.
3. One sentence: what it is. One paragraph: why it is hard and what is new.
4. Quickstart that works on a clean machine: test it by cloning into a fresh temp folder and following it word for word. Include a hosted demo option (GitHub Pages build of `web/`) prepared but deployed only when the repo goes public.
5. How it works: Mermaid diagrams (dispatch loop, memory layout, trap flow); a GIF of the differential harness catching a planted bug.
6. Results: tables and plots from `bench/` with hardware: MIPS single machine, boot time, scaling curve, memory per machine, browser matrix.
7. Limits. 8. Roadmap. 9. Prior work and credits. 10. Licence (and the GPL note for kernel/BusyBox images). 11. How to cite (`CITATION.cff`). Badges: CI, licence.

**Research paper (only if earned).** Before writing, refresh `docs/prior-art.md` (arXiv, Google Scholar, Semantic Scholar, GitHub). Write `paper/` only if at least one contribution is new according to that search and backed by our measurements (C2's scaling study and C3/C4's verified determinism on GPUs are the likely candidates). LaTeX: Abstract, Introduction (contributions as bullets), Related Work, Method, Implementation, Evaluation (figures from `bench/`), Limitations, Conclusion, References (BibTeX; open every reference and confirm title, authors, venue, year). Build the PDF with tectonic or MiKTeX and link it from the README. Otherwise write `docs/technical-report.md` and note in HANDOVER why there is no paper.

**Publishing.** `gh repo create warpboot --private --source . --remote origin --push`; a release with the built web demo, kernel image, initramfs, and the GPL source/config bundle (§8); topics set. Do all of it through one script, `publish.ps1` (creates the private repo, pushes, creates the release, uploads `dist/`, sets topics). Run it if `gh auth status` shows a signed-in account; otherwise leave it for the owner as the single command after `gh auth login`. Leave the repository **private**: the owner reviews and makes it public. Large binaries go in releases, never in git history.

---

## 8. Safety and law

- Linux and BusyBox are GPL-2.0. Distributing their binaries (kernel image, initramfs) requires offering the corresponding source: ship the exact Buildroot and kernel configs plus the source tarballs (Buildroot's `make legal-info` produces them) in the same release.
- Do not ship any binary taken from another project's repository (e.g. a prebuilt kernel from mini-rv32ima): build our own.
- The emulator must not give the guest any access to the host beyond the console rings.

---

## 9. Definition of done

- [ ] M0 to M9 exit checks pass; their commands are in HANDOVER.
- [ ] Linux boots to an interactive shell on the GPU in Chrome/Edge on this machine; the browser matrix is recorded.
- [ ] ≥ 1,024 concurrent machines run on the dGPU (or the measured maximum and the limit that stops it, if lower, documented honestly).
- [ ] Differential harness: 0 mismatches over ≥ 10^9 instructions of the Linux boot plus random tests.
- [ ] Determinism test passes.
- [ ] `tests/` pass locally; CI green.
- [ ] Benchmarks rerun from a clean build; results in `bench/results/`.
- [ ] README complete per §7; quickstart verified on a fresh clone.
- [ ] `docs/prior-art.md` current; paper or technical report written per §7.
- [ ] `THIRD_PARTY.md` complete; GPL bundle in the release.
- [ ] Everything used is free, local and needs no account; `THIRD_PARTY.md` says where and how each item was obtained.
- [ ] Pushed to a private GitHub repo with a release by `publish.ps1`, or `publish.ps1` is ready and "`gh auth login`, then `./publish.ps1`" is under "Waiting on the owner".
- [ ] `HANDOVER.md` says "Done" with a summary of what exists and how to verify each claim.

**First actions now:** create the folder and git repo, write `HANDOVER.md` with the inventory of this machine, then start M0.
