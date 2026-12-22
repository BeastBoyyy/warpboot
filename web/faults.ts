// Fault lab: boots Linux on the CPU reference, records one fault-free ("golden") run of a command, then runs thousands of
// copies of it on the GPU, each with one flipped bit. ?n=1024 computers, ?seed=1, ?cmd=<shell command>.
import { getDevice, adapterInfo } from '../gpu/device.ts';
import { runCampaign, type Fault, type Outcome } from '../gpu/campaign.ts';
import { linuxMachine } from '../ref/boot.ts';
import { recordGolden, runTo, typeCommand, type Golden } from '../ref/golden.ts';
import { category, type Category } from '../ref/outcome.ts';
import { S } from '../ref/layout.ts';
import { nav } from './nav.ts';

nav('./faults.html');
const q = new URLSearchParams(location.search), $ = (id: string) => document.getElementById(id)!;
const C = 50_000, cmd = q.get('cmd') ?? 'head -c 16000 /bin/busybox | sha256sum';
type Look = 'waiting' | 'latent' | 'strayed' | Category;
const LOOKS: [Look, string][] = [['waiting', 'waiting'], ['latent', 'latent: wrong data, right path'], ['strayed', 'strayed: on another path'], ['vanished', 'vanished: no trace left'], ['masked', 'finished, right answer'],
  ['sdc', 'finished, silently wrong'], ['crash', 'program crashed'], ['kernel', 'Linux itself failed'], ['hang', 'hangs']];
const ABI = ['zero', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2', 's0', 's1', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11', 't3', 't4', 't5', 't6', 'pc'];
const MEANING: Record<Look, string> = {
  waiting: 'Not started yet.', latent: 'Still running. Its program counter is where the fault-free computer had it, but some register or memory differs.',
  strayed: 'Still running, on a different path from the fault-free computer.', vanished: 'The computer became identical to the fault-free one, down to the last bit of its registers and memory. The rest of its run is known, so it was stopped.',
  masked: 'It ran to the end and printed the right answer.', sdc: 'It ran to the end, reported no error, and printed something else. This is the dangerous kind.', crash: 'The program died or reported an error.', kernel: 'The Linux kernel hit an error.', hang: 'It never finished.',
};
const status = $('status'), say = (s: string) => { status.textContent = s; };
/** Kernel lines carry time stamps, which any change in timing alters. */
const plain = (s: string) => s.replace(/\[ *\d+\.\d+\]/g, '[time]');
let golden: Golden, goldenOut = '', device: GPUDevice, faults: Fault[] = [], look: Look[] = [], outcomes: Outcome[] = [], cells: HTMLElement[] = [], chosen = -1;

function show(i: number, l: Look) { if (look[i] !== l) { look[i] = l; cells[i].className = l + (i === chosen ? ' chosen' : ''); if (i === chosen) detail(); } }
function legend() {
  const n = new Map<Look, number>();
  for (const l of look) n.set(l, (n.get(l) ?? 0) + 1);
  for (const [l] of LOOKS) $(`n-${l}`).textContent = String(n.get(l) ?? 0);
}
function detail() {
  const [step, target, mask] = faults[chosen], l = look[chosen], k = Math.floor(step / C), o = outcomes[chosen];
  const user = golden.states[k * S.WORDS + S.PRIV] === 0;
  const text = l === 'vanished' || l === 'masked' ? goldenOut : o?.out;
  $('detail').textContent = `Computer ${chosen}\nFlip: bit ${31 - Math.clz32(mask)} of ${ABI[target]}, after ${step.toLocaleString('en')} of ${golden.total.toLocaleString('en')} steps\n(around then ${user ? 'the program was' : 'the kernel was'} running)\n\n${MEANING[l]}\n${text === undefined ? '' : `\nIts console${l === 'vanished' ? ' (as the fault-free one)' : ''}:\n${text.replace(/\r/g, '')}`}${l === 'sdc' ? `\nA fault-free computer prints:\n${goldenOut.replace(/\r/g, '')}` : ''}`;
}
/** One of the final looks, from the campaign's outcome. */
function final(o: Outcome): Look {
  if (o.cls === 2 && plain(o.out) === plain(goldenOut)) return 'masked';
  return category(o);
}

async function campaign(seed: number) {
  const n = Number(($('count') as HTMLSelectElement).value);
  let a = seed;
  const r = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
  faults = Array.from({ length: n }, (): Fault => [Math.floor(r() * golden.total), 1 + Math.floor(r() * 32), (1 << Math.floor(r() * 32)) >>> 0]);
  look = faults.map(() => 'waiting'); outcomes = []; chosen = -1;
  $('detail').textContent = 'Click a square.';
  $('cells').replaceChildren(...(cells = faults.map((_, i) => { const e = document.createElement('i'); e.className = 'waiting'; e.dataset.i = String(i); return e; })));
  legend();
  const np = golden.pool.length / 1024, room = Math.floor((Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize) - golden.base.byteLength) / 4096);
  say('starting the GPU…');
  const t0 = performance.now();
  let steps = 0;
  const res = await runCampaign(device, golden, faults, {
    capacity: n, poolPages: Math.min(room, np + n * 64), limit: Math.ceil(golden.total * 2 / C) * C,
    onSlice: (running, done, slice) => {
      steps += slice.steps;
      for (const x of running) show(x.id, x.stray ? 'strayed' : 'latent');
      done.forEach((o, i) => { outcomes[i] = o; if (look[i] === 'waiting' || look[i] === 'latent' || look[i] === 'strayed') show(i, final(o)); });
      legend();
      say(`${running.length.toLocaleString('en')} computers running`);
      $('stats').textContent = `${(steps / 1e9).toFixed(2)} G instructions · ${(steps / (performance.now() - t0) / 1e3).toFixed(0)} M/s`;
    },
  });
  say(`done: ${n.toLocaleString('en')} computers in ${res.seconds.toFixed(1)} s`);
  (window as any).faultLab = { done: true, seconds: res.seconds, counts: Object.fromEntries(LOOKS.map(([l]) => [l, look.filter((x) => x === l).length])) };
}

async function main() {
  $('command').textContent = cmd;
  $('legend').replaceChildren(...LOOKS.map(([l, name]) => {
    const e = document.createElement('span'); e.setAttribute('role', 'listitem');
    e.innerHTML = `<i class="${l}"></i><b id="n-${l}">0</b> ${name}`;
    e.onmouseenter = () => { $('cells').dataset.only = l; }; e.onmouseleave = () => { delete $('cells').dataset.only; };
    return e;
  }));
  $('cells').onclick = (e) => { const i = (e.target as HTMLElement).dataset.i; if (i === undefined) return; cells[chosen]?.classList.remove('chosen'); chosen = Number(i); cells[chosen].classList.add('chosen'); detail(); };
  if (q.has('n')) { const s = $('count') as HTMLSelectElement; if (![...s.options].some((o) => o.value === q.get('n'))) s.add(new Option(q.get('n')!)); s.value = q.get('n')!; }
  const button = $('again') as HTMLButtonElement;
  button.disabled = true;
  device = await getDevice();
  const info = await adapterInfo();
  say('loading Linux…');
  const image = await fetch('./Image');
  if (!image.ok) throw new Error('no Linux image: npm run fetch-guest');
  const m = linuxMachine(new Uint8Array(await image.arrayBuffer()), 32 << 20, 'console=ttyS0 quiet panic=-1');
  say('booting one Linux on the CPU…');
  await runTo(m, '# ', () => {});
  typeCommand(m, `${cmd}; poweroff -f`);
  golden = await recordGolden(m, C, (s) => say(`recording the fault-free run: ${(s / 1e6).toFixed(1)} M instructions`));
  const bytes = new Uint8Array(golden.io.buffer, 16);
  goldenOut = String.fromCharCode(...bytes.subarray(0, golden.states[(golden.k - 1) * S.WORDS + S.TXH]));
  document.title = `WarpBoot · fault lab · ${info.vendor}`;
  let seed = Number(q.get('seed') ?? 1);
  const go = async () => { button.disabled = true; try { await campaign(seed++); } finally { button.disabled = false; } };
  button.onclick = () => { go().catch(fail); };
  await go();
}
const fail = (e: unknown) => { say(String(e)); status.classList.add('bad'); };
main().catch(fail);
