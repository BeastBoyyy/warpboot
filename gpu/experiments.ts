// Source rewrites for performance experiments (bench/mips.ts EXPERIMENT=<name>); kept so results can be rerun.
export const EXPERIMENTS: Record<string, (w: string) => string> = {
  // (kept experiments are folded into the sources; see bench/results/optimizations.md)
  // Reverse of a kept change: registers back in a private array (local memory).
  'regs-private': (w) => w
    .replace('var<workgroup> XW: array<u32, 2048>;', 'var<private> XP: array<u32, 32>;')
    .replace(/XW\[\(?([A-Za-z0-9_]+)\)? \* 64u \+ LID\]/g, 'XP[$1]'),
  // 16-word instruction line per lane in workgroup memory, refilled from the fetch-cache page; dropped when
  // the fetch cache refills or a store hits the code page's RAM page.
  'iline-wg': (w) => w
    .replace('var<private> FC_BASE: u32;', 'var<private> FC_BASE: u32;\nvar<private> FC_PPG: u32;\nvar<private> ICL_TAG: u32;\nvar<workgroup> ICL: array<u32, 1024>;')
    .replace('  if ((pc >> 12u) == FC_PAGE) {\n    inst = ram[FC_BASE + ((pc & 0xfffu) >> 2u)];',
      '  if ((pc >> 12u) == FC_PAGE) {\n    let tag = pc >> 6u;\n    if (tag != ICL_TAG) { let b = FC_BASE + ((pc & 0xfc0u) >> 2u); for (var k = 0u; k < 16u; k++) { ICL[k * 64u + LID] = ram[b + k]; } ICL_TAG = tag; }\n    inst = ICL[((pc >> 2u) & 15u) * 64u + LID];')
    .replace('        FC_PAGE = pc >> 12u;', '        FC_PAGE = pc >> 12u;\n        FC_PPG = off >> 12u; ICL_TAG = NONE;')
    .replace('  let pg = off >> 12u;', '  let pg = off >> 12u;\n  if (pg == FC_PPG) { ICL_TAG = NONE; }')
    .replace('  TLB[0].lvl = 2u; TLB[1].lvl = 2u; FC_PAGE = NONE;\n', '  TLB[0].lvl = 2u; TLB[1].lvl = 2u; FC_PAGE = NONE; FC_PPG = NONE; ICL_TAG = NONE;\n'),
  // Reverse of kept changes, for measuring them under Linux: TLB lookups never hit (every translation walks
  // the page tables); the fetch cache never hits (every fetch translates and looks up its RAM page).
  'no-tlb': (w) => w.replace('if ((e.lvl == 0u && (va >> 12u) == (e.va >> 12u)) || (e.lvl == 1u && (va >> 22u) == (e.va >> 22u))) {', 'if (false) {'),
  'no-fetch-cache': (w) => w.replace('  if ((pc >> 12u) == FC_PAGE) {\n    inst = ram[FC_BASE', '  if (false) {\n    inst = ram[FC_BASE'),
  'no-tlb-no-fetch-cache': (w) => EXPERIMENTS['no-fetch-cache'](EXPERIMENTS['no-tlb'](w)),
  // Upper bound only (incorrect): skip the per-step timer compare and interrupt check.
  'bound-no-irq-check': (w) => w
    .replace('let tip = chi > khi || (chi == khi && s_CYCLE_LO >= s_MTIMECMP_LO);', 'let tip = false;')
    .replace('if (pend != 0u && interrupt(pend)) { tick(); n++; continue; }', ''),
};
