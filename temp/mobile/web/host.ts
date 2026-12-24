// The browser layer's tab host (ports.ts TabHost) backed by the TaskON app's WebView tabs, in place of chrome.tabs.
// Each tab is a WebView the app keeps behind the dashboard, laid out at full size so pages render as they would on
// screen; "Show browser" brings it to the front. Attaching to a tab (chrome.debugger in shims.ts) goes through the
// app to that WebView's own DevTools target.
import { LayerError } from '@src/browser-control/protocol/errors';
import type { EpochStore, HostTab, TabHost } from '@src/browser-control';
import { call, onEvent, readJson, writeJson } from './native';

interface NativeTab {
  tabId: number;
  url: string;
  title: string;
  loading: boolean;
  active: boolean;
  openerTabId?: number;
}

function hostTab(tab: NativeTab): HostTab {
  return {
    tabId: tab.tabId,
    windowId: 1,
    url: tab.url,
    title: tab.title,
    active: tab.active,
    ...(tab.openerTabId !== undefined ? { openerTabId: tab.openerTabId } : {}),
    status: tab.loading ? 'loading' : 'complete',
  };
}

export const mobileTabs: TabHost = {
  get: async tabId => {
    const tab = await call<NativeTab | null>('tab.get', { tab: tabId });
    return tab ? hostTab(tab) : null;
  },
  list: async () => (await call<NativeTab[]>('tab.list')).map(hostTab),
  open: async (url, options = {}) => {
    const tab = await call<NativeTab>('tab.open', {
      url: url || 'about:blank',
      active: options.active ?? true,
      ...(options.openerTabId !== undefined ? { opener: options.openerTabId } : {}),
    });
    return hostTab(tab);
  },
  load: async (tabId, url, timeoutMs) => {
    try {
      await call('tab.load', { tab: tabId, url, timeoutMs });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/no such tab/i.test(message)) throw new LayerError('TAB_NOT_IN_SESSION', `Tab ${tabId} does not exist`);
      throw new LayerError('TIMEOUT', `Tab ${tabId} did not finish loading ${url}: ${message}`, { delivered: 'unknown' });
    }
  },
  activate: async tabId => {
    await call('tab.activate', { tab: tabId });
  },
  close: async tabId => {
    await call('tab.close', { tab: tabId });
  },
  onRemoved: handler => onEvent('tab.removed', event => handler(Number(event.tabId))),
  onCreated: handler => onEvent('tab.created', event => handler(hostTab(event.tab as NativeTab))),
  onNavigationTarget: handler =>
    onEvent('nav.target', event =>
      handler({ sourceTabId: Number(event.sourceTabId), tabId: Number(event.tabId), url: String(event.url ?? '') }),
    ),
};

/** The ref epoch counter in a small file. */
export const fileEpochStore: EpochStore = {
  async read() {
    const value = readJson<{ epoch?: unknown }>('epoch.json', {});
    return typeof value.epoch === 'number' ? value.epoch : null;
  },
  async write(epoch) {
    writeJson('epoch.json', { epoch });
  },
};

/** The browser screen: shown over the dashboard, or hidden behind it. */
export const browserScreen = {
  show: (note?: string, tabId?: number) =>
    call('browser.show', { ...(note ? { note } : {}), ...(tabId !== undefined ? { tab: tabId } : {}) }).catch(
      () => undefined,
    ),
  hide: () => call('browser.hide').catch(() => undefined),
  /** Keeps the screen on while a task runs: Android slows a WebView down when the app is not on screen. */
  keepAwake: (on: boolean) => call('awake', { on }).catch(() => undefined),
};
