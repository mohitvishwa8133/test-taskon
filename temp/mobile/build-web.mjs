// Builds the web part of the TaskON Android app into android/app/src/main/assets/www/:
//   engine.js     the agent, the browser layer and the in-app back end (vite.config.ts)
//   index.html, app.js, app.css   the shared dashboard page from temp/desktop/ui, with engine.js loaded first
//   node temp/mobile/build-web.mjs
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';

const here = import.meta.dirname;
const ui = resolve(here, '..', 'desktop', 'ui');
const out = resolve(here, 'android', 'app', 'src', 'main', 'assets', 'www');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({ configFile: resolve(here, 'vite.config.ts') });

copyFileSync(resolve(ui, 'app.js'), resolve(out, 'app.js'));
copyFileSync(resolve(ui, 'app.css'), resolve(out, 'app.css'));
let html = readFileSync(resolve(ui, 'index.html'), 'utf8');
const appScript = '<script src="/app.js"></script>';
if (!html.includes(appScript)) throw new Error('index.html no longer loads /app.js as expected');
html = html
  .replace('<script src="/app.js"></script>', '<script src="/engine.js"></script>\n    <script src="/app.js"></script>')
  .replace('<meta name="viewport" content="width=device-width, initial-scale=1" />', '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />')
  // The desktop logo is not packaged; the page shows the TaskON wordmark.
  .replace(/\s*<link rel="icon"[^>]*>/, '');
writeFileSync(resolve(out, 'index.html'), html);
console.log(`Built the app's web part in ${out}`);
