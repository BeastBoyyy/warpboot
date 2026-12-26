// Writes a machine that is ready to boot Linux, for `warpboot-native session`: node native/machine.ts <out.bin> [RAM MiB, 0 = default] [alpine]
import { writeFileSync } from 'node:fs';
import { machineFile } from '../ref/machinefile.ts';
import { guest } from './session.ts';

writeFileSync(process.argv[2], machineFile([guest({ ramMiB: Number(process.argv[3]) || undefined, alpine: process.argv[4] === 'alpine' })]));
