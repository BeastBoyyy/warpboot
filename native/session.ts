// Linux machines as a library: run commands, save a machine, and continue from the saved state as often as you like.
// Client of `warpboot-native session` (native/src/session.rs).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linuxMachine } from '../ref/boot.ts';
import { buildCpio, type CpioFile } from '../ref/cpio.ts';
import type { Machine } from '../ref/machine.ts';
import { machineFile } from '../ref/machinefile.ts';
import { BOOTARGS, NATIVE } from '../bench/workloads.ts';

/** status: ok = the command ended, with `code`. timeout, stuck (everything sleeps for good) and halted end the machine:
 *  `out` is what it printed until then, and the way on is to fork a snapshot. steps = instructions the machine ran. */
export interface Result { status: 'ok' | 'timeout' | 'stuck' | 'halted'; code: number; out: string; steps: number }
interface Answer { status: string; value: number; steps: number; text: Buffer }

/** `files` are put into the file system. `alpine`: with Python and git (scripts/fetch-alpine.mjs), and 256 MiB. */
export interface Guest { image?: string; ramMiB?: number; files?: CpioFile[]; alpine?: boolean }
export function guest(o: Guest): Machine {
  const files = o.files && buildCpio(o.alpine ? o.files.map((f) => ({ ...f, path: `alpine/${f.path}` })) : o.files);
  const initrd = o.alpine ? Buffer.concat([readFileSync('build/guest/alpine.cpio'), ...(files ? [files] : [])]) : files;
  return linuxMachine(readFileSync(o.image ?? 'build/guest/Image'), (o.ramMiB ?? (o.alpine ? 256 : 64)) << 20, BOOTARGS, initrd, o.alpine);
}

export class Session {
  private p: ChildProcess;
  private waiting = new Map<number, { done: (a: Answer) => void; fail: (e: Error) => void }>();
  private tag = 0;
  private buf: Buffer = Buffer.alloc(0);

  private constructor(machine: string) {
    this.p = spawn(NATIVE, ['session', machine], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.p.stdout!.on('data', (d: Buffer) => { this.buf = Buffer.concat([this.buf, d]); while (this.parse()); });
    const gone = (why: string) => { for (const w of this.waiting.values()) w.fail(new Error(why)); this.waiting.clear(); };
    this.p.on('error', (e) => gone(`${NATIVE}: ${e.message} (cargo build --release in native/)`));
    this.p.on('close', () => gone('the session ended'));
    this.p.stdin!.on('error', () => {});  // 'close' tells
  }

  /** Boots Linux. Machine 0 is then ready. */
  static async boot(o: Guest = {}): Promise<Session> {
    const dir = mkdtempSync(join(tmpdir(), 'warpboot-')), file = join(dir, 'machine.bin');
    try {
      writeFileSync(file, machineFile([guest(o)]));
      const s = new Session(file);
      await new Promise<Answer>((done, fail) => s.waiting.set(0, { done, fail }));
      return s;
    } finally { rmSync(dir, { recursive: true }); }
  }

  private parse(): boolean {
    const nl = this.buf.indexOf(10);
    if (nl < 0) return false;
    const [tag, status, value, steps, bytes] = this.buf.toString('latin1', 0, nl).split(' '), end = nl + 1 + Number(bytes);
    if (this.buf.length < end) return false;
    const w = this.waiting.get(Number(tag)), text = this.buf.subarray(nl + 1, end);
    this.waiting.delete(Number(tag));
    this.buf = this.buf.subarray(end);
    if (status === 'error') w?.fail(new Error(text.toString())); else w?.done({ status, value: Number(value), steps: Number(steps), text });
    return true;
  }
  private ask(op: string, id: number, command?: Buffer, limit = 0): Promise<Answer> {
    return new Promise((done, fail) => {
      if (this.p.exitCode !== null || !this.p.stdin!.writable) return fail(new Error('the session ended'));
      this.waiting.set(++this.tag, { done, fail });
      this.p.stdin!.write(`${this.tag} ${op} ${id}${command ? ` ${limit} ${command.length}` : ''}\n`);
      if (command) this.p.stdin!.write(command);
    });
  }

  /** Runs a shell command. Commands on one machine share a shell (cd, variables); different machines run in parallel. */
  async exec(machine: number, command: string, limit = 2_000_000_000): Promise<Result> { return this.run('exec', machine, command, limit); }
  private async run(op: string, machine: number, command: string, limit: number): Promise<Result> {
    const a = await this.ask(op, machine, Buffer.from(command), limit);
    return { status: a.status as Result['status'], code: a.value, out: a.text.toString(), steps: a.steps };
  }
  /** Like exec, but in a new shell that no earlier command can have changed. For checking the work of commands that you do not trust. */
  async check(machine: number, command: string, limit = 2_000_000_000): Promise<Result> { return this.run('check', machine, command, limit); }
  /** Saves the state of a machine. The machine goes on; the snapshot stays as it is. */
  async snapshot(machine: number): Promise<number> { return (await this.ask('snapshot', machine)).value; }
  /** A new machine in exactly the state of the snapshot. */
  async fork(snapshot: number): Promise<number> { return (await this.ask('fork', snapshot)).value; }
  /** Equal states have equal hashes. */
  async hash(machine: number): Promise<number> { return (await this.ask('hash', machine)).value; }
  async close(machine: number): Promise<void> { await this.ask('close', machine); }
  async drop(snapshot: number): Promise<void> { await this.ask('drop', snapshot); }
  /** Ends the session and all its machines. */
  end(): void { this.p.kill(); }
}
