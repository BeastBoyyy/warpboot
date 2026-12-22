# Fault injection into a whole Linux computer, on a GPU

What happens to a computer when one bit flips? To find out, run it thousands of times with a different flip each time.
WarpBoot does this with complete machines (CPU, virtual memory, Linux, a real program) and splits the work between the
CPU and the GPU by a property we measured: whether a faulty machine still walks the path of the fault-free one.

- Plan and hypotheses, committed before the code and the data: [fault-study-plan.md](fault-study-plan.md)
- All result tables, generated: [bench/results/fault summary](../bench/results/faults/summary.md)
- Paper: [paper/warpboot.pdf](../paper/warpboot.pdf)
- What is known and what we did not find: [prior-art.md](prior-art.md)
- In the browser: `faults.html`, the fault lab (GPU only, no installation; it records its own fault-free run first)

## How it works

1. **Golden run.** Linux has booted; a command is typed, runs a program on real data, and the machine powers off.
   `native/` records the machine every 50,000 steps.
2. **Pruning** (known technique). One replay finds the first access to each flipped bit. Overwritten first: the fault
   vanishes. Never read: it cannot matter. The rest is simulated from its first read.
3. **CPU scouts.** Every fault runs to the next checkpoint on the CPU. If the program counter is off the golden path the
   machine has *strayed*, and the CPU finishes it. If only data differ it is *latent*, and goes to the GPU.
4. **GPU waves.** The GPU follows the golden run from its start and picks latent machines up on the way, so all its
   machines are at the same step and mostly execute the same instruction. After each interval, machines equal to the golden
   run leave (*vanished*), late strays go back to the CPU, and memory pages equal to the golden page are freed.
5. **Outcome.** Vanished, masked (the output is right), silent data corruption (the output is wrong and nothing
   complained), program crash, kernel error, or hang.

`gpu/campaign.ts`, `gpu/campaign.wgsl` and `gpu/core-campaign.wgsl` are the GPU half, `native/src/main.rs` (`serve`) the CPU half, and
`bench/faultlib.ts` (`hybridCampaign`) connects them.

## Programs and data

| Name | Program | Data |
|---|---|---|
| digits | our int8 neural network (`guest/digits.c`, trained by `guest/train-digits.py`) | 60 handwritten digits, UCI Optical Recognition of Handwritten Digits (CC BY 4.0) |
| gzip | BusyBox `gzip`, `gunzip`, `cksum` | 16 KB of *Alice's Adventures in Wonderland* (Project Gutenberg) |
| sha256 | BusyBox `sha256sum` | 48 KB of the same text |
| words | BusyBox `tr`, `sort`, `uniq`, `head` | 2 KB of the same text |
| awk | BusyBox `awk`, sums per class | 20 records of the UCI digits |
| picojpeg, qrduino, wikisort, aes, slre | Embench IoT: JPEG decoding, QR codes, sorting, AES, regular expressions | their own |

## Hypotheses

| | Hypothesis | Result |
|---|---|---|
| H1 | Faulty machines, as they come, reach at least 50% of the throughput of identical ones | **refuted**: 17-28% |
| H2 | At least half of all register flips vanish exactly | supported: 63.5% overall, 9 of 10 programs (`sha256` 47%) |
| H3 | Early stops cut the simulated steps at least 2x | supported: 2.5-6.9x |
| H4 | The GPU beats 16 CPU threads | **refuted for the GPU alone** (6-8x slower); the CPU + GPU split, designed after that, is faster on all ten programs |
| H5 | A flip during kernel code is more often fatal | **refuted**: 20.0% in the kernel, 22.4% in user code |

## Reproduce

Timings need a quiet computer. On Windows, programs without a visible window are slowed down (3.5x in our runs); our scripts opt out
(`bench/full-speed.ps1`), and `fault-report.ts` refuses repeats that differ by more than 10%. Runs we had to discard are in
`bench/results/faults/campaigns-discarded.tsv`.

```sh
cargo build --release --manifest-path native/Cargo.toml     # RUSTFLAGS="-C target-cpu=native" for the published timings
pip install ziglang                                         # C compiler for the guest programs
git clone https://github.com/embench/embench-iot tools/src/embench-iot    # commit 09c2ed8
# tools/data/optdigits/: optdigits.tra and optdigits.tes from the UCI Machine Learning Repository
# tools/data/alice.txt: Project Gutenberg book 11, plain text
npm run fetch-guest                                         # build/guest/Image
node bench/workloads.ts                                     # golden runs -> build/native/*.gold
node bench/faults.ts all reg 16384 3                        # register campaigns
node bench/faults.ts all mem 1000000 3                      # memory campaigns
node bench/coherence.ts                                     # latent, strayed and identical machines on the GPU
node bench/fault-check.ts early                             # steps saved by the early stops
node bench/fault-check.ts replay                            # a sample replayed on the TypeScript reference
node bench/fault-report.ts                                  # tables, figures, numbers of the paper
tectonic paper/warpboot.tex
```

`node bench/fault-try.ts <program> <faults> [gpu|hybrid|both]` runs one campaign and compares every outcome.
Tests: `node --test tests/campaign.test.ts tests/m2-diff-misaligned-pc.test.ts tests/native.test.ts`.

