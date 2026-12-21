# Benchmarks rerun from a clean build

2026-12-21T22:11:01.095Z, commit c8aa20f, Windows 11,
RTX 4050 Laptop GPU (driver 621.14), Node v24.14.1. Total 9 min.

node_modules, dist, build/riscv-tests and the bare-metal ELFs were deleted first. Results are in the files each
benchmark writes (bench/results/*.log, *.tsv, *.csv, browser-matrix.md).

| Step | Result | Time |
|---|---|---|
| `npm ci` | ok | 5 s |
| `npx tsc -p .` | ok | 3 s |
| `npm run build` | ok | 2 s |
| `node baremetal/build.mjs` | ok | 2 s |
| `node tests/build-riscv-tests.mjs` | ok | 18 s |
| `node bench/boot-ref.ts` | ok | 6 s |
| `node --test tests/m4-linux.test.ts` | ok | 30 s |
| `node bench/mips.ts clean 1,64,256,1024` | ok | 13 s |
| `node bench/scaling.ts` | ok | 154 s |
| `node bench/compile.ts` | ok | 15 s |
| `node bench/linux-wall.ts clones 64,256,1024,4096` | ok | 36 s |
| `node bench/linux-wall.ts boot 64,256,320` | ok | 93 s |
| `node bench/browser-matrix.ts` | ok | 135 s |
