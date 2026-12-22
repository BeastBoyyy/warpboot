### Cost of faulty machines on the GPU (sha256, slice 60; ms per 50,000-step slice, M steps/s)

| Machines | Identical | Latent | Strayed | Latent and strayed as they come | Mixed / identical |
|---|---|---|---|---|---|
| 32 | 22 ms, 72 | 22 ms, 74 | 125 ms, 13 | 79 ms, 20 | 28% |
| 256 | 23 ms, 566 | 29 ms, 448 | 133 ms, 96 | 133 ms, 96 | 17% |
| 1,024 | 24 ms, 2179 | 54 ms, 943 | 144 ms, 355 | 132 ms, 388 | 18% |
| 4,096 | 27 ms, 7728 | 80 ms, 2557 | 160 ms, 1282 | 149 ms, 1378 | 18% |
| 7,680 | 48 ms, 8000 | 103 ms, 3728 | 288 ms, 1333 | 175 ms, 2199 | 27% |
