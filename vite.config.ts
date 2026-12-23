import { defineConfig } from 'vite';

// The page lives in web/; guest images (Image, etc.) are served from build/guest at the site root.
export default defineConfig({
  root: 'web',
  base: './',
  publicDir: '../build/guest',
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2022', rollupOptions: { input: { main: 'web/index.html', harness: 'web/harness.html', faults: 'web/faults.html', swarm: 'web/swarm.html' } } },
  server: { fs: { allow: ['..'] } },
});
