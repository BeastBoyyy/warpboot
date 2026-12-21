# WarpBoot — HANDOVER

A fresh AI must be able to continue from this file alone. The full brief is the prompt file the owner gave
(copied to `docs/brief.md`).

## Status per milestone

| Milestone | Status |
|---|---|
| Setup (folder, git, inventory) | done |
| M0 Setup (Vite+TS, headless WebGPU) | done: `npm test` GPU no-op kernel on RTX 4050 |
| M1 Reference interpreter | done: 83/83 riscv-tests (rv32ui/um/ua/mi/si, p env) |
| M2 GPU core + differential | done: 83/83 on GPU; 1.024e8 random-program steps, 0 mismatches (bench/results/diff-random.log) |
| M3 Bare metal on GPU | done: hello + warpmark on GPU, output and instret identical to the reference; page terminal shows it (bench/results/m3-baremetal.log) |
| M4 Linux | done: Linux 6.12.123 + BusyBox (Buildroot 2026.11, musl) boots to `root@warpboot:~#` on the reference (47.0 M instr., bench/results/boot-ref.log) and on the GPU in 18.1 s with identical console 0x337fc37c (bench/results/m4-linux.log). Kernel from Actions run 50891639207 (50882802565 died: runner out of disk; fixed by freeing SDKs + Buildroot cache) |
| M5 Interactive | done: `tests/m5-interactive.test.ts` passes in the real page (uname, ls, /proc/cpuinfo, hello, long pipe); docs/media/shell.png |
| M6 Many machines | done: bare metal scaling CSV + SVG; Linux: 1,024 and 4,096 clones of a booted snapshot all run `hello` correctly (tests/m6-wall-linux.test.ts, bench/results/linux-wall.log); fresh-boot maximum 320 machines (6.2 MB each, 2 GiB pool binding; 400 → all HALT_OOM) |
| M7 Snapshots | done: bare metal and Linux (`GUEST=linux`: 1.56 MB snapshot; A/B/C console 0xf0461e68, RAM 0x2063bb63, state equal; bench/results/m7-snapshot.log) |
| M8 Performance | 12 C5 items measured, kept or dropped (bench/results/optimizations.md): private state, workgroup registers, fetch cache, TLB, pipelined readback kept; icache variants dropped; budget, IRQ-check bound measured. Linux-side TLB effect still to measure |
| M9 Showcase / publish | prior art, THIRD_PARTY, header SVG, harness GIF, README draft, report draft (docs/technical-report.md), publish.ps1, CITATION.cff, fetch-guest done; Linux numbers, hero GIF, quickstart-on-fresh-clone, publish run pending. CI green incl. GPU tests on SwiftShader |

## Machine inventory (2026-12-21)

- OS: Windows 11 Home Single Language 10.0.26300
- CPU: 13th Gen Intel Core i5-13450HX; RAM 23.8 GB
- GPU: NVIDIA GeForce RTX 4050 Laptop GPU, 6141 MiB, driver 621.14 (Win32 driver 32.0.16.2114). No other GPU reported.
- Disk D: ~189 GB free
- node v24.14.1, npm 11.11.0, Python 3.12.10, git 2.55.0, gh 2.96.0 (signed in), ffmpeg (winget), cargo present
- WSL: **not installed** → Linux kernel/BusyBox are built in a GitHub Actions Ubuntu job (gh is signed in), per §2.
- Browsers: Microsoft Edge only (no Chrome, no Firefox installed). Playwright's bundled Chromium is also available after install.
- Missing: tectonic / LaTeX (install later with winget if a paper is earned), RISC-V GCC (xPack zip, M1).

## Commands

- Install: `npm ci` then `npx playwright install chromium`
- Toolchain for tests: xPack RISC-V GCC zip unpacked in `tools/` (gitignored; URL in THIRD_PARTY.md);
  riscv-tests cloned to `tools/src/riscv-tests` (`git clone --recursive https://github.com/riscv-software-src/riscv-tests`)
- Build riscv-tests ELFs: `node tests/build-riscv-tests.mjs` (writes `build/riscv-tests/*.elf`)
- Type check: `npx tsc -p .`
- All tests: `npm test` (every `tests/*.test.ts`, sequentially; GPU ones open headless Chromium)
- M0: `node --test tests/m0-gpu.test.ts`
- M1: `node --test tests/m1-ref.test.ts`
- M2: `node --test tests/m2-gpu-riscv-tests.test.ts tests/m2-diff.test.ts tests/m2-diff-planted.test.ts`
  (size of the random diff: env DIFF_MACHINES, DIFF_CHUNK, DIFF_CHUNKS, DIFF_SEED; DIFF_COW=1 copy-on-write,
  DIFF_PAGING=1 random programs with live Sv32 page tables)
- Bare-metal guests: `node baremetal/build.mjs` (hello, warpmark, warpmark-loop, rsh → build/guest/*.elf)
- M3: `node --test tests/m3-baremetal.test.ts tests/m3-page.test.ts`
- M4/M5 (need build/guest/Image): `node --test tests/m4-linux.test.ts`, `node --test tests/m5-interactive.test.ts`; `node bench/boot-ref.ts`
- M6: `node --test tests/m6-wall-baremetal.test.ts`; `node bench/scaling.ts`; page `?wall=1024&elf=./warpmark-loop.elf&ram=1`
- M7: `node --test tests/m7-snapshot.test.ts tests/m7-page.test.ts` (GUEST=linux for the Linux variant)
- Benchmarks: `node bench/mips.ts`, `node bench/scaling.ts`, `node bench/exp.ts base,<experiment> 1,256,1024 2`
  (A/B for gpu/experiments.ts), `node bench/compile.ts`, `node bench/browser-matrix.ts`, `node bench/linux-wall.ts`,
  `node bench/diff-total.ts` (results in bench/results/)
- Media: `node bench/record.ts harness|hero|wall` (Playwright video -> ffmpeg GIF in docs/media)
- Release: `powershell -File publish.ps1 -KernelRun <id>` (private repo, release with Image, ELFs, snapshot, GPL sources)
- Dev page: `npm run dev` (Vite, web/)
- Kernel/userland: GitHub Actions workflow `kernel` runs `kernel/build.sh`; fetch with `gh run download <run-id> -n guest -D build/guest`
- Python one-off edits on this PC: set `PYTHONUTF8=1` (default cp1252 breaks on UTF-8 files and truncated a file once).

## Decisions

- Repo at `D:\Projects\warpboot`, branch `main`. Private GitHub repo BeastBoyyy/warpboot created early because
  the kernel build host is GitHub Actions (no WSL on this PC).
- Headless WebGPU: Playwright Chromium with `--use-angle=d3d11` reaches the NVIDIA adapter (without it: SwiftShader).
  The test harness serves the repo through request interception and strips TS types with Node's built-in
  `module.stripTypeScriptTypes` (no bundler in tests). The `webgpu` npm package was not needed.
- One flat u32 state layout (ref/layout.ts) shared by reference and WGSL; IO rings in a separate buffer, RAM in a third.
- Time = steps (instructions + traps); WFI with nothing pending fast-forwards to mtimecmp. Deterministic.
- SBI is built into the machine (flag F_SBI): S-mode ECALLs are served without M-mode firmware (no OpenSBI, no
  firmware binary, fewer instructions, deterministic). Legacy console/timer/shutdown + base/TIME/IPI/RFENCE/SRST.
- Sv32 with A/D bits faulted (Svade); Linux handles it, riscv-tests' dirty test accepts it. ASIDLEN = 0.
- Misaligned loads/stores are done in hardware (byte by byte); AMOs/LR/SC trap when misaligned.
- PMP: pmpcfg0/pmpaddr0 stored, not enforced; other PMP regs, triggers, hpm counters read as zero.
- Kernel build: Buildroot 2026.11 with **musl** (glibc needs headers >= 5.4 for RV32 and Buildroot fell back to
  uClibc-ng, whose libm needs F); Linux 6.12.123 from allnoconfig + `kernel/linux.fragment`, initramfs built in,
  uncompressed Image. `make legal-info` output + Linux source tarball = `gpl-sources.tar.gz` (release asset).
- GPU core keeps the machine state in private variables for a whole dispatch (2-3x faster than storage access).
- Copy-on-write RAM: one shared base image, atomic page-pool allocator, per-machine page map, silent stores
  (value unchanged) never copy. Pool exhaustion halts the machine with HALT_OOM, never corrupts.
- Runner: host reads the state buffer each frame; state words TXH/RXT mirror ring heads so the host fetches
  console bytes only from machines that printed; budget auto-tuned to ~8 ms per dispatch (off for determinism runs).
- TLB: one fetch + one data entry, dropped on any store to a page its PTEs came from and on satp writes, so it
  is invisible to the guest (the reference has none). Random programs have a paging mode that rewrites live PTEs;
  removing the snoop is caught by the harness (tests/m2-diff-planted.test.ts).
- Snapshots: state + IO + RAM pages that differ from the boot image, deflate (CompressionStream). Restore needs
  the same guest image (checked by hash).
- Prior art (docs/prior-art.md): LinuxOnCUDA runs hundreds of NOMMU Linux machines on CUDA, so "many Linux
  machines on one GPU" is not claimed as new; no WebGPU/WGSL CPU emulator was found.
- Bug found by the differential harness and fixed: the WGSL MMIO read used 0xffffffff as a "no device" sentinel,
  colliding with a real register value (mtimecmp). Now a separate flag.
- Kernel CI: the runner ran out of disk in run 50882802565; the workflow now deletes unused SDKs (~25 GB) and
  caches the Buildroot output (toolchain, rootfs, legal-info) keyed on its inputs.
- Runner budget controller: proportional (shrinks at once to meet ~8 ms, grows <= 25%/frame), capped at 100k
  steps, so a budget learned while the guest idles (WFI fast-forward) cannot make a busy dispatch long.
- Wall F2 (type to all) is caught in the capture phase: xterm.js stops keydown propagation and would send
  ESC O Q to the guest (the shell then swallowed the next character).
- No paper, a technical report (docs/technical-report.md): see the last section of docs/prior-art.md (the
  distinctions are combinations of known techniques; the search is not deep enough for novelty claims).
- Fresh-boot limit: one RAM storage binding (~2 GiB on this adapter) holds base image + pool; 320 fresh Linux
  boots fit (6.2 MB each). 1,024+ Linux machines are clones of build/guest/booted.snap. Splitting the pool over
  several bindings is the roadmap item.

## Open problems

None blocking. Known limits are in the README "Limits" section.

## Waiting on the owner

nothing yet
