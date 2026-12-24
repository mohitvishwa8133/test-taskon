// Builds the TaskON app's engine (web/main.ts and the extension's agent, browser layer and model code it uses) into one
// script for the Android app's WebView: android/app/src/main/assets/www/engine.js. build-web.mjs runs this and copies
// the shared dashboard page (temp/desktop/ui) next to it.
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

const here = import.meta.dirname;
const repo = resolve(here, '..', '..');

export default defineConfig({
  root: here,
  resolve: {
    alias: {
      '@src': resolve(repo, 'src'),
      // As in the extension's build (wxt.config.ts): puppeteer-core imports @puppeteer/browsers for the `channel`
      // option, which is never used here.
      '@puppeteer/browsers': resolve(repo, 'src/browser-control/host/puppeteer-browsers-stub.ts'),
    },
    conditions: ['browser', 'module', 'import', 'default'],
    mainFields: ['browser', 'module', 'main'],
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    outDir: resolve(here, 'android', 'app', 'src', 'main', 'assets', 'www'),
    emptyOutDir: false,
    target: 'chrome110',
    minify: true,
    sourcemap: false,
    lib: {
      entry: resolve(here, 'web', 'main.ts'),
      formats: ['iife'],
      name: 'TaskOnEngine',
      fileName: () => 'engine.js',
    },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
