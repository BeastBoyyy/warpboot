// Records the README media from the real page with Playwright's video capture, then converts to GIF with
// ffmpeg (two-pass palette). Usage: node bench/record.ts harness|hero|wall
import { chromium, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { GPU_ARGS } from '../tests/browser.ts';

const what = process.argv[2] ?? 'harness';
const { createServer } = await import('vite');
const server = await createServer({ configFile: 'vite.config.ts', server: { port: 0, host: '127.0.0.1' }, logLevel: 'error' });
await server.listen();
const base = server.resolvedUrls!.local[0];
const size = what === 'harness' ? { width: 1100, height: 760 } : { width: 1280, height: 720 };
const browser = await chromium.launch({ headless: true, args: GPU_ARGS });
rmSync('build/video', { recursive: true, force: true });
const ctx = await browser.newContext({ viewport: size, recordVideo: { dir: 'build/video', size } });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('[page error]', e.message));
const out = (s: string) => page.waitForFunction((s) => (window as any).warpboot?.output?.includes(s), s, { timeout: 1_800_000, polling: 200 });

async function harness(p: Page) {
  await p.goto(base + 'harness.html?plant=mulhu&clean=12&machines=1024&chunk=2000&chunks=20');
  await p.waitForFunction(() => (window as any).harnessDone, null, { timeout: 120_000 });
  await p.waitForTimeout(4000);
}
async function hero(p: Page) {
  // Real time, not sped up: one machine boots Linux to a shell, then 1,024 machines cloned from a booted
  // snapshot all get `hello` typed to them through the wall's broadcast mode (F2).
  await p.goto(base + '?boot');
  await out('root@warpboot');
  await p.locator('.xterm').click();
  for (const cmd of ['uname -a', 'hello']) {
    await p.keyboard.type(cmd + '\n', { delay: 50 });
    await p.waitForTimeout(cmd === 'hello' ? 4000 : 2000);
  }
  await p.goto(base + '?wall=1024&snapshot=./booted.snap');
  await p.waitForFunction(() => (window as any).warpboot?.runner, null, { timeout: 120_000 });
  await p.waitForTimeout(1500);
  await p.locator('.xterm').click();
  await p.keyboard.press('F2');
  await p.keyboard.type('hello\n', { delay: 80 });
  await p.waitForTimeout(4000);
  const box = (await p.locator('canvas').first().boundingBox())!;
  for (const [fx, fy] of [[0.62, 0.37], [0.9, 0.85]]) { await p.mouse.click(box.x + box.width * fx, box.y + box.height * fy); await p.waitForTimeout(2000); }
}
async function wall(p: Page) {
  await p.goto(base + '?wall=1024&elf=./warpmark-loop.elf&ram=1&poolPages=32768');
  await p.waitForTimeout(12_000);
}
await ({ harness, hero, wall } as Record<string, (p: Page) => Promise<void>>)[what](page);
await ctx.close(); await browser.close(); await server.close();

const webm = readdirSync('build/video').map((f) => 'build/video/' + f)[0];
mkdirSync('docs/media', { recursive: true });
const gif = `docs/media/${what}.gif`;
const fps = what === 'hero' ? 8 : 10, width = what === 'harness' ? 880 : what === 'hero' ? 880 : 960;
const colors = what === 'hero' ? ':max_colors=64' : '';  // keeps the hero GIF under the 8 MB README budget
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', webm, '-vf', `fps=${fps},scale=${width}:-1:flags=lanczos,palettegen=stats_mode=diff${colors}`, 'build/video/palette.png']);
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', webm, '-i', 'build/video/palette.png', '-lavfi', `fps=${fps},scale=${width}:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=${what === 'hero' ? 5 : 4}:diff_mode=rectangle`, gif]);
console.log(`${gif}: ${(statSync(gif).size / 1e6).toFixed(2)} MB (from ${webm})`);
if (what === 'hero') {
  // Full-quality MP4 for the release (not in git).
  mkdirSync('build/media', { recursive: true });
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', webm, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-movflags', '+faststart', 'build/media/warpboot-hero.mp4']);
  console.log(`build/media/warpboot-hero.mp4: ${(statSync('build/media/warpboot-hero.mp4').size / 1e6).toFixed(2)} MB`);
}
