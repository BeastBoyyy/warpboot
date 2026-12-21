# Differential total

Run 2026-12-21T21:53:43.246Z, core sources sha256/16 `c21c0ebcf7a801b9` (gpu/core.wgsl, ref/machine.ts, ref/layout.ts),
RTX 4050 Laptop, Chromium 161 headless. Each row compares GPU and reference after every chunk (state, IO, RAM hash).

| Test | Settings | Steps | Mismatches |
|---|---|---|---|
| m2-diff.test.ts | DIFF_SEED=1 DIFF_PAGING=0 DIFF_COW=0 DIFF_MACHINES=1024 DIFF_CHUNKS=10 | 102,400,000 | 0 |
| m2-diff.test.ts | DIFF_SEED=1025 DIFF_PAGING=1 DIFF_COW=0 DIFF_MACHINES=1024 DIFF_CHUNKS=10 | 102,400,000 | 0 |
| m2-diff.test.ts | DIFF_SEED=2049 DIFF_PAGING=0 DIFF_COW=1 DIFF_MACHINES=512 DIFF_CHUNKS=20 | 102,400,000 | 0 |
| m2-diff.test.ts | DIFF_SEED=3073 DIFF_PAGING=1 DIFF_COW=1 DIFF_MACHINES=512 DIFF_CHUNKS=20 | 102,400,000 | 0 |
| m2-diff.test.ts | DIFF_SEED=4097 DIFF_PAGING=0 DIFF_COW=0 DIFF_MACHINES=1024 DIFF_CHUNKS=10 | 102,400,000 | 0 |
| m2-diff.test.ts | DIFF_SEED=5121 DIFF_PAGING=1 DIFF_COW=0 DIFF_MACHINES=1024 DIFF_CHUNKS=10 | 102,400,000 | 0 |
| m2-diff.test.ts | DIFF_SEED=6145 DIFF_PAGING=0 DIFF_COW=1 DIFF_MACHINES=512 DIFF_CHUNKS=20 | 102,400,000 | 0 |
| m2-diff.test.ts | DIFF_SEED=7169 DIFF_PAGING=1 DIFF_COW=1 DIFF_MACHINES=512 DIFF_CHUNKS=20 | 102,400,000 | 0 |
| m4-linux-diff.test.ts |  | 600,000,000 | 0 |
| **total** | | **1,419,200,000** | **0** |
