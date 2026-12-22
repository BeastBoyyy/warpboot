// Headless browser with WebGPU on the real GPU. Serves the repo at http://warpboot.localhost/ through
// request interception (no server process); .ts is type-stripped by Node, `?raw` imports become strings.
import { chromium, type Browser, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const ROOT = new URL('../', import.meta.url);
export const ORIGIN = 'http://warpboot.localhost';
// --use-angle=d3d11 is what gets the NVIDIA adapter instead of SwiftShader in headless Chromium on Windows.
// Elsewhere without a GPU (CI), WARPBOOT_SWIFTSHADER=1 selects Chromium's software Vulkan (SwiftShader).
const PLATFORM_ARGS = process.env.WARPBOOT_SWIFTSHADER === '1'
  ? ['--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader']
  : process.platform === 'win32' ? ['--use-angle=d3d11'] : [];
export const GPU_ARGS = ['--enable-unsafe-webgpu', ...PLATFORM_ARGS, '--disable-gpu-watchdog', ...(process.env.GPU_EXTRA_ARGS?.split(' ').filter(Boolean) ?? [])];

const MIME: Record<string, string> = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', wasm: 'application/wasm' };

export async function openPage(opts: { channel?: string; quiet?: boolean } = {}): Promise<{ browser: Browser; page: Page }> {
  const browser = await chromium.launch({ headless: true, channel: opts.channel, args: GPU_ARGS });
  const page = await browser.newPage();
  if (!opts.quiet) page.on('console', (m) => console.log('[page]', m.text()));
  page.on('pageerror', (e) => console.log('[page error]', e.message));
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname === '/' ? '/tests/blank.html' : url.pathname;
    try {
      let body = await readFile(new URL('.' + decodeURIComponent(path), ROOT));
      // ?from=n: at most 32 MiB from byte n (one intercepted response must stay below Playwright's message limit)
      if (url.searchParams.has('from')) { const from = Number(url.searchParams.get('from')); body = body.subarray(from, from + (32 << 20)); }
      if (url.search === '?raw') return route.fulfill({ contentType: 'text/javascript', body: `export default ${JSON.stringify(body.toString())};` });
      if (path.endsWith('.ts')) return route.fulfill({ contentType: 'text/javascript', body: stripTypeScriptTypes(body.toString(), { mode: 'strip' }) });
      return route.fulfill({ contentType: MIME[path.split('.').pop()!] ?? 'application/octet-stream', body });
    } catch {
      return route.fulfill({ status: 404, body: 'not found' });
    }
  });
  await page.goto(`${ORIGIN}/`);
  return { browser, page };
}

/** The real page (web/) served by Vite's dev server, opened in headless Chromium with WebGPU. */
export async function openApp(query = '', opts: { channel?: string; args?: string[] } = {}): Promise<{ browser: Browser; page: Page; close: () => Promise<void> }> {
  const { createServer } = await import('vite');
  const server = await createServer({ configFile: new URL('../vite.config.ts', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), server: { port: 0, host: '127.0.0.1' }, logLevel: 'error' });
  await server.listen();
  const url = server.resolvedUrls!.local[0];
  const browser = await chromium.launch({ headless: true, channel: opts.channel, args: opts.args ?? GPU_ARGS });
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('[page error]', e.message));
  await page.goto(url + query);
  return { browser, page, close: async () => { await browser.close(); await server.close(); } };
}
