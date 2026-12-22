// Live view of the differential harness. ?plant=mulhu (or mulhu-rare) plants a bug in the GPU core (MULHU off by one when
// rs1 = 0xffffffff), ?plant=tlb removes the TLB's store snoop; the harness has to find it.
import { getDevice, adapterInfo } from '../gpu/device.ts';
import { diffRun } from '../gpu/diff.ts';
import { randomProgram } from '../ref/randprog.ts';

const q = new URLSearchParams(location.search);
const status = document.getElementById('status')!, stats = document.getElementById('stats')!;
const grid = document.getElementById('grid')!, report = document.getElementById('report')!;
const PLANTS: Record<string, [string, string, string]> = {
  mulhu: ['MULHU is off by one when rs1 = 0xffffffff', 'v = mulhu(a, b) - ', 'v = mulhu(a, b) + select(0u, 1u, f3 == 3u && a == 0xffffffffu) - '],
  'mulhu-rare': ['MULHU is off by one when the low 20 bits of rs1 ^ rs2 are 0x12345', 'v = mulhu(a, b) - ', 'v = mulhu(a, b) + select(0u, 1u, f3 == 3u && ((a ^ b) & 0xfffffu) == 0x12345u) - '],
  tlb: ['stores to page-table pages no longer drop cached translations', 'if ((PTF[(pg >> 5u) & 15u] & (1u << (pg & 31u))) != 0u) { tlb_flush(); }', ''],
};

async function main() {
  const device = await getDevice();
  const info = await adapterInfo();
  const plant = PLANTS[q.get('plant') ?? ''];
  const machines = Number(q.get('machines') ?? 256), chunk = Number(q.get('chunk') ?? 2000), chunks = Number(q.get('chunks') ?? 50);
  const paging = q.get('plant') === 'tlb' || q.has('paging');
  document.getElementById('planted')!.textContent = plant ? `Planted bug in the GPU core${q.get('clean') ? ' (run 2)' : ''}: ${plant[0]}.` : 'No planted bug.';
  status.textContent = `WebGPU: ${info.vendor} ${info.architecture} · ${machines} machines`;
  const cells = Array.from({ length: machines }, () => grid.appendChild(document.createElement('i')));
  const refs = () => Array.from({ length: machines }, (_, i) => randomProgram(1 + i, 3000, { paging }));
  const go = (label: string, n: number, patch?: (w: string) => string) => {
    cells.forEach((e) => { e.className = ''; });
    return diffRun(device, refs(), {
      chunk, chunks: n, rxEvery: 7, patch,
      onChunk: (c, steps) => {
        stats.textContent = `${label} · chunk ${c}/${n} · ${(steps / 1e6).toFixed(1)} M steps compared · 0 mismatches`;
        cells.forEach((e) => { e.className = 'ok'; });
      },
    });
  };
  // ?clean=N: first N chunks with the correct core, so the page shows both outcomes.
  const clean = Number(q.get('clean') ?? 0);
  if (plant && clean) {
    const c = await go('run 1: correct core', clean);
    stats.textContent = `run 1: correct core · ${(c.steps / 1e6).toFixed(1)} M steps · ${c.mismatch ? 'MISMATCH' : '0 mismatches'}`;
    await new Promise((res) => setTimeout(res, 1500));
  }
  const label = plant ? (clean ? 'run 2: planted bug' : 'planted bug') : 'correct core';
  const r = await go(label, chunks, plant ? (w: string) => { if (!w.includes(plant[1])) throw new Error('the planted bug no longer fits core.wgsl'); return w.replace(plant[1], plant[2]); } : undefined);
  if (r.mismatch) {
    const m = Number(/machine (\d+)/.exec(r.mismatch)![1]);
    cells[m].className = 'bad';
    stats.textContent = `${label} · MISMATCH on machine ${m} after ${(r.steps / 1e6).toFixed(1)} M steps`;
    report.textContent = r.mismatch;
    report.classList.add('bad');
  } else stats.textContent = `${label} · ${(r.steps / 1e6).toFixed(1)} M steps compared · 0 mismatches · ${(r.ms / 1000).toFixed(1)} s`;
  (window as any).harnessDone = r;
}
main().catch((e) => { status.textContent = String(e); status.classList.add('bad'); });
