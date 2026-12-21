// Source rewrites for performance experiments (bench/mips.ts EXPERIMENT=<name>); kept so results can be rerun.
export const EXPERIMENTS: Record<string, (w: string) => string> = {
  // (kept experiments are folded into the sources; see bench/results/optimizations.md)
  // Reverse of a kept change: registers back in a private array (local memory).
  'regs-private': (w) => w
    .replace('var<workgroup> XW: array<u32, 2048>;', 'var<private> XP: array<u32, 32>;')
    .replace(/XW\[\(?([A-Za-z0-9_]+)\)? \* 64u \+ LID\]/g, 'XP[$1]'),
};
