// An Alpine Linux userland with Python for a machine with the C extension: node scripts/fetch-alpine.mjs [package ...]
// The packages come from https://github.com/naelolaiz/alpine-riscv32, an unofficial port of Alpine to rv32imac by one person.
// It is not part of WarpBoot. Nothing is unpacked here: the files go into build/guest/alpine.cpio, below /alpine, for the guest.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { buildCpio } from '../ref/cpio.ts';
import { ALPINE_INITTAB } from '../ref/boot.ts';

const BASE = 'https://naelolaiz.github.io/alpine-riscv32', DIR = 'build/alpine';
const want = process.argv.length > 2 ? process.argv.slice(2) : ['alpine-baselayout', 'alpine-release', 'busybox', 'apk-tools', 'python3', 'python3-pycache-pyc0', 'git'];
mkdirSync(DIR, { recursive: true });
const get = async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
const text = (b) => b.toString('latin1').replace(/\0.*$/s, '');

/** The entries of a tar archive (ustar, with pax and GNU long names). */
function* tar(b) {
  let pax = {}, long;
  for (let o = 0; o + 512 <= b.length;) {
    if (b[o] === 0) { o += 512; continue; }
    const size = parseInt(text(b.subarray(o + 124, o + 136)), 8) || 0, type = String.fromCharCode(b[o + 156] || 48), data = b.subarray(o + 512, o + 512 + size);
    const prefix = text(b.subarray(o + 345, o + 500));
    if (type === 'x') { for (let p = 0; p < data.length;) { const n = parseInt(data.subarray(p).toString('latin1')); const [, k, v] = /^\d+ ([^=]+)=(.*)\n$/s.exec(data.subarray(p, p + n).toString('utf8')); pax[k] = v; p += n; } }
    else if (type === 'L') long = text(data);
    else {
      yield { type, mode: parseInt(text(b.subarray(o + 100, o + 108)), 8), data, link: pax.linkpath ?? text(b.subarray(o + 157, o + 257)),
        path: (pax.path ?? long ?? (prefix ? prefix + '/' : '') + text(b.subarray(o, o + 100))).replace(/^\.\//, '').replace(/\/$/, '') };
      pax = {}; long = undefined;
    }
    o += 512 + (size + 511 & ~511);
  }
}
/** The gzip members of a file: an .apk is signature, control and data, one after the other. */
function* members(b) {
  for (let o = 0; o < b.length;) {
    let p = o + 10;
    if (b[o] !== 0x1f || b[o + 1] !== 0x8b) throw new Error('not gzip');
    if (b[o + 3] & 4) p += 2 + b.readUInt16LE(p);
    for (const f of [8, 16]) if (b[o + 3] & f) p = b.indexOf(0, p) + 1;
    const { buffer, engine } = inflateRawSync(b.subarray(p), { info: true });
    const end = p + engine.bytesWritten + 8;
    yield { raw: b.subarray(o, end), data: buffer };
    o = end;
  }
}

const index = [];
for (const repo of ['main', 'community']) {
  for (const e of tar(gunzipSync(await get(`${BASE}/${repo}/riscv32/APKINDEX.tar.gz`)))) if (e.path === 'APKINDEX')
    for (const block of e.data.toString('utf8').trim().split('\n\n')) index.push({ repo, ...Object.fromEntries(block.split('\n').map((l) => [l[0], l.slice(2)])) });
}
const name = (d) => d.replace(/[<>=~].*$/, '');
const provider = (d) => index.find((p) => p.P === d) ?? index.filter((p) => (p.p ?? '').split(' ').some((x) => name(x) === d)).sort((a, b) => (+b.k || 0) - (+a.k || 0))[0]
  ?? (d === '/bin/sh' ? index.find((p) => p.P === 'busybox') : undefined);
const chosen = new Map();
for (const todo = [...want]; todo.length;) {
  const d = todo.shift();
  if (d.startsWith('!')) continue;
  const p = provider(name(d));
  if (!p) throw new Error(`no package for ${d}`);
  if (chosen.has(p.P)) continue;
  chosen.set(p.P, p);
  todo.push(...(p.D ?? '').split(' ').filter(Boolean));
}

const files = new Map(), dir = (path) => { if (!files.has(path)) files.set(path, { path, data: '', mode: 0o40755 }); };
dir('alpine');
for (const p of chosen.values()) {
  const f = `${DIR}/${p.P}-${p.V}.apk`;
  if (!existsSync(f)) writeFileSync(f, await get(`${BASE}/${p.repo}/riscv32/${p.P}-${p.V}.apk`));
  const parts = [...members(readFileSync(f))], control = parts.length - 2;
  // The index says what the control part must be, and that says what the data must be.
  const sum = 'Q1' + createHash('sha1').update(parts[control].raw).digest('base64');
  const info = [...tar(parts[control].data)].find((e) => e.path === '.PKGINFO').data.toString('utf8');
  if (sum !== p.C || /^datahash = (\w+)$/m.exec(info)?.[1] !== createHash('sha256').update(parts[control + 1].raw).digest('hex')) throw new Error(`${f}: wrong checksum`);
  for (const e of tar(parts[control + 1].data)) {
    if (!e.path || e.path.split('/').includes('..')) continue;
    const path = `alpine/${e.path}`;
    path.split('/').slice(0, -1).forEach((_, i, a) => dir(a.slice(0, i + 1).join('/')));
    if (e.type === '5') files.set(path, { path, data: '', mode: 0o40000 | e.mode });
    else if (e.type === '2') files.set(path, { path, data: e.link, mode: 0o120777 });
    else if (e.type === '1') files.set(path, { ...files.get(`alpine/${e.link.replace(/^\.\//, '')}`), path });
    else if (e.type === '0') files.set(path, { path, data: e.data, mode: 0o100000 | e.mode });
  }
}
// The kernel's own BusyBox system starts, then hands the console to Alpine.
files.set('etc/inittab', { path: 'etc/inittab', data: ALPINE_INITTAB('/bin/sh -l') });
const list = [...files.values()].sort((a, b) => a.path < b.path ? -1 : 1), cpio = buildCpio(list);
mkdirSync('build/guest', { recursive: true });
writeFileSync('build/guest/alpine.cpio', cpio);
writeFileSync('build/guest/alpine-packages.txt', [...chosen.values()].map((p) => `${p.P} ${p.V} ${p.L}`).sort().join('\n') + '\n');
console.log(`${chosen.size} packages, ${list.length} files, ${(cpio.length / 2 ** 20).toFixed(1)} MiB: build/guest/alpine.cpio`);
