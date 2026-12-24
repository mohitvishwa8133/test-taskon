// Runs one task with the existing agent in a Chrome this process starts. Used by the dashboard's server and by the
// command-line runner. One run has one Chrome; runs share the profile folder, so they take turns.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { Controller } from '@src/browser-control';
import type { UserStepDetails, WriteDecision } from '@src/browser-control';
import { AgentLoop } from '@src/agent/loop';
import type { LoopEnd } from '@src/agent/loop';
import { agentSystemPrompt } from '@src/agent/prompt';
import { toolsForRun } from '@src/agent/tools';
import type { ResolvedModel } from '@src/agent/run';
import { createAgentSession, layerPort } from '@src/extension/agent-session';
import { approvalMessage, autonomyNote, autonomyOf, paced } from './autonomy';
import type { Autonomy } from './autonomy';
import { createModel, readModelInfo, resolveProfile } from '@src/llm';
import { appendEntry, createConversation, deleteConversation } from '@src/store/conversations';
import type { AgentEvent } from '@src/ui/protocol';
import { DATA_DIR } from './shims';
import { DesktopBrowser, fileEpochStore } from './host';
import type { DesktopSettings } from './data';

const CHROME_PATHS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
];

/** Tools that need the side panel's attachments and downloads; not offered on the desktop yet. */
const NOT_YET = ['upload', 'read_attachment', 'save_file'];

export const PROFILE_DIR = resolve(DATA_DIR, 'chrome-profile');

export function chromePath(settings: Pick<DesktopSettings, 'chromePath'>): string {
  const path = settings.chromePath || process.env.CHROME_PATH || CHROME_PATHS.find(p => existsSync(p));
  if (!path) throw new Error('No Chrome or Edge was found. Set its path in Settings → Browser.');
  return path;
}

/** The tool names a run gets, for the prompt. Vision models also get `screenshot`. */
export function toolNames(vision: boolean): string[] {
  return toolsForRun({ vision, disabled: NOT_YET }).map(t => t.name);
}

/**
 * The system prompt: the built-in one, or the user's own from Settings; then the user's details and standing
 * instructions, with no length limit.
 */
export function systemPrompt(settings: DesktopSettings, tools: string[]): string {
  const base =
    settings.promptMode === 'custom' && settings.customPrompt.trim()
      ? settings.customPrompt.trim()
      : agentSystemPrompt({ tools });
  const details = settings.instructions.trim();
  if (!details) return base;
  return `${base}\n\n## The user's details and standing instructions\n\nThe user wrote these in the dashboard's Settings. They apply to every task.\n\n<custom-instructions>\n${details}\n</custom-instructions>`;
}

/**
 * The model, as the extension resolves it, from the settings in place of Settings → Providers. What the provider's
 * model list says of the model (its context window, output limit, images) is read first, so a model behind a local
 * router such as OmniRoute gets its real window and not the small default for unknown local models.
 */
export async function resolveDesktopModel(settings: DesktopSettings): Promise<ResolvedModel> {
  const { kind, model: modelName, baseUrl } = settings.provider;
  if (!modelName) throw new Error('No model is set. Choose one in Settings → Model.');
  const apiKey = process.env.NB_API_KEY ?? settings.provider.apiKey;
  const local = kind === 'ollama' || kind === 'lmstudio' || kind === 'openai-compatible';
  if (!apiKey && !local) throw new Error('No API key is saved. Add it in Settings → Model.');
  const facts = await Promise.race([
    readModelInfo({ kind, modelName, apiKey, baseUrl: baseUrl || undefined }).catch(() => null),
    new Promise<null>(resolve => setTimeout(() => resolve(null), 5_000)),
  ]);
  const profile = resolveProfile({
    kind,
    modelName,
    baseUrl: baseUrl || undefined,
    ...(facts ? { fromApi: { ...facts, at: new Date().toISOString() } } : {}),
  });
  return {
    ref: { providerId: 'desktop', model: modelName },
    chat: createModel({
      kind,
      modelName,
      apiKey,
      baseUrl: baseUrl || undefined,
      maxOutputTokens: profile.maxOutput,
    }),
    profile,
    reasoning: settings.reasoning,
  };
}

export interface TaskInput {
  url?: string;
  instructions: string;
  /** How freely the agent acts; 'normal' when left out. */
  autonomy?: Autonomy;
}

/** A step the run hands to the person at the dashboard: a CAPTCHA, a sign-in, a password, or a question. */
export interface AttentionRequest {
  /** takeover: do something in the Chrome window; input: type a short answer; user-step: a step only a person may do. */
  kind: 'takeover' | 'input' | 'user-step' | 'approve';
  message: string;
  site: string;
}

export type AttentionAnswer = { outcome: 'continue'; data?: string } | { outcome: 'cancel' };

/** How long a run waits for the person before it goes on without them. */
export const ATTENTION_TIMEOUT_MS = 15 * 60_000;

export interface RunOptions {
  settings: DesktopSettings;
  signal: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  /**
   * Given a way to picture the page the agent is on once Chrome is up, and null when Chrome has closed: the
   * dashboard's live view of a run.
   */
  onBrowser?: (screen: (() => Promise<{ image: string; url: string; title: string } | null>) | null) => void;
  /** Overrides the settings' choice, for the command line's --headed. */
  headless?: boolean;
  /**
   * Asks the person at the dashboard and waits for their answer. Used only when Chrome is visible: in the background
   * nobody can see the page to do the step.
   */
  attend?: (request: AttentionRequest, signal: AbortSignal) => Promise<AttentionAnswer>;
}

/**
 * When a search engine refuses the agent with a human-verification check, the search itself is what the task needs,
 * and other engines give it: the agent does not try to get past the check, it searches elsewhere.
 */
const SEARCH_FALLBACK = `If a search engine (such as Google) shows a CAPTCHA, an "unusual traffic" page or another "verify you are human" check, do not try to get past it. Run the same search on another engine instead: first https://www.bing.com/search?q=<the search>, then https://duckduckgo.com/html/?q=<the search> if Bing blocks you too, with the search URL-encoded. Finish the task from those results, and say in the summary which engine you used and that Google showed a human-verification check. A task that needs a specific site other than a search engine has no such fallback.`;

/** What the prompt says about who is there, so the agent's summary tells it as it is. */
function presenceNote(attended: boolean): string {
  return attended
    ? `## This run\n\nThe task runs in a visible Chrome window, started from the user's dashboard. ${SEARCH_FALLBACK}\n\nWhen a step on a site the task needs is for a person (a CAPTCHA or "verify you are human" check, a sign-in, a password), call ask_user with kind "takeover": the user sees your message in the dashboard, does the step in the Chrome window, and presses Continue. If they cancel, or do not answer in 15 minutes, carry on without that step or stop, and say why.`
    : `## This run\n\nThe task runs unattended: nobody is watching and nobody can answer. ${SEARCH_FALLBACK}\n\nAny other step that needs a person (a CAPTCHA on a site the task needs, a sign-in, a password, a payment) cannot be done in this run: ask_user and such steps fail at once. When that happens, finish with done, outcome "failed" or "partial", and say plainly that the site needs a person for that step. Never say that the user declined: nobody was asked.`;
}

/** The hand-over's message, for a step the layer refused as the user's own. */
function userStepMessage(details: UserStepDetails): string {
  const where = details.site ? ` on ${details.site}` : '';
  switch (details.reason) {
    case 'secret':
      return `Type the password or code into ${details.target}${where} in the Chrome window, then press Continue.`;
    case 'grant':
      return `${details.target}${where} gives a site access to an account. Decide in the Chrome window, then press Continue.`;
    case 'prompt':
      return `The page${where} is asking a question in a dialog. Answer it in the Chrome window, then press Continue.`;
    default:
      return `A step${where} needs you: ${details.target}. Do it in the Chrome window, then press Continue.`;
  }
}

/** Waits for the person, at most ATTENTION_TIMEOUT_MS; Stop ends the wait at once. */
async function withTimeout(
  attend: NonNullable<RunOptions['attend']>,
  request: AttentionRequest,
  signal: AbortSignal,
): Promise<AttentionAnswer> {
  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(), ATTENTION_TIMEOUT_MS);
  const stop = () => wait.abort();
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await attend(request, wait.signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

/** Runs one task to its end. A failure before the agent starts is thrown; the agent's own ending is returned. */
export async function runTask(task: TaskInput, options: RunOptions): Promise<LoopEnd> {
  const { settings } = options;
  const model = await resolveDesktopModel(settings);
  const level = autonomyOf(task.autonomy);
  // "Ask me first" needs a window the user can see, whatever the setting says.
  const headless = level === 'ask' ? false : (options.headless ?? settings.headless);
  // Someone can do a step only in a window they can see; "on its own" never waits for them.
  const attend = !headless && level !== 'free' ? options.attend : undefined;
  const browser = await DesktopBrowser.launch({
    executablePath: chromePath(settings),
    profileDir: PROFILE_DIR,
    headless,
  });
  let conversationId: string | undefined;
  options.onBrowser?.(() => browser.screenshot());
  try {
    const controller = await Controller.create({
      attacher: browser.attacher,
      tabs: browser.tabs,
      epochStore: fileEpochStore(resolve(DATA_DIR, 'epoch.json')),
      // ask_user: in a visible window the person at the dashboard answers; unattended, it fails at once. A sensitive
      // action needing approval never reaches here in Auto mode except on a page with no site, which is declined.
      prompt: {
        confirm: async (request, signal) => {
          // A payment is never approved here; anything else is the user's to allow, under "ask me first".
          if (level !== 'ask' || !attend || request.category === 'pay') return 'decline';
          await browser.tabs.activate(request.tabId).catch(() => undefined);
          const answer = await withTimeout(
            attend,
            { kind: 'approve', message: approvalMessage(request), site: request.site },
            signal,
          );
          return answer.outcome === 'continue' ? 'approve' : 'decline';
        },
        ask: async (request, signal) => {
          if (!attend) return { outcome: 'cancel' };
          await browser.tabs.activate(request.tabId).catch(() => undefined);
          return withTimeout(
            attend,
            { kind: request.kind, message: request.message, site: request.origin },
            signal,
          );
        },
      },
    });
    // Auto mode: submits, sends and deletes run without asking. Payments, access grants, secret fields and page
    // prompt dialogs stay refused by the hand-over policy that createAgentSession sets.
    // Under "ask me first", with someone there to ask, each of them waits for the user's OK instead.
    const autoWrites = (): WriteDecision =>
      level === 'ask' && attend
        ? { decision: 'ask', canRemember: false }
        : { decision: 'run', by: 'auto', canRemember: false };
    const session = createAgentSession(controller, {
      decideWrite: autoWrites,
      urlPolicy: { allow: [], deny: [], blocked: [] },
      reveal: () => true,
    });

    const tab = await browser.tabs.open(task.url || 'about:blank');
    if (task.url) await browser.tabs.load?.(tab.tabId, task.url, 60_000).catch(() => undefined);
    await session.share(tab.tabId);

    const conversation = await createConversation({ mode: 'auto', tabs: [tab.tabId] });
    conversationId = conversation.id;
    await appendEntry(conversation.id, {
      type: 'message',
      message: { role: 'user', parts: [{ type: 'text', text: task.instructions }] },
    });

    const tools = toolsForRun({ vision: model.profile.vision, disabled: NOT_YET });
    const loop = new AgentLoop({
      conversationId: conversation.id,
      runId: crypto.randomUUID(),
      startedAt: new Date().toISOString(),
      model,
      system: `${systemPrompt(
        settings,
        tools.map(t => t.name),
      )}\n\n${presenceNote(!!attend)}${autonomyNote(level, !!attend)}`,
      tools,
      mode: () => 'auto',
      layer: paced(layerPort(session), settings.actionDelay),
      // A step that is the user's own: a payment is never handed over (the user wants none done); a password, an
      // access grant or a page's prompt dialog is, in a visible window, and the run goes on once they continue.
      host: {
        handover: async (request, signal) => {
          if (!attend || request.details.reason === 'pay') return 'cancelled';
          await browser.tabs.activate(request.tabId).catch(() => undefined);
          const answer = await withTimeout(
            attend,
            { kind: 'user-step', message: userStepMessage(request.details), site: request.details.site },
            signal,
          );
          return answer.outcome === 'continue' ? 'given-back' : 'cancelled';
        },
      },
      signal: options.signal,
      emit: options.onEvent,
      turnCap: settings.turnCap,
      takeSteering: () => [],
    });
    const end = await loop.run();
    await controller.closeSession(session);
    return end;
  } finally {
    options.onBrowser?.(null);
    await browser.close();
    // The run's log is kept by the caller; the conversation in memory is not needed after it.
    if (conversationId) await deleteConversation(conversationId).catch(() => undefined);
  }
}

/** The sign-in window: a plain Chrome the user signs in with, and closes when done. */
export interface SignInWindow {
  /** Resolves when the user has closed Chrome. */
  readonly closed: Promise<void>;
  /** Closes Chrome from the dashboard; closing the window by hand is safer for the login, which Chrome saves on exit. */
  close(): Promise<void>;
}

/**
 * Opens a normal Chrome window on a site, with the app's profile, so the user signs in once and later runs, headless
 * or not, use that login. It is a plain Chrome process with no automation attached: Google and other sites refuse to
 * sign in inside a browser driven by automation ("This browser or app may not be secure"), and here the person signs
 * in themselves, as in their everyday Chrome.
 */
export function openSignIn(settings: DesktopSettings, url: string): Promise<SignInWindow> {
  mkdirSync(PROFILE_DIR, { recursive: true });
  const chrome = spawn(
    chromePath(settings),
    // With no address, Chrome opens on its own start page: the user goes where they like.
    [`--user-data-dir=${PROFILE_DIR}`, '--no-first-run', '--no-default-browser-check', '--new-window', ...(url ? [url] : [])],
    { stdio: 'ignore', windowsHide: false },
  );
  return new Promise((resolve, reject) => {
    const closed = new Promise<void>(done => chrome.once('exit', () => done()));
    chrome.once('error', error => reject(new Error(`Chrome did not start: ${error.message}`)));
    chrome.once('spawn', () =>
      resolve({
        closed,
        async close() {
          if (chrome.exitCode === null) chrome.kill();
          await closed;
        },
      }),
    );
  });
}
