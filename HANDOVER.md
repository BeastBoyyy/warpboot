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
| M3 Bare metal on GPU | not started |
| M4 Linux | not started |
| M5 Interactive | not started |
| M6 Many machines | not started |
| M7 Snapshots | not started |
| M8 Performance | not started |
| M9 Showcase / publish | not started |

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
  (size of the random diff: env DIFF_MACHINES, DIFF_CHUNK, DIFF_CHUNKS, DIFF_SEED)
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
- Bug found by the differential harness and fixed: the WGSL MMIO read used 0xffffffff as a "no device" sentinel,
  colliding with a real register value (mtimecmp). Now a separate flag.

## Open problems

none yet

## Waiting on the owner

nothing yet
