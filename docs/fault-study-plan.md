# Whole-system fault injection on a GPU: plan and hypotheses

Written 2026-12-22, before any fault-injection code or measurement existed. Results go in
`docs/technical-report.md`; hypotheses that fail are reported as failed.

## Question

Throughput of a GPU emulator collapses (about 10x on our GPU) when every machine runs different code. A fault
injection campaign runs thousands of copies of ONE execution, each with one flipped bit. Do these copies stay
close enough to each other for a GPU to run them at close to its best speed, for a complete computer (MMU, Linux,
user programs)?

## Method

- Golden run: Linux is booted to the shell, a command runs a real program on real data, then powers off.
  The run is a pure function of its input (time = steps), so the golden run is exactly repeatable.
- Fault: one bit flip in one architectural register (x1-x31, pc) at one step, both chosen uniformly.
- Every C steps each faulty machine is compared with the golden run at the same step: all state words, console
  bytes, and every RAM page. Equal means the rest of the run is provably identical (determinism): the machine
  is retired as `vanished`. This early stop is known from GangES, Relyzer and FAIL*; it is not our idea.
- Outcomes: vanished; masked (state differed, output identical); SDC (finished, wrong output); program crash;
  kernel oops or panic; hang (no power-off within the limit).
- Baseline: the same campaign, same early stop, by a native (Rust) interpreter on all CPU threads. The TypeScript
  reference is too slow to be a fair baseline.
- Check: a random sample of GPU outcomes is replayed on the reference interpreter and must match.

## Hypotheses (and what would refute them)

| | Hypothesis | Refuted if |
|---|---|---|
| H1 | Faulty machines keep the GPU coherent: a campaign reaches at least 50% of the steps/s of identical machines at the same count | below 50% |
| H2 | At least half of all register flips vanish exactly | below 50% on most programs |
| H3 | The early stop cuts simulated steps at least 2x | below 2x on most programs |
| H4 | The GPU finishes a campaign faster than the native baseline on all 16 CPU threads | slower |
| H5 | A flip while the kernel runs is more likely to be fatal (crash, panic, hang) than one in user code | not higher, 95% intervals overlap |
