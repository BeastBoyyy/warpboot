// Per-chunk FNV-1a of each machine's RAM (see ref/hash.ts). x = chunk, y = machine.
struct HP { chunks: u32, chunk_words: u32, pad0: u32, pad1: u32 }
@group(0) @binding(0) var<storage, read> st: array<u32>;
@group(0) @binding(1) var<storage, read> ram: array<u32>;
@group(0) @binding(2) var<storage, read_write> out: array<u32>;
@group(0) @binding(3) var<uniform> H: HP;

@compute @workgroup_size(64)
fn hash(@builtin(global_invocation_id) gid: vec3u) {
  let c = gid.x;
  let m = gid.y;
  let words = st[m * S_WORDS + S_RAM_SIZE] / 4u;
  let start = c * H.chunk_words;
  if (c >= H.chunks || start >= words) { return; }
  let base = st[m * S_WORDS + S_RAM_BASE] + start;
  let n = min(H.chunk_words, words - start);
  var h = 0x811c9dc5u;
  for (var i = 0u; i < n; i++) { h = (h ^ ram[base + i]) * 0x01000193u; }
  out[m * H.chunks + c] = h;
}
