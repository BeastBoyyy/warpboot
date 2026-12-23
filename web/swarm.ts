// The agent swarm: simulated agents repair one script, and every script runs on many test cases, each in its own Linux
// computer on the GPU. ?n=1024 computers, ?seed=1. Clicking a square connects the terminal to that computer.
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { getDevice, adapterInfo } from '../gpu/device.ts';
import { GpuMachines } from '../gpu/machines.ts';
import { Runner, instret } from '../gpu/runner.ts';
import { linuxMachine } from '../ref/boot.ts';
import { drainTx, pushRx } from '../ref/io.ts';
import { S } from '../ref/layout.ts';
import type { Machine } from '../ref/machine.ts';
import { loadSnapshot } from '../ref/snapshot.ts';
import { nav } from './nav.ts';
import { AGENTS, FIXES, ROUNDS, cases, type Case } from './swarm-cases.ts';

nav('./swarm.html');
const q = new URLSearchParams(location.search), $ = (id: string) => document.getElementById(id)!;
const status = $('status'), say = (s: string) => { if (!failed) status.textContent = s; }, go = $('go') as HTMLButtonElement;
const PROMPT = 'root@warpboot:~# ', PAGES = 256;  // PAGES: 4 KiB pages of its own that a computer may need
type Look = '' | 'run' | 'pass' | 'fail' | 'stuck';
interface Agent { name: string; fixes: string[]; cells: HTMLElement[]; card: HTMLElement; steps: number[] }
interface Computer { agent: Agent; round: number; test: Case; look: Look; out: string; said: string; start: number; steps: number }

let device: GPUDevice, base: Machine, tests: Case[], runner: Runner | null = null, computers: Computer[] = [], chosen = -1, round = 0, looping = false, failed = false;
const agents: Agent[] = [], term = new Terminal({ fontSize: 13, cols: 100, rows: 12, theme: { background: '#0b0d10' } });
const results: Record<string, Record<Look, number>>[] = [];
(window as any).swarm = { results, computers: () => computers, busy: true };

/** What a console shows, without the colours and cursor moves. */
const plain = (s: string) => s.replace(/\x1b\[[\d;?]*[A-Za-z]|\r/g, '');
/** The answer that the script printed, once the shell has its prompt back. */
function answer(out: string): string | undefined {
  const t = plain(out), nl = t.indexOf('\n');
  return nl >= 0 && t.endsWith(PROMPT) ? t.slice(nl + 1, -PROMPT.length).trim() : undefined;
}
function show(c: Computer, i: number, look: Look) {
  c.look = look;
  c.agent.cells[i % tests.length].className = look + (i === chosen ? ' chosen' : '');
}

/** One computer, on the CPU: resumes the booted Linux and puts all the scripts into its home directory. */
async function prepare(image: Uint8Array, snap: Uint8Array): Promise<Machine> {
  const m = linuxMachine(image), s = await loadSnapshot(snap, m.ram);
  s.s[S.PMAP_BASE] = 0xffffffff;
  m.s.set(s.s); m.io.set(s.io); m.ram.set(s.ram);
  let files = 'mkdir -p f\n' + Object.entries(FIXES).map(([n, f]) => `cat > f/${n} <<'EOF'\n${f.script}EOF\n`).join('');
  for (const [name, fixes] of AGENTS) files += fixes.map((f, r) => `cp f/${f} ${name.toLowerCase()}-${r + 1}.sh\n`).join('');
  files += 'rm -r f\n';
  // `head` and `read` take their input from the console as it is, which is much faster than the line editor of the prompt.
  // The computer stops at the `read`: a copy runs the first line that it gets, and then has its prompt.
  const bytes = new TextEncoder().encode(files), input = new TextEncoder().encode(`stty -echo; head -c ${bytes.length} > /tmp/s; stty echo; sh /tmp/s; rm /tmp/s; echo READY; read -r c; eval "$c"\n`);
  const feed = async (b: Uint8Array, until: string) => {
    let out = '';
    for (let sent = 0, n = 0; !(sent === b.length && plain(out).endsWith(until)); n++) {
      if (m.s[S.HALT] || n > 2000) throw new Error('the computer did not get ready:\n' + out.slice(-300));
      sent += pushRx(m.io, b.subarray(sent));
      m.run(100_000);
      out += new TextDecoder().decode(drainTx(m.io));
      if (n % 5 === 0) await new Promise((f) => setTimeout(f));
    }
  };
  await feed(input, '\n');
  await feed(bytes, 'READY\n');
  m.run(2_000_000);  // until it sleeps
  return m;
}

function build() {
  const per = tests.length;
  $('agents').replaceChildren(...AGENTS.map(([name, fixes], a) => {
    const card = document.createElement('section');
    card.innerHTML = `<h2>${name} <b></b></h2><p class="idea"></p><div class="cells" aria-label="the computers of ${name}"></div><p class="seen dim"></p>`;
    const cells = Array.from({ length: per }, (_, i) => { const e = document.createElement('i'); e.dataset.i = String(a * per + i); return e; });
    card.querySelector('.cells')!.append(...cells);
    agents.push({ name, fixes, cells, card, steps: [] });
    return card;
  }));
}

/** Runs the script in the shell itself: a new process costs over a million instructions. */
const command = (c: Computer) => `set -- ${c.test.a} ${c.test.b}; . ./${c.agent.name.toLowerCase()}-${c.round + 1}.sh`;

function score(a: Agent, done = false) {
  const own = computers.filter((c) => c.agent === a), n = own.filter((c) => c.look === 'pass').length;
  a.card.querySelector('b')!.textContent = `${n}/${own.length}`;
  a.card.classList.toggle('all', done && n === own.length);
  if (!done) return;
  const bad = own.find((c) => c.look === 'fail') ?? own.find((c) => c.look === 'stuck');
  a.card.querySelector('.seen')!.textContent = !bad ? 'Every answer is right.'
    : bad.look === 'stuck' ? `${bad.test.a} or ${bad.test.b}: never ends`
    : `${bad.test.a} or ${bad.test.b}: said ${(bad.said || 'nothing').split('\n')[0].slice(0, 40)}`;
}

async function startRound() {
  go.disabled = true; (window as any).swarm.busy = true; chosen = -1;
  say(`round ${round + 1}: copying one Linux computer ${(AGENTS.length * tests.length).toLocaleString('en')} times…`);
  while (looping) await new Promise((f) => setTimeout(f, 20));
  if (runner) { await runner.hold(async () => {}); const g = runner.g; for (const b of [g.state, g.ram, g.io, g.pmap, g.alloc, g.order]) b.destroy(); }
  const n = AGENTS.length * tests.length;
  runner = await Runner.create(await GpuMachines.cloneShared(device, base, n, n * PAGES, undefined, 'campaign'));
  runner.pipeline = true;
  const t0 = instret(base.s);
  computers = agents.flatMap((agent) => tests.map((test): Computer => ({ agent, round, test, look: 'run', out: '', said: '', start: t0, steps: 0 })));
  chosen = -1; term.reset(); $('inside').textContent = 'Click a square.';  // also what was clicked during the copying
  runner.onOutput = (i, b) => {
    const c = computers[i];
    c.out = (c.out + new TextDecoder().decode(b)).slice(-20_000);
    if (i === chosen) term.write(b);
  };
  for (const a of agents) {
    a.steps = []; a.card.classList.remove('all', 'winner'); a.card.querySelector('.seen')!.textContent = '';
    a.card.querySelector('.idea')!.textContent = FIXES[a.fixes[round]].idea;
  }
  computers.forEach((c, i) => { show(c, i, 'run'); runner!.type(i, `${command(c)}\n`); });
  agents.forEach((a) => score(a));
  loop().catch(fail);
}

/** Runs the computers while a round is on, or while the terminal is connected to one of them. */
async function loop() {
  looping = true;
  const t0 = performance.now();
  let last = t0, before = computers.reduce((s, c) => s + c.steps, 0), on = computers.some((c) => c.look === 'run');
  try {
    while (!failed && (on || chosen >= 0 && !go.disabled)) {
      await runner!.frame();
      await new Promise((f) => setTimeout(f));
      const now = performance.now();
      if (now - last < 150) continue;
      const st = runner!.st;
      let total = 0;
      computers.forEach((c, i) => {
        c.steps = instret(st, i) - c.start; total += c.steps;
        if (c.look !== 'run') return;
        const got = answer(c.out);
        if (got !== undefined) { c.said = got; show(c, i, got === c.test.want ? 'pass' : 'fail'); c.agent.steps.push(c.steps); }
        // Far more steps than any other run of the same script: this one is in a loop.
        else if (st[i * S.WORDS + S.HALT] || c.agent.steps.length && c.steps > Math.max(3e6, 3 * Math.max(...c.agent.steps)) || c.steps > 40e6) {
          show(c, i, 'stuck');
          device.queue.writeBuffer(runner!.g.state, (i * S.WORDS + S.HALT) * 4, new Uint32Array([1]));  // switched off, or it would slow the others down
        }
      });
      $('stats').textContent = `${(total / 1e9).toFixed(2)} G instructions · ${((total - before) / (now - last) / 1e3).toFixed(0)} M/s`;
      last = now; before = total;
      if (!on) continue;
      agents.forEach((a) => score(a));
      const left = computers.filter((c) => c.look === 'run').length;
      say(`round ${round + 1}: ${left.toLocaleString('en')} of ${computers.length.toLocaleString('en')} Linux computers running`);
      if (!left) { on = false; finish((now - t0) / 1000); }
    }
  } finally { looping = false; }
}

function finish(seconds: number) {
  agents.forEach((a) => score(a, true));
  results.push(Object.fromEntries(agents.map((a) => {
    const n = { '': 0, run: 0, pass: 0, fail: 0, stuck: 0 };
    for (const c of computers) if (c.agent === a) n[c.look]++;
    return [a.name, n];
  })));
  round++;
  const right = agents.filter((a) => a.card.classList.contains('all')), cost = (a: Agent) => a.steps.reduce((x, y) => x + y, 0);
  let text = `round ${round}: ${computers.length.toLocaleString('en')} tests in ${seconds.toFixed(0)} s`;
  if (right.length) {
    const best = right.reduce((x, y) => (cost(y) < cost(x) ? y : x));
    best.card.classList.add('winner');
    text += ` · ${best.name} wins${right.length > 1 ? `: ${right.length} scripts are right, this one needs the fewest instructions` : ''}`;
  }
  say(text);
  if (round === ROUNDS) round = 0;
  go.textContent = round ? `Round ${round + 1}: the agents try again` : 'Start again';
  go.disabled = false; (window as any).swarm.busy = false;
}

function enter(i: number) {
  const c = computers[i], old = chosen;
  if (!c) return;
  chosen = i;
  if (old >= 0) show(computers[old], old, computers[old].look);
  show(c, i, c.look);
  $('inside').textContent = `Computer ${i}, script of ${c.agent.name}. Right answer: ${c.test.want}. ${c.look === 'stuck' ? 'The script did not end, so this computer was switched off.' : c.look === 'run' ? 'It is still running; you can type when it has finished.' : `This is a real shell. Look at the script: cat ${c.agent.name.toLowerCase()}-${c.round + 1}.sh`}`;
  term.reset(); term.write(c.out); term.focus();
  if (!looping) loop().catch(fail);
}

async function main() {
  device = await getDevice();
  // Without this, a GPU that has too little free memory would look like computers that never finish.
  device.onuncapturederror = (e) => fail(`${e.error.message} (too little GPU memory? try swarm.html?n=256)`);
  device.lost.then((l) => fail(`the GPU stopped: ${l.message}`));
  const info = await adapterInfo();
  document.title = `WarpBoot · agent swarm · ${info.vendor}`;
  // As many computers as fit: every one may need PAGES pages of its own, next to the RAM that they share.
  const room = Math.floor((Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize) - (64 << 20)) / 4096 / PAGES);
  let n = Number(q.get('n') ?? 1024);
  while (n > room) n /= 2;
  tests = cases(Math.max(1, Math.floor(n / AGENTS.length)), Number(q.get('seed') ?? 1));
  build();
  term.open($('term'));
  term.onData((d) => { if (chosen >= 0 && computers[chosen].look !== 'run') runner!.type(chosen, d); });
  $('agents').onclick = (e) => { const i = (e.target as HTMLElement).dataset.i; if (i !== undefined) enter(Number(i)); };
  go.onclick = () => { startRound().catch(fail); };
  say('starting one Linux computer and giving it the scripts…');
  const files = await Promise.all(['./Image', './booted.snap'].map(async (f) => {
    const r = await fetch(f);
    if (!r.ok || r.headers.get('content-type')?.startsWith('text/html')) throw new Error('no Linux image: npm run fetch-guest');
    return new Uint8Array(await r.arrayBuffer());
  }));
  base = await prepare(files[0], files[1]);
  say(`ready: ${(AGENTS.length * tests.length).toLocaleString('en')} computers, ${tests.length} for each agent`);
  go.disabled = false; (window as any).swarm.busy = false;
}
const fail = (e: unknown) => { if (failed) return; failed = true; status.textContent = `${e} · reload the page to start again`; status.classList.add('bad'); };
main().catch(fail);
