// The desktop host: the browser layer's host interfaces (ports.ts) backed by a Chrome this process starts itself,
// headless or visible, in place of the extension's chrome.debugger and chrome.tabs.
//
// How it maps onto what the layer expects:
// - Chrome is launched once with a profile folder of its own, so logins stay between runs.
// - One CDP connection is shared by Puppeteer (frame tracking, keyboard, navigation) and the layer's raw commands.
//   The connection's transport is wrapped, so raw commands get ids of their own and every event, from every session,
//   can be routed to the tab it belongs to, as chrome.debugger.onEvent does in the extension.
// - Each page target is a "tab" with a small number id. The tab's main session is the layer's root session
//   (`undefined`), as in the extension; out-of-process iframes keep their own session ids.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import puppeteer from 'puppeteer-core';
import type { Browser, ConnectionTransport, Page, Target } from 'puppeteer-core';
import { NodeWebSocketTransport } from 'puppeteer-core/internal/node/NodeWebSocketTransport.js';
import { LayerError } from '@src/browser-control/protocol/errors';
import { CdpCommandError, CdpTimeoutError, DEFAULT_COMMAND_TIMEOUT_MS } from '@src/browser-control/host/cdp-session';
import { PuppeteerFrameTopology } from '@src/browser-control/host/frame-topology';
import { PuppeteerPagePort } from '@src/browser-control/host/page-port';
import type { Page as LayerPage } from '@src/browser-control/host/puppeteer';
import type {
  Attacher,
  CdpPort,
  DetachInfo,
  EpochStore,
  HostTab,
  PagePort,
  SessionId,
  TabAttachment,
  TabHost,
  TopologyPort,
} from '@src/browser-control';

type CdpMessage = {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message: string };
  sessionId?: string;
};

type EventHandler = (params: unknown, sessionId: SessionId) => void;

/** Raw commands use ids far above Puppeteer's own, so the two never meet. */
const RAW_ID_START = 1_000_000_000;

/** Messages Chrome sends when a session or target is gone: the tab is detached. */
const GONE = /Session with given id not found|Target closed|No target with given id|Session closed|detached/i;

/** Passes every message on to Puppeteer, except the answers to the layer's own raw commands. */
class TapTransport implements ConnectionTransport {
  onmessage?: (message: string) => void;
  onclose?: () => void;

  constructor(
    private readonly inner: ConnectionTransport,
    private readonly tap: (message: CdpMessage) => boolean,
  ) {
    inner.onmessage = (raw: string) => {
      let message: CdpMessage;
      try {
        message = JSON.parse(raw) as CdpMessage;
      } catch {
        this.onmessage?.(raw);
        return;
      }
      if (this.tap(message)) return;
      this.onmessage?.(raw);
    };
    inner.onclose = () => this.onclose?.();
  }

  send(message: string): void {
    this.inner.send(message);
  }

  close(): void {
    this.inner.close();
  }
}

export interface LaunchOptions {
  /** Chrome or Edge to run. */
  executablePath: string;
  /** Chrome's profile folder: cookies and logins are kept here between runs. */
  profileDir: string;
  /** false opens a visible window, for signing in to sites once. */
  headless: boolean;
  windowSize?: { width: number; height: number };
}

export class DesktopBrowser {
  readonly attacher: Attacher;
  readonly tabs: TabHost;
  #transport!: TapTransport;
  #browser!: Browser;
  #nextRawId = RAW_ID_START;
  #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  /** Session id → the page target it belongs to (a page's own session, or one of its frames' or workers'). */
  #sessionTarget = new Map<string, string>();
  #tabIds = new Map<string, number>();
  #targets = new Map<number, string>();
  #nextTabId = 1;
  #attached = new Map<number, DesktopTab>();
  #activeTab: number | null = null;

  private constructor() {
    this.attacher = { attach: tabId => this.#attach(tabId) };
    this.tabs = this.#tabHost();
  }

  static async launch(options: LaunchOptions): Promise<DesktopBrowser> {
    const host = new DesktopBrowser();
    mkdirSync(options.profileDir, { recursive: true });
    const size = options.windowSize ?? { width: 1280, height: 900 };
    // Puppeteer starts Chrome; the connection it opens is dropped and a wrapped one is opened in its place.
    const launched = await puppeteer.launch({
      executablePath: options.executablePath,
      headless: options.headless,
      userDataDir: options.profileDir,
      defaultViewport: null,
      args: [`--window-size=${size.width},${size.height}`, '--no-first-run', '--no-default-browser-check'],
    });
    const endpoint = launched.wsEndpoint();
    const process = launched.process();
    await launched.disconnect();
    // No headers; socket errors are not logged here, since a dropped connection already ends the run.
    const socket = await NodeWebSocketTransport.create(endpoint, undefined, () => undefined);
    host.#transport = new TapTransport(socket, message => host.#onMessage(message));
    host.#browser = await puppeteer.connect({ transport: host.#transport, defaultViewport: null });
    // When the connection ends, the Chrome this process started ends too.
    host.#browser.on('disconnected', () => process?.kill());
    for (const target of host.#browser.targets()) host.#tabIdOf(target);
    host.#browser.on('targetcreated', (target: Target) => host.#tabIdOf(target));
    return host;
  }

  /** Closes Chrome. */
  async close(): Promise<void> {
    await this.#browser.close().catch(() => undefined);
  }

  // --- The connection --------------------------------------------------------------------------------------------

  /** Returns true for a message that was the answer to a raw command; Puppeteer never sees those. */
  #onMessage(message: CdpMessage): boolean {
    if (message.id !== undefined && message.id >= RAW_ID_START) {
      const pending = this.#pending.get(message.id);
      if (!pending) return true;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
      return true;
    }
    if (!message.method) return false;
    const params = message.params ?? {};
    if (message.method === 'Target.attachedToTarget') {
      const child = params.sessionId as string;
      const info = params.targetInfo as { targetId: string; type: string };
      // A page attached at the browser level is its own root; a session attached under another belongs to its root.
      const root = message.sessionId ? this.#sessionTarget.get(message.sessionId) : info.targetId;
      if (root) this.#sessionTarget.set(child, root);
    } else if (message.method === 'Target.detachedFromTarget') {
      this.#sessionTarget.delete(params.sessionId as string);
    }
    // Events of a session go to the tab it belongs to, as chrome.debugger.onEvent does.
    if (message.sessionId) {
      const targetId = this.#sessionTarget.get(message.sessionId);
      const tabId = targetId ? this.#tabIds.get(targetId) : undefined;
      if (tabId !== undefined) this.#attached.get(tabId)?.dispatch(message.sessionId, message.method, params);
    }
    return false;
  }

  /** One raw command on the shared connection. */
  rawSend<T>(sessionId: string | undefined, method: string, params: object): Promise<T> {
    const id = this.#nextRawId++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: value => resolve(value as T), reject });
      this.#transport.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  /**
   * A picture of the tab the agent is on, for the dashboard's live view: what Chrome shows there now, window or not.
   * Null when there is no page to picture, or Chrome did not answer in time.
   */
  async screenshot(): Promise<{ image: string; url: string; title: string } | null> {
    const tabId = this.#activeTab;
    if (tabId === null) return null;
    const page = await this.#page(tabId).catch(() => null);
    if (!page || page.isClosed()) return null;
    try {
      const shot = await withTimeout(
        this.rawSend<{ data: string }>(mainSessionId(page), 'Page.captureScreenshot', {
          format: 'jpeg',
          quality: 60,
          optimizeForSpeed: true,
        }),
        4_000,
      );
      const title = await withTimeout(page.title(), 1_000).catch(() => '');
      return { image: shot.data, url: page.url(), title };
    } catch {
      return null;
    }
  }

  // --- Tabs ------------------------------------------------------------------------------------------------------

  #tabIdOf(target: Target): number | undefined {
    if (target.type() !== 'page') return undefined;
    const targetId = (target as unknown as { _targetId: string })._targetId;
    let tabId = this.#tabIds.get(targetId);
    if (tabId === undefined) {
      tabId = this.#nextTabId++;
      this.#tabIds.set(targetId, tabId);
      this.#targets.set(tabId, targetId);
      this.#activeTab ??= tabId;
    }
    return tabId;
  }

  #target(tabId: number): Target | undefined {
    const targetId = this.#targets.get(tabId);
    if (!targetId) return undefined;
    return this.#browser.targets().find(t => (t as unknown as { _targetId: string })._targetId === targetId);
  }

  async #page(tabId: number): Promise<Page | null> {
    return (await this.#target(tabId)?.page()) ?? null;
  }

  async #hostTab(tabId: number, status: HostTab['status'] = 'complete'): Promise<HostTab | null> {
    const target = this.#target(tabId);
    if (!target) return null;
    const page = await target.page().catch(() => null);
    const title = page ? await withTimeout(page.title(), 1_000).catch(() => '') : '';
    const opener = target.opener();
    return {
      tabId,
      windowId: 1,
      url: target.url(),
      title,
      active: tabId === this.#activeTab,
      openerTabId: opener ? this.#tabIdOf(opener) : undefined,
      status,
    };
  }

  #tabHost(): TabHost {
    return {
      get: tabId => this.#hostTab(tabId),
      list: async () => {
        const out: HostTab[] = [];
        for (const tabId of this.#targets.keys()) {
          const tab = await this.#hostTab(tabId);
          if (tab) out.push(tab);
        }
        return out;
      },
      open: async (url, options = {}) => {
        const page = await this.#browser.newPage();
        const tabId = this.#tabIdOf(page.target())!;
        if (options.active ?? true) this.#activeTab = tabId;
        // Like chrome.tabs.create: the tab is returned while it loads.
        if (url && url !== 'about:blank') void page.goto(url, { waitUntil: 'load', timeout: 60_000 }).catch(() => {});
        return (await this.#hostTab(tabId, 'loading'))!;
      },
      load: async (tabId, url, timeoutMs) => {
        const page = await this.#page(tabId);
        if (!page) throw new LayerError('TAB_NOT_IN_SESSION', `Tab ${tabId} does not exist`);
        try {
          await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
        } catch (error) {
          throw new LayerError('TIMEOUT', `Tab ${tabId} did not finish loading ${url}: ${String(error)}`, {
            delivered: 'unknown',
          });
        }
      },
      activate: async tabId => {
        this.#activeTab = tabId;
        await (await this.#page(tabId))?.bringToFront();
      },
      close: async tabId => {
        await (await this.#page(tabId))?.close();
      },
      onRemoved: handler => {
        const listener = (target: Target) => {
          const targetId = (target as unknown as { _targetId: string })._targetId;
          const tabId = this.#tabIds.get(targetId);
          if (tabId === undefined) return;
          this.#tabIds.delete(targetId);
          this.#targets.delete(tabId);
          this.#attached.get(tabId)?.markDetached({ reason: 'target_closed' });
          if (this.#activeTab === tabId) this.#activeTab = this.#targets.keys().next().value ?? null;
          handler(tabId);
        };
        this.#browser.on('targetdestroyed', listener);
        return () => this.#browser.off('targetdestroyed', listener);
      },
      onCreated: handler => {
        const listener = (target: Target) => {
          const tabId = this.#tabIdOf(target);
          if (tabId === undefined) return;
          void this.#hostTab(tabId, 'loading').then(tab => tab && handler(tab));
        };
        this.#browser.on('targetcreated', listener);
        return () => this.#browser.off('targetcreated', listener);
      },
      onNavigationTarget: handler => {
        const listener = (target: Target) => {
          const tabId = this.#tabIdOf(target);
          const opener = target.opener();
          const sourceTabId = opener ? this.#tabIdOf(opener) : undefined;
          if (tabId === undefined || sourceTabId === undefined) return;
          handler({ sourceTabId, tabId, url: target.url() });
        };
        this.#browser.on('targetcreated', listener);
        return () => this.#browser.off('targetcreated', listener);
      },
    };
  }

  async #attach(tabId: number): Promise<TabAttachment> {
    const existing = this.#attached.get(tabId);
    if (existing && !existing.detached) return existing;
    const page = await this.#page(tabId);
    if (!page) throw new LayerError('TAB_NOT_IN_SESSION', `Tab ${tabId} does not exist`);
    const tab = new DesktopTab(this, tabId, page);
    this.#attached.set(tabId, tab);
    tab.onDetach(() => this.#attached.delete(tabId));
    // A page in the background must still behave as focused, as in the extension.
    await tab.cdp.send(undefined, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined);
    return tab;
  }
}

/** The main session of a page: the layer's root session. */
function mainSessionId(page: Page): string {
  return (page as unknown as { _client(): { id(): string } })._client().id();
}

/** Puppeteer's frame tracking, with the page's own session reported as the root session (`undefined`). */
class DesktopTopology extends PuppeteerFrameTopology {
  constructor(
    page: Page,
    cdp: CdpPort,
    private readonly ownPage: Page,
  ) {
    super(page as unknown as LayerPage, cdp);
  }

  override structure() {
    const main = mainSessionId(this.ownPage);
    return super.structure().map(f => (f.sessionId === main ? { ...f, sessionId: undefined } : f));
  }
}

/** One attached tab. */
class DesktopTab implements TabAttachment {
  readonly cdp: CdpPort;
  readonly topology: TopologyPort;
  readonly page: PagePort;
  #detached: DetachInfo | null = null;
  #detachHandlers = new Set<(info: DetachInfo) => void>();
  #handlers = new Map<string, Set<{ handler: EventHandler; sessionId: SessionId; scoped: boolean }>>();
  #rejectDetached!: (error: Error) => void;
  readonly #detachedSignal: Promise<never>;

  constructor(
    private readonly host: DesktopBrowser,
    readonly tabId: number,
    private readonly puppeteerPage: Page,
  ) {
    this.#detachedSignal = new Promise<never>((_, reject) => (this.#rejectDetached = reject));
    this.#detachedSignal.catch(() => undefined);
    // `this` is captured in arrow functions, since the private fields must be reached through the tab itself.
    const cdp: CdpPort = {
      tabId,
      send: <T>(sessionId: SessionId, method: string, params: object = {}, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) =>
        this.send<T>(sessionId, method, params, timeoutMs),
      on: (method, handler, only) => this.subscribe(method, handler, only?.sessionId, only !== undefined),
    };
    this.cdp = cdp;
    this.topology = new DesktopTopology(puppeteerPage, cdp, puppeteerPage);
    this.page = new PuppeteerPagePort(puppeteerPage as unknown as LayerPage, cdp);
    puppeteerPage.once('close', () => this.markDetached({ reason: 'target_closed' }));
  }

  get detached(): DetachInfo | null {
    return this.#detached;
  }

  async send<T>(sessionId: SessionId, method: string, params: object, timeoutMs: number): Promise<T> {
    if (this.#detached) {
      throw new LayerError('DEBUGGER_DETACHED', `Tab ${this.tabId} is detached (${this.#detached.reason})`, {
        delivered: 'unknown',
      });
    }
    const target = sessionId ?? mainSessionId(this.puppeteerPage);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CdpTimeoutError(method, timeoutMs)), timeoutMs);
    });
    const command = this.host.rawSend<T>(target, method, params).catch((error: Error) => {
      if (GONE.test(error.message)) {
        throw new LayerError('DEBUGGER_DETACHED', `${method}: ${error.message}`, { delivered: 'unknown' });
      }
      throw new CdpCommandError(method, error.message);
    });
    try {
      return await Promise.race([command, timeout, this.#detachedSignal]);
    } finally {
      clearTimeout(timer);
    }
  }

  subscribe(method: string, handler: EventHandler, sessionId: SessionId, scoped: boolean): () => void {
    let set = this.#handlers.get(method);
    if (!set) this.#handlers.set(method, (set = new Set()));
    const entry = { handler, sessionId, scoped };
    set.add(entry);
    return () => set!.delete(entry);
  }

  /** An event from one of the tab's sessions; the page's own session is passed on as `undefined`. */
  dispatch(rawSessionId: string, method: string, params: unknown): void {
    const set = this.#handlers.get(method);
    if (!set) return;
    const sessionId = rawSessionId === mainSessionId(this.puppeteerPage) ? undefined : rawSessionId;
    for (const entry of [...set]) {
      if (entry.scoped && entry.sessionId !== sessionId) continue;
      try {
        entry.handler(params, sessionId);
      } catch (error) {
        console.error('[desktop] event handler failed', method, error);
      }
    }
  }

  markDetached(info: DetachInfo): void {
    if (this.#detached) return;
    this.#detached = info;
    this.#rejectDetached(
      new LayerError('DEBUGGER_DETACHED', `Tab ${this.tabId} detached (${info.reason})`, { delivered: 'unknown' }),
    );
    for (const handler of [...this.#detachHandlers]) {
      try {
        handler(info);
      } catch (error) {
        console.error('[desktop] detach handler failed', error);
      }
    }
  }

  onDetach(handler: (info: DetachInfo) => void): () => void {
    this.#detachHandlers.add(handler);
    return () => this.#detachHandlers.delete(handler);
  }

  /** The layer lets go of the tab; the page itself stays open. */
  async close(): Promise<void> {
    this.markDetached({ reason: 'closed_by_layer' });
  }
}

/** The ref epoch counter in a small JSON file. */
export function fileEpochStore(path: string): EpochStore {
  return {
    async read() {
      try {
        const value = JSON.parse(readFileSync(path, 'utf8')) as { epoch?: unknown };
        return typeof value.epoch === 'number' ? value.epoch : null;
      } catch {
        return null;
      }
    },
    async write(epoch) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ epoch }));
    },
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
}
