// Builds the dashboard's server and the command-line runner into temp/desktop/dist/. Packages stay in node_modules;
// the page itself (temp/desktop/ui/) is served as it is.
//   node_modules/.bin/vite build --config temp/desktop/vite.config.ts
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

const here = import.meta.dirname;
const repo = resolve(here, '..', '..');

export default defineConfig({
  root: here,
  resolve: {
    alias: { '@src': resolve(repo, 'src') },
  },
  build: {
    ssr: true,
    outDir: resolve(here, 'dist'),
    emptyOutDir: true,
    target: 'node24',
    minify: false,
    sourcemap: true,
    rollupOptions: {
      input: { server: resolve(here, 'server.ts'), 'run-task': resolve(here, 'run-task.ts') },
      // Every file directly in dist/: shims.ts finds the data folder from its own place (dist/../../data).
      output: { format: 'es', entryFileNames: '[name].mjs', chunkFileNames: '[name]-[hash].mjs' },
    },
  },
});
