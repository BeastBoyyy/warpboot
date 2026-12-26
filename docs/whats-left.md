# What is left to do

State of 2026-12-26. The plan and the reasons behind it: [improvement-plan.md](improvement-plan.md). Everything below was checked on the
test laptop (i5-13450HX, 16 threads, RTX 4050 Laptop) unless it says otherwise.

## Where the plan stands

| Step | State | Result |
|---|---|---|
| 1. Live demo, CI gaps | done | <https://beastboyyy.github.io/warpboot/> |
| 2. Official RISC-V tests (ACT 4) | done | 501 of 501 pass on all four engines (235 without C, 266 with C) |
| 3. Translating CPU engine | done, goal missed in part | 3.4x to 6.9x on the ten programs (goal: 5x on all), 0 mismatches |
| 4. GPU translation | done, stopped by its own rule | 1.35x on a whole `sha256` campaign (goal: 3x), so it is off by default |
| 5. Fault campaigns again | **half done** | register flips finished, memory flips stopped at the seventh of ten programs |
| 6. C extension and Alpine | done | Python 3.14, SQLite and git run in the guest |
| 7. Defective units, gem5 | **started** | the model works in two engines; nothing has been compared with gem5 yet |
| 8. README, paper, reports | **started** | README partly updated; the paper still has the old main result |

## The result so far, and why the paper must change

The published speedups (1.21x for register flips, 2.77x for memory flips) compare the GPU with our old CPU interpreter. The CPU engine now translates.
Register flips, 16,384 per program, sums of the medians of three runs over ten programs:

| | Seconds |
|---|---|
| 16 CPU threads, interpreter (the old baseline) | 229.1 |
| 16 CPU threads, translated | 49.6 |
| the same threads + GPU | 52.7 |
| GPU alone (one run) | 667.4 |

- **For register flips the GPU no longer helps.** It makes the campaign slightly slower in all ten programs (0.89x to 0.96x, median of three runs).
- **For memory flips it looks like no gain either:** 0.84x to 1.01x in the four programs with clean timings.
- With 100,000 samples on `sha256` it gained 1.2x (one run). That is the best case seen so far.
- All engines agree on every outcome so far: 0 mismatches.

These numbers are preliminary: some repeats still differ too much (see step 5).

## Step 5: finish the campaigns

1. Finish the memory flips. The run was stopped by hand during `qrduino`, after two of its three repeats; nothing is running now.
   `node bench/faults.ts awk,picojpeg,qrduino,wikisort,aes,slre mem 1000000 3` adds rows, so first do what point 2 says for `awk`, `picojpeg` and `qrduino`.
2. Repeat what differs by more than 10% between runs, because `fault-report.ts` refuses it: register flips of `words` (1.16) and `awk` (1.24), and memory flips of `awk`
   (1.41) and `picojpeg` (1.20), when other work ran at the same time. First move their rows (and the two repeats of `qrduino`) from `campaigns.tsv` to `campaigns-discarded.tsv`.
3. `node bench/fault-check.ts replay` and `node bench/fault-check.ts early`: the loop detector has changed since they were last run.
4. `node bench/fault-report.ts` writes the tables, figures and the numbers of the paper. It was extended for the new engines but **has not been run since**, and
   until then `summary.md`, the figures and `paper/gen/` show version 1.1.
5. If wanted, larger campaigns (100,000 register samples) on all programs, to see whether the 1.2x holds.

Timings need a quiet computer: do not build or test anything meanwhile.

## Step 7: defective units and gem5

A fault can now be a stuck wire in an adder, shifter, logic unit or multiplier, for the whole machine or for one process (`ref/defect.ts`, `native/src/defect.rs`).

- **Checked:** the circuits give right results when nothing is broken; native engine = reference over 20 million steps of random programs on broken units.
- **The wiring is our own textbook design**, not the netlist of a real chip. Say so wherever results appear.
- **Not checked:** everything on the gem5 side. The trial run (two programs) was cancelled while it was still compiling gem5, after about an
  hour. Whether our patch compiles is not known.

Next:

1. When the campaigns are finished, rebuild the native engine: `cargo build --release --manifest-path native/Cargo.toml`. An older build fails the new test.
2. Repeat the trial: `gh workflow run gem5.yml -f programs='["crc32","huffbench"]' -f flips=40`. If it is good, start the full run: `gh workflow run gem5.yml`
   (19 Embench programs, 400 defects and 400 register flips each).
3. `node bench/gem5.ts fetch`, `here`, `compare`. **None of these three has been run yet.** Read some outcomes by hand before trusting the table.
4. Report whether both put the programs in the same order, also if they do not. That is what this step is for.
5. If wanted: defects during the ten Linux workloads, kernel included.

## Step 8: texts

- **Paper:** abstract, evaluation, limitations and conclusion rest on the old baseline. New main result: which faults stay in step still holds, but against a translating
  CPU the GPU gains little or nothing. H4 needs a new answer. Rebuild with `tectonic paper/warpboot.tex`.
- **README:** the table and figure in the fault section, once `fault-report.ts` has run. A notice above them says that they are out of date.
- **[fault-study.md](fault-study.md):** H4, the new engines, defective units, how to run the gem5 comparison.
- **[technical-report.md](technical-report.md), [HANDOVER.md](../HANDOVER.md), [prior-art.md](prior-art.md):** translation, C extension, ACT 4, Alpine. No search was made for earlier work on
  translating a guest system to GPU code beyond Trail of Bits, so do not call it new.
- **[improvement-plan.md](improvement-plan.md):** the result of each step.
- **A new release:** the latest one, v1.1.0, has none of this.

## Known problems, not fixed

- The GPU's advantage was the reason for the project's main claim. What remains is many machines at once in a browser, exact repeatability, and the fault study itself.
- Every restore of a snapshot in the page keeps the old GPU buffers allocated (`GpuMachines.destroy()` exists but is not called there).
- If a worker thread of the native `session` crashes, the client waits forever.
- mtime and mcycle are one counter; PMP is stored but not enforced.
- GPU translation refuses machines with the C extension.
- The ACT 4 tests come from a GitHub artifact that expires after 90 days; `act4.yml` builds them again. CI does not run them.
- The Alpine packages come from one person's port without a licence. They must not be put into this repository or a release.
- Everything was measured on one laptop. AMD, Intel and Apple GPUs, Firefox and Safari are untested.
