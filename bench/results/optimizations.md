# Throughput optimizations (C5), measured one by one

Benchmark: `node bench/mips.ts <label> 1,64,256` — N machines each run warpmark (2.87 M instructions) to
completion on the GPU, runner auto-tuning the per-dispatch budget to ~8 ms. MIPS = retired instructions / wall
time including readbacks. Hardware: NVIDIA RTX 4050 Laptop (6 GB), driver 621.14, Chromium 161 headless
(D3D11 ANGLE / D3D12 Dawn), Windows 11. Raw rows: `bench/results/mips.tsv`.

| # | Change | 1 machine | 64 machines | 256 machines | Kept? |
|---|---|---|---|---|---|
| 0 | Baseline: all state read/written in the storage buffer | 1.42 | 61.75 | 244.87 | — |
| 1 | State in private variables for the whole dispatch (load/save once) | 2.52 | 176.60 | 685.72 | yes |
