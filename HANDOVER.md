# WarpBoot — HANDOVER

A fresh AI must be able to continue from this file alone. The full brief is the prompt file the owner gave
(copied to `docs/brief.md`).

## Status per milestone

| Milestone | Status |
|---|---|
| Setup (folder, git, inventory) | done |
| M0 Setup (Vite+TS, headless WebGPU) | not started |
| M1 Reference interpreter | not started |
| M2 GPU core + differential | not started |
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

(filled in as milestones land)

## Decisions

- Repo at `D:\Projects\warpboot`, branch `main`.
- Kernel build host: GitHub Actions (no WSL on this PC).

## Open problems

none yet

## Waiting on the owner

nothing yet
