# Benchmarks rerun from a clean build

2026-12-22T08:14:10.596Z, commit "Two GPU cores" (the one before v1.1.0), Windows 11,
RTX 4050 Laptop GPU (driver 621.14), Node v24.14.1. Total 10 min.

node_modules, dist, build/riscv-tests and the bare-metal ELFs were deleted first. Results are in the files each
benchmark writes (bench/results/*.log, *.tsv, *.csv, browser-matrix.md).

| Step | Result | Time |
|---|---|---|
| `npm ci` | ok | 3 s |
| `npx tsc -p .` | ok | 2 s |
| `npm run build` | ok | 1 s |
| `node baremetal/build.mjs` | ok | 2 s |
| `node tests/build-riscv-tests.mjs` | ok | 14 s |
| `node bench/boot-ref.ts` | ok | 5 s |
| `node --test tests/m4-linux.test.ts` | ok | 97 s |
| `node bench/mips.ts clean 1,64,256,1024` | ok | 27 s |
| `node bench/scaling.ts` | ok | 131 s |
| `node bench/compile.ts` | ok | 15 s |
| `node bench/linux-boot-ab.ts base` | ok | 46 s |
| `node bench/linux-wall.ts clones 64,256,1024,4096` | ok | 35 s |
| `node bench/linux-wall.ts boot 64,256,320` | ok | 105 s |
| `node bench/browser-matrix.ts` | ok | 124 s |

During this run a test suite left running by mistake shared the GPU and slowed it 4-5x for some minutes (warpmark on 1,024 machines: 682 MIPS instead of about 2,900). The Linux boot test,
`mips.ts`, `scaling.ts` and `linux-wall.ts` were therefore repeated right after it with the GPU's clocks logged (all samples under load at full clock), and
their files hold the repeated runs. Rows of the slowed run were removed from `mips.tsv`.
