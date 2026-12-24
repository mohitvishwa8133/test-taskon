// What the extension's own code expects from Chrome, provided inside the TaskON Android app so it runs unchanged:
// - chrome.storage.local, kept in a file in the app's storage; chrome.storage.session, in memory.
// - chrome.debugger, backed by the app's WebView tabs: each tab's DevTools connection goes through the app (native.ts),
//   so Puppeteer's ExtensionTransport and the layer's ChromeTabConnection work as they do in the extension.
// - chrome.tabs.get, the one tab call ChromeTabConnection makes itself.
// IndexedDB is the WebView's own. This module must be imported before any module of src/, since src/store reads
// storage when it is loaded.
import { call, files, onCdp, onEvent, sendCdp } from './native';

type Listener = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void;

function storageArea(file: string | null) {
  let data: Record<string, unknown> = {};
  if (file) {
    try {
      data = JSON.parse(files.read(file) ?? '{}') as Record<string, unknown>;
    } catch {
      data = {};
    }
  }
  const area = file ? 'local' : 'session';
  const listeners = new Set<Listener>();
  const save = () => {
    if (file) files.write(file, JSON.stringify(data));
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
      listeners.forEach(l => l(changes, area));
    },
    async remove(keys: string | string[]) {
      const changes: Record<string, { oldValue?: unknown }> = {};
      for (const key of keysOf(keys) ?? []) {
        changes[key] = { oldValue: data[key] };
        delete data[key];
      }
      save();
      listeners.forEach(l => l(changes, area));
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

// --- chrome.debugger -----------------------------------------------------------------------------------------------

type Source = { tabId?: number; sessionId?: string };
type EventListener = (source: Source, method: string, params: unknown) => void;
type DetachListener = (source: Source, reason: string) => void;

const attached = new Set<number>();
const waiting = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; tabId: number }>();
const eventListeners = new Set<EventListener>();
const detachListeners = new Set<DetachListener>();
let nextCommandId = 1;

onCdp((tabId, raw) => {
  let message: {
    id?: number;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: { message?: string; code?: number };
    sessionId?: string;
  };
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (message.id !== undefined) {
    const key = `${tabId}:${message.id}`;
    const entry = waiting.get(key);
    if (!entry) return;
    waiting.delete(key);
    if (message.error) {
      const error = new Error(message.error.message ?? 'CDP error had no message') as Error & { code?: number };
      error.code = message.error.code;
      entry.reject(error);
    } else entry.resolve(message.result ?? {});
    return;
  }
  if (!message.method) return;
  const source: Source = { tabId, ...(message.sessionId ? { sessionId: message.sessionId } : {}) };
  for (const listener of [...eventListeners]) {
    try {
      listener(source, message.method, message.params ?? {});
    } catch (error) {
      console.error('[taskon] debugger listener failed', error);
    }
  }
});

/** The tab's DevTools connection ended without the page asking: the tab closed or its page crashed. */
onEvent('cdp.closed', event => {
  const tabId = Number(event.tab);
  if (!attached.delete(tabId)) return;
  for (const [key, entry] of [...waiting]) {
    if (entry.tabId !== tabId) continue;
    waiting.delete(key);
    entry.reject(new Error('Detached while handling command.'));
  }
  for (const listener of [...detachListeners]) listener({ tabId }, 'target_closed');
});

const debuggerApi = {
  async attach(target: Source, _version?: string) {
    const tabId = target.tabId!;
    if (attached.has(tabId)) throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
    await call('cdp.attach', { tab: tabId });
    attached.add(tabId);
  },
  async detach(target: Source) {
    const tabId = target.tabId!;
    if (!attached.delete(tabId)) return;
    for (const [key, entry] of [...waiting]) {
      if (entry.tabId !== tabId) continue;
      waiting.delete(key);
      entry.reject(new Error('Detached while handling command.'));
    }
    await call('cdp.detach', { tab: tabId }).catch(() => undefined);
  },
  sendCommand(target: Source, method: string, params?: Record<string, unknown>): Promise<unknown> {
    const tabId = target.tabId!;
    if (!attached.has(tabId)) {
      return Promise.reject(new Error(`Debugger is not attached to the tab with id: ${tabId}.`));
    }
    const id = nextCommandId++;
    return new Promise((resolve, reject) => {
      waiting.set(`${tabId}:${id}`, { resolve, reject, tabId });
      sendCdp(
        tabId,
        JSON.stringify({ id, method, params: params ?? {}, ...(target.sessionId ? { sessionId: target.sessionId } : {}) }),
      );
    });
  },
  onEvent: {
    addListener: (l: EventListener) => eventListeners.add(l),
    removeListener: (l: EventListener) => eventListeners.delete(l),
  },
  onDetach: {
    addListener: (l: DetachListener) => detachListeners.add(l),
    removeListener: (l: DetachListener) => detachListeners.delete(l),
  },
};

// --- chrome.tabs (only what the layer's own connection code calls) ------------------------------------------------

interface NativeTab {
  tabId: number;
  url: string;
  title: string;
  loading: boolean;
}

const tabsApi = {
  async get(tabId: number) {
    const tab = await call<NativeTab | null>('tab.get', { tab: tabId });
    if (!tab) throw new Error(`No tab with id: ${tabId}.`);
    return { id: tab.tabId, url: tab.url, title: tab.title, status: tab.loading ? 'loading' : 'complete' };
  },
};

(globalThis as unknown as { chrome: unknown }).chrome = {
  storage: {
    local: storageArea('storage.json'),
    session: storageArea(null),
  },
  runtime: {
    id: 'taskon-mobile',
    getManifest: () => ({ version: '0.3.0' }),
  },
  debugger: debuggerApi,
  tabs: tabsApi,
};
