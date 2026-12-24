// The bridge to the TaskON Android app (MainActivity.java).
//
// - TaskOnNative: an asynchronous message channel (androidx.webkit addWebMessageListener). The page sends
//     {"id", "op", ...args}            a request; the app answers  r{"id", "ok", "value" | "error"}
//     c<tabId>:<raw CDP JSON>          a DevTools command for a tab; the app sends back answers and events the same way
//   and the app sends  e{"type", ...}  for events (a tab opened or closed, the sign-in finished, a tab's DevTools
//   connection closed).
// - TaskOnFiles: synchronous file access in the app's private storage, for settings, tasks and run logs.
//
// Opened in an ordinary browser (no app around it), the files fall back to localStorage and the browser parts fail
// with a clear message, so the page can still be looked at.

interface NativePort {
  postMessage(message: string): void;
  onmessage: ((event: { data: string }) => void) | null;
}

interface NativeFiles {
  read(name: string): string | null;
  write(name: string, text: string): boolean;
  remove(name: string): boolean;
  list(dir: string): string;
}

declare global {
  interface Window {
    TaskOnNative?: NativePort;
    TaskOnFiles?: NativeFiles;
    TASKON_MOBILE?: boolean;
  }
}

const port = window.TaskOnNative;

/** True inside the TaskON app. */
export const inApp = !!port;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
const pending = new Map<number, Pending>();
let nextId = 1;
const eventHandlers = new Map<string, Set<(event: Record<string, unknown>) => void>>();
let cdpHandler: (tabId: number, raw: string) => void = () => undefined;

if (port) {
  port.onmessage = event => {
    const data = String(event.data);
    const kind = data[0];
    if (kind === 'c') {
      const colon = data.indexOf(':');
      cdpHandler(Number(data.slice(1, colon)), data.slice(colon + 1));
      return;
    }
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(data.slice(1)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (kind === 'r') {
      const entry = pending.get(message.id as number);
      if (!entry) return;
      pending.delete(message.id as number);
      if (message.ok) entry.resolve(message.value);
      else entry.reject(new Error(String(message.error ?? 'The app refused the request.')));
    } else if (kind === 'e') {
      for (const handler of [...(eventHandlers.get(String(message.type)) ?? [])]) {
        try {
          handler(message);
        } catch (error) {
          console.error('[taskon] event handler failed', message.type, error);
        }
      }
    }
  };
  // The app can answer only once the page has spoken first.
  port.postMessage(JSON.stringify({ id: 0, op: 'hello' }));
}

/** One request to the app. */
export function call<T = unknown>(op: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!port) return Promise.reject(new Error('The browser works only inside the TaskON app.'));
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: value => resolve(value as T), reject });
    port.postMessage(JSON.stringify({ id, op, ...args }));
  });
}

/** Listens to one kind of event from the app; returns the way to stop. */
export function onEvent(type: string, handler: (event: Record<string, unknown>) => void): () => void {
  let set = eventHandlers.get(type);
  if (!set) eventHandlers.set(type, (set = new Set()));
  set.add(handler);
  return () => set!.delete(handler);
}

/** Sends one DevTools message to a tab's connection. */
export function sendCdp(tabId: number, raw: string): void {
  if (!port) throw new Error('The browser works only inside the TaskON app.');
  port.postMessage(`c${tabId}:${raw}`);
}

/** Where DevTools answers and events go. */
export function onCdp(handler: (tabId: number, raw: string) => void): void {
  cdpHandler = handler;
}

// --- Files ---------------------------------------------------------------------------------------------------------

const PREFIX = 'taskon-file:';

export const files: NativeFiles = window.TaskOnFiles ?? {
  read: name => localStorage.getItem(PREFIX + name),
  write: (name, text) => {
    localStorage.setItem(PREFIX + name, text);
    return true;
  },
  remove: name => {
    localStorage.removeItem(PREFIX + name);
    return true;
  },
  list: dir => {
    const start = `${PREFIX}${dir}/`;
    const names: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i) ?? '';
      if (key.startsWith(start) && !key.slice(start.length).includes('/')) names.push(key.slice(start.length));
    }
    return JSON.stringify(names);
  },
};

export function readJson<T>(name: string, fallback: T): T {
  try {
    const text = files.read(name);
    return text === null || text === undefined ? fallback : (JSON.parse(text) as T);
  } catch {
    return fallback;
  }
}

export function writeJson(name: string, value: unknown): void {
  if (!files.write(name, JSON.stringify(value))) throw new Error(`Could not save ${name}.`);
}

export function listDir(dir: string): string[] {
  try {
    return JSON.parse(files.list(dir)) as string[];
  } catch {
    return [];
  }
}
