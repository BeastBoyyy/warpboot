// One campaign on the native interpreter and on the GPU, compared: node bench/fault-try.ts <name> <faults> <capacity> [order]
import { openPage } from '../tests/browser.ts';
import { goldenHead, registerFaults, nativeCampaign, gpuCampaign, mismatches } from './faultlib.ts';

const [name = 'sha256', n = '1024', cap = '1024', order = 'sorted'] = process.argv.slice(2);
const h = goldenHead(name), limit = Math.ceil(h.total * 2 / h.c) * h.c, faults = registerFaults(Number(n), h.total, 1);
const nat = nativeCampaign(name, faults, limit);
console.log(name, nat.line);
const { browser, page } = await openPage();
const g = await gpuCampaign(page, name, faults, { capacity: Number(cap), limit, order: order as 'sorted', log: 20 });
await browser.close();
const count = [0, 0, 0, 0, 0, 0, 0];
for (const o of g.outcomes) count[o.cls]++;
console.log(`gpu seconds=${g.seconds.toFixed(2)} sweeps=${g.sweeps} steps=${g.steps} MIPS=${(g.steps / g.seconds / 1e6).toFixed(0)} classes=${count}`);
const bad = mismatches(g.outcomes, nat.outcomes);
console.log(`mismatches: ${bad.length} of ${faults.length}`);
for (const i of bad.slice(0, 5)) console.log(faults[i], g.outcomes[i], nat.outcomes[i]);
const s = g.slices;
for (let i = 0; i < s.length; i += Math.ceil(s.length / 16)) console.log(JSON.stringify(s[i]));
