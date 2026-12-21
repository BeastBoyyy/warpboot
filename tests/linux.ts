// Shared bits for the Linux tests.
import { existsSync } from 'node:fs';
export const IMAGE = 'build/guest/Image';
export const PROMPT = 'root@warpboot';
export const haveImage = () => existsSync(IMAGE);
/** Console text up to and including the first shell prompt (deterministic for a given boot). */
export const untilPrompt = (s: string) => {
  const m = new RegExp(`${PROMPT}[^\n]*?[#$] `).exec(s);
  return m ? s.slice(0, m.index + m[0].length) : s;
};
