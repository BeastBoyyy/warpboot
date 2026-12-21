// Snapshots: state words, IO rings and the RAM pages that differ from the machine's base image (the RAM as
// it was at boot), deflated with the platform's CompressionStream. Restoring rebuilds the base image the same
// deterministic way (linuxMachine / testMachine) and applies the pages.
import { S, IO_WORDS } from './layout.ts';
import { fnvWords } from './hash.ts';

const MAGIC = 0x50414e53; // "SNAP"
const VERSION = 1;
const PAGE_WORDS = 1024;

export interface Snapshot { s: Uint32Array; io: Uint32Array; ram: Uint32Array }

async function pipe(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Blob([data as BlobPart]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

/** Serialize `snap` relative to `base` (the boot-time RAM image). */
export async function saveSnapshot(snap: Snapshot, base: Uint32Array): Promise<Uint8Array> {
  const pages: number[] = [];
  for (let p = 0; p * PAGE_WORDS < snap.ram.length; p++) {
    const o = p * PAGE_WORDS;
    for (let k = o; k < o + PAGE_WORDS; k++) if (snap.ram[k] !== base[k]) { pages.push(p); break; }
  }
  const words = new Uint32Array(6 + S.WORDS + IO_WORDS + pages.length * (1 + PAGE_WORDS));
  words.set([MAGIC, VERSION, snap.ram.length * 4, fnvWords(base), pages.length, 0]);
  let o = 6;
  words.set(snap.s, o); o += S.WORDS;
  words.set(snap.io, o); o += IO_WORDS;
  for (const p of pages) { words[o++] = p; words.set(snap.ram.subarray(p * PAGE_WORDS, (p + 1) * PAGE_WORDS), o); o += PAGE_WORDS; }
  return pipe(new Uint8Array(words.buffer), new CompressionStream('deflate'));
}

/** Rebuild a snapshot on top of `base` (must be the same boot image the snapshot was taken from). */
export async function loadSnapshot(file: Uint8Array, base: Uint32Array): Promise<Snapshot> {
  const raw = await pipe(file, new DecompressionStream('deflate'));
  const w = new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength >>> 2);
  if (w[0] !== MAGIC || w[1] !== VERSION) throw new Error('not a WarpBoot snapshot');
  if (w[2] !== base.length * 4) throw new Error(`snapshot RAM size ${w[2]} != ${base.length * 4}`);
  if (w[3] !== fnvWords(base)) throw new Error('snapshot was taken from a different boot image');
  let o = 6;
  const s = w.slice(o, o + S.WORDS); o += S.WORDS;
  const io = w.slice(o, o + IO_WORDS); o += IO_WORDS;
  const ram = base.slice();
  for (let i = 0; i < w[4]; i++) { const p = w[o++]; ram.set(w.subarray(o, o + PAGE_WORDS), p * PAGE_WORDS); o += PAGE_WORDS; }
  return { s, io, ram };
}
