// Runs one task from the command line, with the dashboard's settings (temp/data/settings.json).
//
//   node temp/desktop/dist/run-task.mjs --task "Fill the contact form with my details" --url https://example.com
//   node temp/desktop/dist/run-task.mjs --login https://example.com   (visible window, to sign in once)
//
// --config <file> reads the settings from another file (tests use it). The API key can also come from NB_API_KEY.
import './shims';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { AgentEvent } from '@src/ui/protocol';
import { DEFAULT_SETTINGS, loadSettings } from './data';
import type { DesktopSettings } from './data';
import { openSignIn, runTask } from './runner';

/** Prints the run as it goes: each tool call and its outcome. */
function print(event: AgentEvent): void {
  if (event.type === 'tool_execution_start') {
    console.log(`  → ${event.row.tool} ${JSON.stringify(event.row.args ?? {}).slice(0, 160)}`);
  } else if (event.type === 'tool_execution_end' && event.row.status !== 'done') {
    console.log(`    ${event.row.status}: ${(event.row.text ?? '').split('\n')[0].slice(0, 200)}`);
  } else if (event.type === 'turn_start') {
    console.log(`turn ${event.turn}`);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      task: { type: 'string' },
      url: { type: 'string' },
      login: { type: 'string' },
      headed: { type: 'boolean', default: false },
      config: { type: 'string' },
    },
  });
  let settings: DesktopSettings = loadSettings();
  if (values.config) {
    const file = JSON.parse(readFileSync(resolve(values.config), 'utf8')) as Partial<DesktopSettings>;
    settings = { ...DEFAULT_SETTINGS, ...file, provider: { ...DEFAULT_SETTINGS.provider, ...file.provider } };
  }

  if (values.login) {
    const window = await openSignIn(settings, values.login);
    console.log('Sign in in the Chrome window, then close the window. The login is kept for later runs.');
    await window.closed;
    console.log('Signed in.');
    return;
  }
  if (!values.task) throw new Error('Give a task: --task "..." (and optionally --url https://...)');

  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort());
  console.log(`Task: ${values.task}`);
  const end = await runTask(
    { url: values.url, instructions: values.task },
    { settings, signal: abort.signal, onEvent: print, headless: values.headed ? false : undefined },
  );
  console.log('');
  console.log(`Result: ${end.status}${end.outcome ? ` (${end.outcome})` : ''} after ${end.turns} turns`);
  if (end.summary) console.log(end.summary);
  if (end.reason) console.log(`Reason: ${end.reason}`);
  process.exit(end.outcome === 'success' ? 0 : 1);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
