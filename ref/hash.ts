// RAM hash shared with gpu/hash.wgsl: FNV-1a over 32-bit words in chunks of HASH_CHUNK words (hashed in
// parallel on the GPU), then FNV-1a over the chunk hashes.
export const HASH_CHUNK = 4096;

export function fnvWords(words: ArrayLike<number>, h = 0x811c9dc5): number {
  for (let i = 0; i < words.length; i++) h = Math.imul(h ^ words[i], 0x01000193);
  return h >>> 0;
}

export function ramHash(ram: Uint32Array): number {
  const chunks: number[] = [];
  for (let o = 0; o < ram.length; o += HASH_CHUNK) chunks.push(fnvWords(ram.subarray(o, Math.min(o + HASH_CHUNK, ram.length))));
  return fnvWords(chunks);
}
