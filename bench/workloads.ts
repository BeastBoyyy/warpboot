// Workloads of the fault-injection study: real programs on real data inside the Linux guest. For each one this
// builds the guest files, boots Linux to the shell, types the command and records the golden run (native/).
//   node bench/workloads.ts [name...]   -> build/native/<name>.gold and bench/results/faults/workloads.tsv
// Needs: native/ built, build/guest/Image, `pip install ziglang`, and in tools/: src/embench-iot, data/optdigits,
// data/alice.txt (see docs/fault-study.md). Benchmarks and data are not redistributed.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { linuxMachine } from '../ref/boot.ts';
import { machineFile } from '../ref/machinefile.ts';
import { buildCpio, type CpioFile } from '../ref/cpio.ts';

const run = promisify(execFile);
export const NATIVE = `native/target/release/warpboot-native${process.platform === 'win32' ? '.exe' : ''}`;
export const RAM = 32 << 20, C = 50_000;
// No time stamps (they would make any timing change look like wrong output); a kernel panic reboots = ends the run.
export const BOOTARGS = 'console=ttyS0 quiet printk.time=0 panic=-1';
const EM = 'tools/src/embench-iot';

interface Workload { what: string; cmd: string; c?: string[]; files?: () => CpioFile[] }
const text = (bytes: number) => () => {
  const t = readFileSync('tools/data/alice.txt', 'utf8').replace(/\r/g, '').replace(/[^\x00-\x7f]/g, "'");
  const from = t.indexOf('CHAPTER I.', t.indexOf('*** START'));
  return [{ path: 'text', data: t.slice(from, from + bytes) }];
};
const digits = (lines: number) => () => [{ path: 'digits.csv', data: readFileSync('tools/data/optdigits/optdigits.tes', 'latin1').split('\n').slice(0, lines).join('\n') + '\n' }];
const embench = (name: string, files: string[]): Workload => ({ what: `Embench ${name}`, cmd: '/prog', c: files.map((f) => `${EM}/src/${name}/${f}`) });

export const WORKLOADS: Record<string, Workload> = {
  digits: { what: 'int8 neural network, 60 handwritten digits (UCI)', cmd: '/prog /digits.csv', c: ['guest/digits.c'], files: digits(60) },
  gzip: { what: 'gzip and gunzip, 16 KB of a novel', cmd: 'gzip -c /text | tee /tmp/z | cksum; gunzip -c /tmp/z | cksum', files: text(16384) },
  sha256: { what: 'sha256sum, 48 KB of a novel', cmd: 'sha256sum /text', files: text(49152) },
  words: { what: 'word frequencies (tr, sort, uniq), 2 KB of a novel', cmd: "tr -cs A-Za-z '\\n' </text | sort | uniq -c | sort -rn | head -n 12", files: text(2048) },
  awk: { what: 'awk per-class statistics, 20 digit records (UCI)', cmd: "awk -F, '{n[$65]++; for(i=1;i<65;i++) s[$65]+=$i} END {for(k=0;k<10;k++) print k, n[k], s[k]}' /digits.csv", files: digits(20) },
  picojpeg: embench('picojpeg', ['libpicojpeg.c', 'picojpeg_test.c']),
  qrduino: embench('qrduino', ['qrencode.c', 'qrframe.c', 'qrtest.c']),
  wikisort: embench('wikisort', ['libwikisort.c']),
  aes: embench('nettle-aes', ['nettle-aes.c']),
  slre: embench('slre', ['libslre.c']),
};

/** All of Embench, for the comparison with gem5 (bench/gem5.ts): golden runs are called e-<program>. */
export const EMBENCH = ['aha-mont64', 'crc32', 'depthconv', 'edn', 'huffbench', 'matmult-int', 'md5sum', 'nettle-aes', 'nettle-sha256', 'nsichneu', 'picojpeg', 'qrduino', 'sglib-combined', 'slre', 'statemate', 'tarfind', 'ud', 'wikisort', 'xgboost'];

/** Builds a static RV32IMA Linux program. */
export async function compile(c: string[], out: string): Promise<void> {
  const emb = c[0].startsWith(EM);
  await run('python', ['-m', 'ziglang', 'cc', '-target', 'riscv32-linux-musl', '-mcpu=generic_rv32+m+a', '-mabi=ilp32', '-O2', '-static', '-s', '-w', '-fno-sanitize=all',
    ...(emb ? ['-DCPU_MHZ=1', '-DWARMUP_HEAT=0', '-DGLOBAL_SCALE_FACTOR=1', `-I${EM}/support`, `${EM}/support/beebsc.c`, 'guest/embench-main.c'] : []), ...c, '-lm', '-o', out]);
}
export const embenchSources = (name: string) => readdirSync(`${EM}/src/${name}`).filter((f) => f.endsWith('.c')).sort().map((f) => `${EM}/src/${name}/${f}`);

export async function build(name: string): Promise<string> {
  const w = name.startsWith('e-') ? { ...embench(name.slice(2), []), c: embenchSources(name.slice(2)) } : WORKLOADS[name], dir = `build/native/${name}`;
  mkdirSync(dir, { recursive: true });
  const files = w.files?.() ?? [];
  if (w.c) {
    await compile(w.c, `${dir}/prog`);
    files.push({ path: 'prog', data: readFileSync(`${dir}/prog`), mode: 0o100755 });
  }
  files.push({ path: 'run', data: `${w.cmd}\necho "exit $?"\npoweroff -f\n` });
  writeFileSync(`${dir}/boot.bin`, machineFile([linuxMachine(readFileSync('build/guest/Image'), RAM, BOOTARGS, buildCpio(files))]));
  await run(NATIVE, ['prep', `${dir}/boot.bin`, `${dir}/start.bin`, 'sh /run']);
  const { stdout } = await run(NATIVE, ['record', `${dir}/start.bin`, `build/native/${name}.gold`, String(C), '100000000']);
  writeFileSync(`${dir}/golden.txt`, stdout);
  rmSync(`${dir}/boot.bin`);
  return stdout;
}

if (import.meta.main) {
  if (!existsSync(NATIVE)) throw new Error('build native/ first: cargo build --release');
  const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(WORKLOADS);
  const out = await Promise.all(names.map((n) => build(n).catch((e) => `FAILED ${e.stderr ?? e}`)));
  names.forEach((n, i) => console.log(`== ${n}\n${out[i]}`));
  if (process.argv.length <= 2) {
    mkdirSync('bench/results/faults', { recursive: true });
    writeFileSync('bench/results/faults/workloads.tsv', 'name\tprogram\tgolden_steps\tcheckpoints\tchanged_pages\n' + names.map((n, i) => { const m = /golden: (\d+) steps, (\d+) checkpoints, (\d+)/.exec(out[i])!; return [n, WORKLOADS[n].what, m[1], m[2], m[3]].join('\t'); }).join('\n') + '\n');
  }
}
