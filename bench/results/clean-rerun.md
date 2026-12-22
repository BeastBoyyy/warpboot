# Benchmarks rerun from a clean build

2026-12-22T07:56:46.424Z, commit 97e24f6, Windows 11,
RTX 4050 Laptop GPU (driver 621.14), Node v24.14.1. Total 9 min.

node_modules, dist, build/riscv-tests and the bare-metal ELFs were deleted first. Results are in the files each
benchmark writes (bench/results/*.log, *.tsv, *.csv, browser-matrix.md).

| Step | Result | Time |
|---|---|---|
| `npm ci` | ok | 3 s |
| `npx tsc -p .` | ok | 2 s |
| `npm run build` | ok | 1 s |
| `node baremetal/build.mjs` | ok | 4 s |
| `node tests/build-riscv-tests.mjs` | ok | 14 s |
| `node bench/boot-ref.ts` | ok | 5 s |
| `node --test tests/m4-linux.test.ts` | ok | 32 s |
| `node bench/mips.ts clean 1,64,256,1024` | ok | 14 s |
| `node bench/scaling.ts` | ok | 122 s |
| `node bench/compile.ts` | ok | 17 s |
| `node bench/linux-boot-ab.ts base` | ok | 45 s |
| `node bench/linux-wall.ts clones 64,256,1024,4096` | ok | 40 s |
| `node bench/linux-wall.ts boot 64,256,320` | ok | 100 s |
| `node bench/browser-matrix.ts` | ok | 143 s |
