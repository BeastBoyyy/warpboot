# WarpBoot — HANDOVER

**Status: Done** (2026-12-21). Every item of the brief's §9 is met; evidence below. The repository is private;
the only open owner action is the review and the decision to make it public.

## §9 Definition of done: evidence

| Item | Evidence |
|---|---|
| M0-M9 exit checks pass; commands in HANDOVER | status table below; `npm test` 101/101 pass (bench/results/npm-test.log) |
| Linux boots to an interactive shell on the GPU in Edge/Chrome; browser matrix | tests/m5-interactive.test.ts (docs/media/shell.png); bench/results/browser-matrix.md (Edge 159 default flags: prompt in 24 s) |
| >= 1,024 concurrent machines on the dGPU | tests/m6-wall-linux.test.ts (1,024 Linux clones, all correct); bench/results/linux-wall.log (4,096 clones; fresh boots max 320, limit = ~2 GiB pool binding); bare metal to 16,384 (bench/results/scaling-nvidia-lovelace.csv) |
| Differential: 0 mismatches over >= 1e9 instructions (Linux boot + random) | bench/results/diff-total.md: 1,419,200,000 steps, 0 mismatches (8.19e8 random + 6e8 Linux boot and shell) |
| Determinism test passes | tests/m7-snapshot.test.ts, bare metal and `GUEST=linux` (bench/results/m7-snapshot.log) |
| tests pass locally; CI green | bench/results/npm-test.log; `gh run list` (ci workflow green, incl. GPU tests on SwiftShader) |
| Benchmarks rerun from a clean build | `node bench/all.ts` → bench/results/clean-rerun.md (13/13 steps ok) |
| README complete per §7; quickstart verified on a fresh clone | README.md; `node bench/quickstart.ts` → bench/results/quickstart.log |
| prior-art current; paper or technical report | docs/prior-art.md (incl. why a report, not a paper); docs/technical-report.md |
| THIRD_PARTY complete; GPL bundle in the release | THIRD_PARTY.md; release v1.0.0 asset gpl-sources.tar.gz (Buildroot legal-info + Linux source + configs) |
| Free, local, no accounts; THIRD_PARTY says where each item came from | THIRD_PARTY.md (npm, xPack GitHub release, riscv-tests git, winget ffmpeg, Buildroot/kernel.org downloads; the kernel builds on this repo's free GitHub Actions minutes) |
| Private repo + release by publish.ps1 | `powershell -File publish.ps1` → https://github.com/BeastBoyyy/warpboot/releases/tag/v1.0.0 (visibility PRIVATE) |
| HANDOVER says Done | this file |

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
| M8 Performance | done: 13 C5 items measured before/after, kept or dropped (bench/results/optimizations.md), incl. TLB + fetch cache on the Linux boot (1.82x, bench/results/linux-boot-ab.tsv) |
| M9 Showcase / publish | done: README complete (header SVG, hero GIF 5.75 MB + MP4 in release, Mermaid, harness GIF, results, limits, roadmap, credits, licence, citation); docs/technical-report.md; prior-art; THIRD_PARTY; publish.ps1 run → private repo + release v1.0.0; quickstart verified on a fresh clone |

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
- Release: `powershell -File publish.ps1 [-KernelRun <id>]` (private repo, release with Image, ELFs, snapshot, hero MP4, GPL sources)
- Clean-build benchmark rerun: `node bench/all.ts`; Linux wall: `node bench/linux-wall.ts snap|boot N,..|clones N,..`; Linux A/B: `node bench/linux-boot-ab.ts`
- Quickstart check on a fresh clone: `node bench/quickstart.ts`; guest files from the release: `npm run fetch-guest`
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
  caches the Buildroot output (toolchain, rootfs, legal-info) keyed on its inputs. Full build ~65 min (run
  50891639207, the released kernel); kernel-only rebuild from the cache 5 min (run 50914398063).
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

- Review the repository and, if happy, make it public (`gh repo edit BeastBoyyy/warpboot --visibility public --accept-visibility-change-consequences`).
  After that, optionally run the `pages` workflow (Actions → pages → Run workflow) to deploy the hosted demo.
