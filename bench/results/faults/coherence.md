### Cost of faulty machines on the GPU (sha256, slice 60; ms per 50,000-step slice, M steps/s)

| Machines | Identical | Latent | Strayed |
|---|---|---|---|
| 32 | 27 ms, 59 | 24 ms, 67 | 118 ms, 14 |
| 256 | 22 ms, 574 | 29 ms, 443 | 121 ms, 106 |
| 1,024 | 24 ms, 2142 | 52 ms, 985 | 132 ms, 388 |
| 4,096 | 27 ms, 7529 | 77 ms, 2660 | 147 ms, 1395 |
| 8,192 | 51 ms, 8016 | 102 ms, 4031 | 108 ms, 3796 |
