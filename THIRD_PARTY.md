# Third-party components

Everything here is free, open source, and was downloaded anonymously (no account, no form).

## Shipped with the web demo (bundled into `dist/`)

| Component | Version | Licence | Obtained from | Licence text |
|---|---|---|---|---|
| xterm.js (`@xterm/xterm`) | 6.0.0 | MIT | npm | `docs/xterm-LICENSE.txt` |

## Shipped in the release (guest images, built by `kernel/build.sh` on GitHub Actions)

| Component | Version | Licence | Obtained from |
|---|---|---|---|
| Linux kernel | 6.12.123 | GPL-2.0-only | https://cdn.kernel.org (tarball) |
| BusyBox | 1.38.0 | GPL-2.0-only | downloaded by Buildroot |
| musl libc | 1.2.6 | MIT | downloaded by Buildroot |
| GCC runtime (libgcc, linked into the userland) | 15.3.0 | GPL-3.0 with the GCC Runtime Library Exception | downloaded by Buildroot (toolchain) |
| Linux kernel headers (used to build musl) | 6.12.120 | GPL-2.0-only with the syscall note | downloaded by Buildroot |
| Buildroot (build system, its skeleton files) | 2026.11 | GPL-2.0-or-later | https://buildroot.org/downloads/ |

The corresponding source for these binaries (Buildroot `make legal-info` output with every package's source
tarball and licence, the Linux source tarball, and our exact configs) is `gpl-sources.tar.gz` in the same
GitHub release as the images.

## Tools used to build and test (not redistributed)

| Tool | Version | Licence | Obtained from |
|---|---|---|---|
| Node.js | 24.14.1 | MIT | already installed |
| TypeScript | 7.x | Apache-2.0 | npm |
| Vite | 8.4.5 | MIT | npm |
| Playwright + Chromium headless shell | 1.66 / 161 | Apache-2.0 / BSD-3-Clause | npm, `npx playwright install chromium` |
| @webgpu/types, @types/node | 0.1.74, 26.x | BSD-3-Clause, MIT | npm |
| xPack RISC-V GCC (`riscv-none-elf-gcc`) | 15.2.0-1 | GPL-3.0 with GCC runtime exception (binutils GPL-3.0) | https://github.com/xpack-dev-tools/riscv-none-elf-gcc-xpack/releases |
| riscv-tests (test sources, built locally and in CI) | commit d11abcf | BSD-3-Clause | https://github.com/riscv-software-src/riscv-tests |
| gcc-riscv64-unknown-elf (CI only) | Ubuntu 24.04 package | GPL-3.0 | apt |
| ffmpeg (GIF/MP4 recording) | winget package | LGPL/GPL | winget |

Programs in `baremetal/` (hello, warpmark) and `kernel/hello.c` are ours (MIT). No code from the projects in
`docs/prior-art.md` is included.
