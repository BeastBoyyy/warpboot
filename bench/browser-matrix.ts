// Browser matrix: open the real page in each installed Chromium-family browser, with and without the GPU
// flags, and record the WebGPU adapter it got, whether the bare-metal hello runs, and (if the kernel image
// exists) whether Linux reaches the shell prompt and how long it took. Writes bench/results/browser-matrix.md.
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { openApp, GPU_ARGS } from '../tests/browser.ts';

const linux = existsSync('build/guest/Image') && process.env.MATRIX_LINUX !== '0';
const rows: string[] = [];
for (const [name, channel] of [['Chromium (Playwright bundled, headless)', undefined], ['Microsoft Edge (installed, headless)', 'msedge']] as const) {
  for (const [flags, args] of [['default', []], ['GPU flags', GPU_ARGS]] as const) {
    let adapter = '-', hello = 'no', boot = 'not run', version = '';
    try {
      const { page, close, browser } = await openApp('?elf=./hello.elf&ram=1', { channel, args: [...args] });
      version = browser.version();
      try {
        await page.waitForFunction(() => /WebGPU|not|fail/i.test(document.getElementById('status')!.textContent!) && !/checking/.test(document.getElementById('status')!.textContent!), null, { timeout: 30_000 });
        adapter = (await page.locator('#status').innerText()).split('·')[0].replace('WebGPU:', '').trim();
        await page.waitForFunction(() => (window as any).warpboot?.output?.includes('Hello from RISC-V'), null, { timeout: 30_000 });
        hello = 'yes';
        if (linux) {
          await page.goto(page.url().split('?')[0] + '?boot');
          const t0 = Date.now();
          await page.waitForFunction(() => (window as any).warpboot?.output?.includes('root@warpboot'), null, { timeout: 1_800_000, polling: 1000 });
          boot = `shell prompt in ${((Date.now() - t0) / 1000).toFixed(0)} s`;
        }
      } catch (e) { if (hello === 'no') hello = `no (${(e as Error).message.split('\n')[0].slice(0, 60)})`; else boot = 'no prompt'; }
      await close();
    } catch (e) { adapter = `launch failed: ${(e as Error).message.split('\n')[0].slice(0, 80)}`; }
    const row = `| ${name} ${version} | ${flags} | ${adapter} | ${hello} | ${boot} |`;
    console.log(row); rows.push(row);
  }
}
mkdirSync('bench/results', { recursive: true });
writeFileSync('bench/results/browser-matrix.md', `# Browser matrix\n\nRun ${new Date().toISOString()} on Windows 11, RTX 4050 Laptop (driver 621.14). Firefox and Chrome are not installed on this PC.\n"GPU flags" = \`${GPU_ARGS.join(' ')}\`.\n\n| Browser | Flags | WebGPU adapter | Bare-metal hello | Linux |\n|---|---|---|---|---|\n${rows.join('\n')}\n`);
