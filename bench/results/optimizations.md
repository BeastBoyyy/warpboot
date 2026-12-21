# Throughput optimizations (C5), measured one by one

Benchmark: `node bench/mips.ts <label> 1,64,256` — N machines each run warpmark (2.87 M instructions) to
completion on the GPU, runner auto-tuning the per-dispatch budget to ~8 ms. MIPS = retired instructions / wall
time including readbacks. Hardware: NVIDIA RTX 4050 Laptop (6 GB), driver 621.14, Chromium 161 headless
(D3D11 ANGLE / D3D12 Dawn), Windows 11. Raw rows: `bench/results/mips.tsv`.

| # | Change | 1 machine | 64 machines | 256 machines | Kept? |
|---|---|---|---|---|---|
| 0 | Baseline: all state read/written in the storage buffer | 1.42 | 61.75 | 244.87 | — |
| 1 | State in private variables for the whole dispatch (load/save once) | 2.52 | 176.60 | 685.72 | yes |

Experiments that changed nothing or made it worse (not kept):

| Experiment | 1 machine | 256 machines | Note |
|---|---|---|---|
| Dawn robustness off (`--enable-dawn-features=disable_robustness`) | 2.39 | 661.82 | bounds clamping is not the cost; also not available to web pages |
| FXC instead of DXC (`--disable-dawn-features=use_dxc`) | 1.92 | 505.40 | DXC (default) is faster |

Reading: one machine needs ~420 ns per step on this GPU (~800 GPU cycles), consistent with a branch-heavy
interpreter loop on a single SIMT lane with no branch prediction and L1/L2 latency on every fetch. The GPU's
strength is many machines at once (see the scaling study), not one fast hart.
