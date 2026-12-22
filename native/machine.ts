// Writes a machine that is ready to boot Linux, for `warpboot-native session`: node native/machine.ts <out.bin> [RAM MiB]
import { readFileSync, writeFileSync } from 'node:fs';
import { linuxMachine } from '../ref/boot.ts';
import { machineFile } from '../ref/machinefile.ts';
import { BOOTARGS } from '../bench/workloads.ts';

writeFileSync(process.argv[2], machineFile([linuxMachine(readFileSync('build/guest/Image'), Number(process.argv[3] ?? 64) << 20, BOOTARGS)]));
