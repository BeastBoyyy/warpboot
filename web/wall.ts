// The wall: N machines on one GPU. Each cell is one machine: hue = where its PC is (PC heat map),
// brightness = instructions retired since the last sample, grey = halted, blue = asleep in WFI, white
// edge = printed recently. Click a cell to see its console tail in the terminal and type into it.
import type { Terminal } from '@xterm/xterm';
import type { Runner } from '../gpu/runner.ts';
import { instret } from '../gpu/runner.ts';
import { S } from '../ref/layout.ts';

const TAIL = 4096;

export function startWall(runner: Runner, term: Terminal, canvas: HTMLCanvasElement, info: HTMLElement) {
  const n = runner.g.count;
  const cols = Math.ceil(Math.sqrt(n)), rows = Math.ceil(n / cols);
  const ctx = canvas.getContext('2d')!;
  const tails: string[] = Array.from({ length: n }, () => '');
  const lastOut = new Float64Array(n);
  let prev = new Float64Array(n), selected = 0, broadcast = false;
  const w = (window as any).warpboot;

  runner.onOutput = (m, bytes) => {
    const t = new TextDecoder().decode(bytes);
    tails[m] = (tails[m] + t).slice(-TAIL);
    lastOut[m] = performance.now();
    if (m === selected) term.write(bytes);
    if (w) w.outputs[m] = (w.outputs[m] ?? '') + t;
  };
  term.onData((d) => { if (broadcast) for (let m = 0; m < n; m++) runner.type(m, d); else runner.type(selected, d); });

  const select = (m: number) => {
    selected = m;
    term.reset();
    term.write(tails[m].replace(/\r?\n/g, '\r\n'));
    term.focus();
  };
  canvas.addEventListener('click', (e) => {
    const r = canvas.getBoundingClientRect();
    const cw = r.width / cols, ch = r.height / rows;
    const m = Math.floor((e.clientY - r.top) / ch) * cols + Math.floor((e.clientX - r.left) / cw);
    if (m < n) select(m);
  });
  // F2 toggles typing to every machine. Caught in the capture phase, before xterm.js (which stops keydown
  // propagation and would otherwise send F2's escape sequence to the guest).
  term.attachCustomKeyEventHandler((e) => e.key !== 'F2');
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'F2') return;
    broadcast = !broadcast;
    e.preventDefault(); e.stopPropagation();
  }, true);

  return function draw(dtMs: number) {
    const st = runner.st;
    if (!st.length) return;
    const W = canvas.width, H = canvas.height, cw = W / cols, ch = H / rows, now = performance.now();
    let running = 0, asleep = 0, halted = 0, maxD = 1;
    const d = new Float64Array(n);
    for (let m = 0; m < n; m++) { const ir = instret(st, m); d[m] = ir - prev[m]; prev[m] = ir; if (d[m] > maxD) maxD = d[m]; }
    ctx.fillStyle = '#05070a';
    ctx.fillRect(0, 0, W, H);
    for (let m = 0; m < n; m++) {
      const b = m * S.WORDS, x = (m % cols) * cw, y = Math.floor(m / cols) * ch;
      if (st[b + S.HALT]) { halted++; ctx.fillStyle = '#2a2d33'; }
      else if (st[b + S.WFI]) { asleep++; ctx.fillStyle = '#1d3557'; }
      else {
        running++;
        const pc = st[b + S.PC];
        const hue = ((pc >>> 12) * 2654435761 >>> 0) % 360;
        ctx.fillStyle = `hsl(${hue} 70% ${18 + 45 * Math.sqrt(d[m] / maxD)}%)`;
      }
      ctx.fillRect(x + 1, y + 1, cw - 2, ch - 2);
      if (now - lastOut[m] < 400) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.strokeRect(x + 1.5, y + 1.5, cw - 3, ch - 3); }
      if (m === selected) { ctx.strokeStyle = '#6fd3a5'; ctx.lineWidth = 2; ctx.strokeRect(x + 1, y + 1, cw - 2, ch - 2); }
      if (cw > 90 && ch > 30) { // big cells: last console line
        const line = tails[m].trimEnd().split('\n').pop() ?? '';
        ctx.fillStyle = '#d7dde4'; ctx.font = '10px monospace';
        ctx.fillText(line.slice(-Math.floor(cw / 6)), x + 4, y + ch - 6);
      }
    }
    let total = 0;
    for (let m = 0; m < n; m++) total += d[m];
    info.textContent = `${n} machines · ${running} running · ${asleep} asleep · ${halted} halted · ${(total / (dtMs / 1000) / 1e6).toFixed(0)} MIPS aggregate · machine ${selected} selected${broadcast ? ' · typing to ALL (F2)' : ' · F2: type to all'}`;
  };
}
