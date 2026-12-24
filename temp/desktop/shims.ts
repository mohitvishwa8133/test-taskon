// What the extension's own code expects from the browser, provided in Node so it runs unchanged on the desktop:
// - IndexedDB (conversations, entries, runs), in memory for now, from fake-indexeddb.
// - chrome.storage.local, kept in a JSON file in the data folder; chrome.storage.session, in memory.
// This module must be imported before any module of src/, since src/store reads storage when it is loaded.
import 'fake-indexeddb/auto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type Listener = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void;

/**
 * The data folder: settings, tasks, run logs, the ref epoch and Chrome's profile live here. By default temp/data, found
 * from the built file's place (temp/desktop/dist), so it is the same wherever the app is started from.
 */
export const DATA_DIR = resolve(
  process.env.NB_DATA_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data'),
);

function storageArea(file: string | null) {
  let data: Record<string, unknown> = {};
  if (file) {
    try {
      data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      data = {};
    }
  }
  const listeners = new Set<Listener>();
  const save = () => {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data, null, 2));
  };
  const keysOf = (keys: unknown): string[] | null => {
    if (keys === null || keys === undefined) return null;
    if (typeof keys === 'string') return [keys];
    if (Array.isArray(keys)) return keys as string[];
    return Object.keys(keys as object);
  };
  const clone = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));
  return {
    async get(keys?: unknown) {
      const wanted = keysOf(keys);
      const out: Record<string, unknown> = {};
      if (keys && typeof keys === 'object' && !Array.isArray(keys)) Object.assign(out, keys);
      for (const key of wanted ?? Object.keys(data)) if (key in data) out[key] = clone(data[key]);
      return out;
    },
    async set(items: Record<string, unknown>) {
      const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
      for (const [key, value] of Object.entries(items)) {
        changes[key] = { oldValue: data[key], newValue: clone(value) };
        data[key] = clone(value);
      }
      save();
      listeners.forEach(l => l(changes, file ? 'local' : 'session'));
    },
    async remove(keys: string | string[]) {
      const changes: Record<string, { oldValue?: unknown }> = {};
      for (const key of keysOf(keys) ?? []) {
        changes[key] = { oldValue: data[key] };
        delete data[key];
      }
      save();
      listeners.forEach(l => l(changes, file ? 'local' : 'session'));
    },
    async clear() {
      data = {};
      save();
    },
    onChanged: {
      addListener: (l: Listener) => listeners.add(l),
      removeListener: (l: Listener) => listeners.delete(l),
    },
  };
}

(globalThis as unknown as { chrome: unknown }).chrome = {
  storage: {
    local: storageArea(resolve(DATA_DIR, 'storage.json')),
    session: storageArea(null),
  },
  runtime: {
    id: 'nanobrowser-desktop',
    getManifest: () => ({ version: '0.3.0' }),
  },
};
