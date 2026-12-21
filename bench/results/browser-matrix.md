# Browser matrix

Run 2026-12-21T22:11:00.855Z on Windows 11, RTX 4050 Laptop (driver 621.14). Firefox and Chrome are not installed on this PC.
"GPU flags" = `--enable-unsafe-webgpu --use-angle=d3d11 --disable-gpu-watchdog`.

| Browser | Flags | WebGPU adapter | Bare-metal hello | Linux |
|---|---|---|---|---|
| Chromium (Playwright bundled, headless) 161.0.8219.4 | default | WebGPU is present but no adapter was found (GPU blocklisted or drivers missing). | no (page.waitForFunction: Timeout 30000ms exceeded.) | not run |
| Chromium (Playwright bundled, headless) 161.0.8219.4 | GPU flags | nvidia lovelace | yes | shell prompt in 23 s |
| Microsoft Edge (installed, headless) 159.0.4402.72 | default | nvidia lovelace | yes | shell prompt in 24 s |
| Microsoft Edge (installed, headless) 159.0.4402.72 | GPU flags | nvidia lovelace | yes | shell prompt in 25 s |
