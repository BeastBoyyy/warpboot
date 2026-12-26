// Does translating hot guest code to WGSL pay? The latent faults of one workload (machines on the golden control flow, the
// best case) on the GPU alone, as a wave, without and with translated code (gpu/translate.ts), and on the CPU alone.
//   node bench/translate.ts [name=sha256] [samples=16384] [instructions=0,1500,4000]  -> bench/results/translate.tsv
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { openPage } from '../tests/browser.ts';
import { goldenHead, registerFaults, prune, scout, nativeCampaign } from './faultlib.ts';
const [name = 'sha256', samples = '16384', budgets = '0,1500,4000', cap = '14000'] = process.argv.slice(2);
const h = goldenHead(name), limit = Math.ceil(h.total * 2 / h.c) * h.c, p = prune(name, registerFaults(+samples, h.total, 1)), lat = [...await scout(name, p.run, limit)];
const faults = lat.map((i) => p.run[i]).sort((a, b) => a[0] - b[0]);
const cpu = nativeCampaign(name, faults, limit, 16);
console.log(name, 'simulated', p.run.length, 'latent', faults.length, 'cpu alone', cpu.seconds, 's', (cpu.steps / 1e9).toFixed(2), 'G steps');
const file = 'bench/results/translate.tsv', row = (...a: (string | number)[]) => appendFileSync(file, a.join('\t') + '\n'), date = new Date().toISOString();
if (!existsSync(file)) writeFileSync(file, 'date\tworkload\tsamples\tlatent\tengine\ttranslated_instructions\tcoverage\tcompile_s\trun_s\tsteps\tdecided\twrong\n');
row(date, name, samples, faults.length, 'cpu', '', '', '', cpu.seconds, cpu.steps, faults.length, 0);
for (const b of budgets.split(',')) { const { browser, page } = await openPage({ quiet: true }); page.on('console', (m) => { if (!m.text().includes('powerPref')) console.log(m.text().slice(0, 400)); });
  const r = await page.evaluate(async ([name, faults, budget, capacity, limit]) => {
    const { getDevice } = await import('/gpu/device.ts' as string), { parseGolden, runCampaign } = await import('/gpu/campaign.ts' as string), { translate } = await import('/gpu/translate.ts' as string);
    const device = await getDevice(); const parts: ArrayBuffer[] = []; for (let f = 0, last = 1; last; f += last) last = parts[parts.push(await (await fetch(`/build/native/${name}.gold?from=${f}`)).arrayBuffer()) - 1].byteLength;
    const g = parseGolden(new Uint32Array(await new Blob(parts).arrayBuffer()));
    let t = performance.now(); const hot = budget ? translate(g, budget) : undefined; if (hot) console.log(`traces ${hot.traces} instructions ${hot.instructions} coverage ${hot.coverage.toFixed(3)} translate ${(performance.now() - t).toFixed(0)} ms`);
    t = performance.now(); let compile = 0, head = 0, wave = 0, live = 0, back = 0; let later: number[] = [], list = faults.map((_: any, i: number) => i);
    const poolPages = Math.floor((Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize) - g.base.byteLength) / 4096);
    const r = await runCampaign(device, g, faults, { capacity, poolPages, limit, evict: true, hot, ready: async () => { compile = performance.now() - t; }, source: async (free: number, dec: number[], bk: number[]) => {
      live -= dec.length + bk.length; back += bk.length; if (head >= list.length && !live && later.length) { list = later; later = []; head = wave = 0; }
      const next: any[] = []; if (!live) { while (head < list.length && faults[list[head]][0] >= wave + g.c) wave += g.c; }
      for (wave += g.c; head < list.length && faults[list[head]][0] < wave; head++) { if (next.length < free) next.push({ id: list[head], fault: faults[list[head]] }); else later.push(list[head]); }
      live += next.length; return { next, drop: [], end: !live && head >= list.length && !later.length }; } });
    device.destroy();
    return { compile, coverage: hot?.coverage ?? 0, instructions: hot?.instructions ?? 0, seconds: r.seconds, steps: r.steps, back, slices: r.slices.map((s: any) => [s.active, +s.ms.toFixed(1), s.steps]), out: r.outcomes.map((o: any, i: number) => o && [i, o.cls, o.step, o.hash]).filter(Boolean) };
  }, [name, faults, +b, +cap, limit] as const);
  let bad = 0; for (const [i, cls, step, hash] of r.out) { const c = cpu.outcomes[i]; if (c.cls !== cls || c.step !== step || (cls !== 0 && c.hash !== hash)) bad++; }
  console.log(`budget ${b}: compile ${(r.compile / 1000).toFixed(1)} s, run ${r.seconds.toFixed(2)} s, ${(r.steps / 1e9).toFixed(2)} G steps, ${(r.steps / r.seconds / 1e6).toFixed(0)} M/s, handed back ${r.back}, decided ${r.out.length}, wrong ${bad}`);
  row(date, name, samples, faults.length, 'gpu', r.instructions, r.coverage.toFixed(3), (r.compile / 1000).toFixed(1), r.seconds.toFixed(2), r.steps, r.out.length, bad);
  console.log('  slices (machines, ms):', r.slices.filter((_: any, i: number) => i % 12 === 0).map((x: any) => x[0] + ':' + x[1]).join(' '));
  await browser.close(); }
