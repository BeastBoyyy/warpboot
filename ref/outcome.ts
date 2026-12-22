// How a faulty run ended, and what that means seen from outside the machine.
/** cls: 0 vanished, 1 same output, 2 different output, 3 step limit, 4 stuck, 5 asleep, 6 endless trap loop (gpu/campaign.ts) */
export interface Outcome { cls: number; step: number; hash: number; out: string }

/**
 * What the fault did, seen from outside the machine:
 *   vanished  the machine became identical to the golden run
 *   masked    output identical, internal state differed to the end
 *   sdc       ran to the end, no error reported, wrong output (silent data corruption)
 *   crash     the program was killed or reported an error
 *   kernel    the kernel reported a bug (oops, BUG, panic)
 *   hang      no end within twice the golden run, a proven endless trap loop, or asleep for good
 */
export type Category = 'vanished' | 'masked' | 'sdc' | 'crash' | 'kernel' | 'hang';
export function category(o: Outcome): Category {
  if (o.cls === 0) return 'vanished';
  if (o.cls === 1) return 'masked';
  if (/Oops|BUG|Kernel panic|Unable to handle|Internal error|end trace|WARNING:|INFO: |Bad page/.test(o.out)) return 'kernel';
  const failed = /Segmentation fault|Illegal instruction|Bus error|Aborted|Trace\/breakpoint|Killed|not found|error|can't|exit [1-9]|result WRONG|Terminated/i.test(o.out);
  if (failed) return 'crash';
  if (o.cls === 2) return 'sdc';
  return 'hang';
}
