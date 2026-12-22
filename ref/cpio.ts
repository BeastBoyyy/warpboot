// Minimal cpio "newc" writer: files for the guest, passed to linuxMachine as an extra initramfs.
export interface CpioFile { path: string; data: Uint8Array | string; mode?: number }

export function buildCpio(files: CpioFile[]): Uint8Array {
  const enc = new TextEncoder(), parts: Uint8Array[] = [];
  let size = 0;
  const push = (b: Uint8Array) => { parts.push(b); size += b.length; const pad = -size & 3; if (pad) { parts.push(new Uint8Array(pad)); size += pad; } };
  const entry = (path: string, data: Uint8Array, mode: number, ino: number) => {
    const name = enc.encode(path + '\0');
    const f = [ino, mode, 0, 0, 1, 0, data.length, 0, 0, 0, 0, name.length, 0].map((v) => v.toString(16).padStart(8, '0')).join('');
    const head = new Uint8Array(110 + name.length);
    head.set(enc.encode('070701' + f)); head.set(name, 110);
    push(head); push(data);
  };
  files.forEach((f, i) => entry(f.path, typeof f.data === 'string' ? enc.encode(f.data) : f.data, f.mode ?? 0o100644, i + 1));
  entry('TRAILER!!!', new Uint8Array(0), 0, 0);
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
