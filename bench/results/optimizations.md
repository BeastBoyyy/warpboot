# Throughput optimizations (C5), measured one by one

Benchmark: `node bench/mips.ts <label> 1,64,256` — N machines each run warpmark (2.87 M instructions) to
completion on the GPU, runner auto-tuning the per-dispatch budget to ~8 ms. MIPS = retired instructions / wall
time including readbacks. Hardware: NVIDIA RTX 4050 Laptop (6 GB), driver 621.14, Chromium 161 headless
(D3D11 ANGLE / D3D12 Dawn), Windows 11. Raw rows: `bench/results/mips.tsv`.

| # | Change | 1 machine | 64 machines | 256 machines | Kept? |
|---|---|---|---|---|---|
| 0 | Baseline: all state read/written in the storage buffer | 1.42 | 61.75 | 244.87 | — |
| 1 | State in private variables for the whole dispatch (load/save once) | 2.52 | 176.60 | 685.72 | yes |
| 2 | Copy-on-write RAM support compiled in (machines here use private RAM) | 2.40 | 163.4 | 640.4 | yes (needed for M6) |
| 3 | TLB (1 fetch + 1 data entry, store-snooped) — cost on bare metal, where nothing is translated | 2.15-2.18 | 154.0-156.8 | 609.1-620.6 | yes (pays off under Sv32, see Linux) |
| 4 | Non-stalling readback: next batch queued before this batch's state is mapped (`runner.pipeline`) | 2.23-2.26 | 163.0-164.3 | 653.8-658.9 | yes (page default) |
| 5 | Fetch cache: page of the last fetch + RAM index of its first word; fetches in that page skip translation and the copy-on-write lookup | 2.44-2.83 | 167.4-168.8 | 678.9-683.2 | yes |
| 7 | Decoded-instruction cache (16-entry instruction-word cache in private memory, generation-flushed; decode itself is a few shifts) | 2.17-2.27 | 164.0-166.6 | 665.2-667.1 | no (slower than row 5: private arrays live in local memory, the RAM word is already in L1) |
| 8 | Per-dispatch budget: fixed 2,000 / 20,000 / 200,000 steps vs auto-tuned to ~8 ms | 1.66 / 2.25 / 2.51 vs 2.50 | 108.3 / 163.9 / 186.5 vs 170.4 | 429.0 / 686.6 / 742.5 vs 668.4 | auto-tune kept: fewer, longer dispatches give up to +8% throughput but 80+ ms dispatches stall the page and approach the 2 s Windows GPU timeout as machines grow; `runner.targetMs` can be raised for batch work |
| 9 | Register file in workgroup memory (`[reg * 64 + lane]`) instead of a private array | 3.40-3.43 vs 3.14-3.15 | — | 726.7-728.4 vs 700.2-705.5 | yes |
| 10 | Instruction line buffer: 16 words per lane in workgroup memory, refilled from the fetch-cache page | 2.87 vs 3.41-3.43 | — | 1,024: 2,679-2,685 vs 2,822-2,893 | no (fetches already hit L1; random programs drop to 127 vs 199 M steps/s) |
| 11 | Timer/interrupt check every step vs never (upper bound only, incorrect) | 3.57-3.58 vs 3.40-3.43 | — | 1,024: 2,927-2,978 vs 2,854-2,886 | not pursued: at most ~5% to gain from an event-driven check |
| 12 | Timer and interrupt delivery without a host round-trip | — | — | — | by design since M2 (CLINT/PLIC in the shader, WFI fast-forward); no host-driven variant exists to compare |
| 6 | Splitting the big `switch` into functions | — | — | — | not applicable: the core is already ~20 WGSL functions and DXC inlines all of them; compile time 3.7-3.8 s (`node bench/compile.ts`) |

Row 9 uses the time-based A/B bench `node bench/exp.ts base,regs-private 1,256,1024 2` (warpmark-loop, 1 s warm-up,
4 s measured, variants alternated; the column "64" is replaced by 1,024 machines: 2,837-2,854 vs 2,767-2,770 MIPS).
On divergent random programs (`WORKLOAD=random`) it is also ahead: 1 machine 3.11-3.12 vs 2.84 M steps/s,
256: 52.1 vs 47.4, 1,024: 198.4 vs 178.9-180.1. Raw rows: `bench/results/exp.tsv`.

Rows 3-4 are two alternating runs each (`node bench/mips.ts tlb-code`, `PIPELINE=1 node bench/mips.ts tlb+pipeline`);
the TLB's bare-metal cost is the store snoop in `ram_wr` plus the extra branch in `translate`. Row 5: two runs of
`node bench/mips.ts fetch-cache` (no pipelining), compared with row 3. Every kept change passed the differential
runs (1.02e8 steps plain, 1.02e8 with paging, 5.1e7 paging + copy-on-write, 0 mismatches) and its planted-bug
variant is caught (`tests/m2-diff-planted.test.ts`).

## Under Linux: TLB and fetch cache

`node bench/linux-boot-ab.ts base,no-tlb,no-fetch-cache,no-tlb-no-fetch-cache 2`: one machine boots Linux to the
shell prompt on the GPU (~46.7 M instructions, Sv32 on from early boot), each variant twice, alternated. The
variants turn off the kept change by making its lookup never hit (`gpu/experiments.ts`). Raw rows:
`bench/results/linux-boot-ab.tsv`.

| # | Variant | Boot to prompt | MIPS |
|---|---|---|---|
| 13 | current core (TLB + fetch cache) | 16.97-17.12 s | 2.73-2.76 |
| | no TLB (every translation walks the tables) | 18.40-18.51 s | 2.52-2.54 |
| | no fetch cache (every fetch translates) | 21.19-21.54 s | 2.17-2.21 |
| | neither | 30.76-31.02 s | 1.51-1.52 |

Together they make the Linux boot 1.82x faster; each alone recovers most of it because each removes most of
the other's work (the fetch cache skips the fetch TLB; the TLB makes a fetch-cache miss cheap). This is what
row 3's bare-metal cost buys.

Experiments that changed nothing or made it worse (not kept):

| Experiment | 1 machine | 256 machines | Note |
|---|---|---|---|
| Dawn robustness off (`--enable-dawn-features=disable_robustness`) | 2.39 | 661.82 | bounds clamping is not the cost; also not available to web pages |
| FXC instead of DXC (`--disable-dawn-features=use_dxc`) | 1.92 | 505.40 | DXC (default) is faster |

Reading: one machine needs ~420 ns per step on this GPU (~800 GPU cycles), consistent with a branch-heavy
interpreter loop on a single SIMT lane with no branch prediction and L1/L2 latency on every fetch. The GPU's
strength is many machines at once (see the scaling study), not one fast hart.

## Second core (2026-12-22): made for machines at different points of one program

Everything above is about `gpu/core.wgsl`, the core the page uses. Fault-injection campaigns (`docs/fault-study.md`) need
machines that sit at different instructions, so `gpu/core-campaign.wgsl` rewrites the hot path: all common instructions share one
straight path with one place that touches memory, and each lane has a 16-entry TLB in workgroup memory. Both cores alternated in one session,
two rounds each (`node bench/exp.ts base,campaign ...`, `node bench/linux-boot-ab.ts base,campaign`):

| Bench | general core | campaign core | |
|---|---|---|---|
| One machine boots Linux | 16.8-16.9 s | 18.7-19.1 s | 12% slower |
| warpmark, 1 machine (M steps/s) | 3.48-3.50 | 2.87-2.89 | -18% |
| warpmark, 1,024 machines, all in step | 2,890-2,911 | 2,139-2,142 | -26% |
| a different random program per machine, 1,024 | 199-201 | 186-187 | -7% |
| `WORKLOAD=phase`: one program, no two machines at the same instruction, 256 | 159-160 | 270-271 | **+69%** |
| the same, 1,024 machines | 561-568 | 1,048-1,052 | **+86%** |

Tried on the campaign core, `exp.ts` warpmark 1 / 1,024 machines and `phase` 256 machines, M steps/s:

| # | Change | before | after | Kept? |
|---|---|---|---|---|
| 14 | Last fetch page (tag, base) in private registers in front of the TLB | 2.63 / 1,988 / 266 | 2.86 / 2,114 / 267 | yes |
| 15 | Each instruction group behind its own branch, so machines in step skip the others | 2.86 / 2,109 / 267 | 2.86 / 2,111 / 247 | no |
| 16 | No read before a whole-word store | 2.86 / 2,111 / 268 | 2.84 / 2,104 / 268 | no |
| 17 | Last load and store pages in private registers too | 2.86 / 2,111 / 268 | 2.78 / 2,066 / 256 | no |
