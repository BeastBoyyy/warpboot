// Source rewrites for performance experiments (EXPERIMENT=<name> node bench/mips.ts; bench/exp.ts; bench/linux-boot-ab.ts).
// Experiments on the previous core (regs-private, iline-wg, no-tlb, no-fetch-cache) are in tag v1.0.0, which is also
// the code their rows in bench/results/optimizations.md were measured with.
function swap(w: string, from: string, to: string): string {
  if (!w.includes(from)) throw new Error(`experiment does not apply, not in core.wgsl: ${from}`);
  return w.replace(from, to);
}
export const EXPERIMENTS: Record<string, (w: string) => string> = {
  // Upper bound only (incorrect): skip the per-step timer compare and interrupt check.
  'bound-no-irq-check': (w) => swap(swap(w, 'let tip = chi > khi || (chi == khi && s_CYCLE_LO >= s_MTIMECMP_LO);', 'let tip = false;'),
    'if (pend != 0u && interrupt(pend)) { tick(); n++; continue; }', ''),
};
