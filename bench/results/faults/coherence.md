### Cost of faulty machines on the GPU (sha256, slice 60; ms per 50,000-step slice, M steps/s)

| Machines | Identical | Latent | Strayed | Latent and strayed as they come | Mixed / identical |
|---|---|---|---|---|---|
| 32 | 27 ms, 59 | 21 ms, 75 | 125 ms, 13 | 78 ms, 21 | 35% |
| 256 | 22 ms, 582 | 29 ms, 443 | 135 ms, 95 | 132 ms, 97 | 17% |
| 1,024 | 23 ms, 2246 | 54 ms, 948 | 143 ms, 358 | 132 ms, 389 | 17% |
| 4,096 | 26 ms, 7969 | 81 ms, 2528 | 157 ms, 1301 | 147 ms, 1392 | 17% |
| 8,192 | 22 ms, 18534 | 62 ms, 6660 | 153 ms, 2675 | 98 ms, 4171 | 23% |
