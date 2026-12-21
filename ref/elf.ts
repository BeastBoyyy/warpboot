// Minimal ELF32 little-endian loader: PT_LOAD segments by physical address, plus symbol lookup.
export interface Elf { entry: number; segments: { paddr: number; data: Uint8Array; memsz: number }[]; symbols: Map<string, number> }

export function parseElf(buf: Uint8Array): Elf {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(0) !== 0x7f454c46 || buf[4] !== 1 || buf[5] !== 1) throw new Error('not an ELF32 LE file');
  const entry = dv.getUint32(24, true), phoff = dv.getUint32(28, true), shoff = dv.getUint32(32, true);
  const phentsize = dv.getUint16(42, true), phnum = dv.getUint16(44, true), shentsize = dv.getUint16(46, true), shnum = dv.getUint16(48, true);
  const segments: Elf['segments'] = [];
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phentsize;
    if (dv.getUint32(o, true) !== 1) continue; // PT_LOAD
    const off = dv.getUint32(o + 4, true), paddr = dv.getUint32(o + 12, true), filesz = dv.getUint32(o + 16, true), memsz = dv.getUint32(o + 20, true);
    segments.push({ paddr, data: buf.subarray(off, off + filesz), memsz });
  }
  const symbols = new Map<string, number>();
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize;
    if (dv.getUint32(o + 4, true) !== 2) continue; // SHT_SYMTAB
    const symoff = dv.getUint32(o + 16, true), size = dv.getUint32(o + 20, true), link = dv.getUint32(o + 24, true);
    const stroff = dv.getUint32(shoff + link * shentsize + 16, true);
    for (let p = symoff; p < symoff + size; p += 16) {
      let n = stroff + dv.getUint32(p, true), name = '';
      while (buf[n]) name += String.fromCharCode(buf[n++]);
      if (name) symbols.set(name, dv.getUint32(p + 4, true));
    }
  }
  return { entry, segments, symbols };
}

/** Copy segments into a RAM image (Uint32Array of words) that starts at physical `base`. */
export function loadInto(elf: Elf, ram: Uint32Array, base: number) {
  const bytes = new Uint8Array(ram.buffer, ram.byteOffset, ram.byteLength);
  for (const seg of elf.segments) {
    const off = (seg.paddr - base) >>> 0;
    if (off + seg.memsz > bytes.length) throw new Error(`segment at 0x${seg.paddr.toString(16)} does not fit in RAM`);
    bytes.fill(0, off, off + seg.memsz);
    bytes.set(seg.data, off);
  }
}
