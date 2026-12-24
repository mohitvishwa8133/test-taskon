// Runs one task with the existing agent in the TaskON app's own browser (WebView tabs), as the desktop runner does
// with Chrome. One run at a time; the tabs a run opens are closed when it ends, and logins (cookies) stay.
import { Controller } from '@src/browser-control';
import type { UserPrompt, UserStepDetails, WriteDecision } from '@src/browser-control';
import { chromeAttacher } from '@src/browser-control/host/connection';
import { AgentLoop } from '@src/agent/loop';
import type { LoopEnd } from '@src/agent/loop';
import { agentSystemPrompt } from '@src/agent/prompt';
import { toolsForRun } from '@src/agent/tools';
import type { ResolvedModel } from '@src/agent/run';
import { createAgentSession, layerPort } from '@src/extension/agent-session';
import { approvalMessage, autonomyNote, autonomyOf, paced } from '../../desktop/autonomy';
import type { Autonomy } from '../../desktop/autonomy';
import { createModel, readModelInfo, resolveProfile } from '@src/llm';
import { appendEntry, createConversation, deleteConversation } from '@src/store/conversations';
import type { AgentEvent } from '@src/ui/protocol';
import { browserScreen, fileEpochStore, mobileTabs } from './host';
import type { MobileSettings } from './store';

/** Tools that need the side panel's attachments and downloads; not offered in the app. */
const NOT_YET = ['upload', 'read_attachment', 'save_file'];

export function toolNames(vision: boolean): string[] {
  return toolsForRun({ vision, disabled: NOT_YET }).map(t => t.name);
}

/** The system prompt: the built-in one, or the user's own from Settings; then the user's details. */
export function systemPrompt(settings: MobileSettings, tools: string[]): string {
  const base =
    settings.promptMode === 'custom' && settings.customPrompt.trim()
      ? settings.customPrompt.trim()
      : agentSystemPrompt({ tools });
  const details = settings.instructions.trim();
  if (!details) return base;
  return `${base}\n\n## The user's details and standing instructions\n\nThe user wrote these in the app's Settings. They apply to every task.\n\n<custom-instructions>\n${details}\n</custom-instructions>`;
}

/** The model, as the extension resolves it, from the settings in place of Settings → Providers. */
export async function resolveMobileModel(settings: MobileSettings): Promise<ResolvedModel> {
  const { kind, model: modelName, baseUrl } = settings.provider;
  if (!modelName) throw new Error('No model is set. Choose one in Settings → Model.');
  const apiKey = settings.provider.apiKey;
  const local = kind === 'ollama' || kind === 'lmstudio' || kind === 'openai-compatible';
  if (!apiKey && !local) {
    throw new Error(
      `No API key is saved for ${kind}. Open Settings → Model, paste your key, press Load models or Test, then Save changes.`,
    );
  }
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
    ref: { providerId: 'mobile', model: modelName },
    chat: createModel({ kind, modelName, apiKey, baseUrl: baseUrl || undefined, maxOutputTokens: profile.maxOutput }),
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

/** A step the run hands to the person: a CAPTCHA, a sign-in, a password, or a question. */
export interface AttentionRequest {
  kind: 'takeover' | 'input' | 'user-step' | 'approve';
  message: string;
  site: string;
}

export type AttentionAnswer = { outcome: 'continue'; data?: string } | { outcome: 'cancel' };

export const ATTENTION_TIMEOUT_MS = 15 * 60_000;

export interface RunOptions {
  settings: MobileSettings;
  signal: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  /** Asks the person in the app and waits for their answer. Used only when the browser is shown. */
  attend?: (request: AttentionRequest, signal: AbortSignal) => Promise<AttentionAnswer>;
}

const SEARCH_FALLBACK = `If a search engine (such as Google) shows a CAPTCHA, an "unusual traffic" page or another "verify you are human" check, do not try to get past it. Run the same search on another engine instead: first https://www.bing.com/search?q=<the search>, then https://duckduckgo.com/html/?q=<the search> if Bing blocks you too, with the search URL-encoded. Finish the task from those results, and say in the summary which engine you used and that Google showed a human-verification check. A task that needs a specific site other than a search engine has no such fallback.`;

function presenceNote(attended: boolean): string {
  return attended
    ? `## This run\n\nThe task runs in the browser of the user's TaskON phone app, on a phone screen, so pages show their mobile layout. ${SEARCH_FALLBACK}\n\nWhen a step on a site the task needs is for a person (a CAPTCHA or "verify you are human" check, a sign-in, a password), call ask_user with kind "takeover": the user sees your message in the app, does the step in the browser, and presses Continue. If they cancel, or do not answer in 15 minutes, carry on without that step or stop, and say why.`
    : `## This run\n\nThe task runs unattended in the browser of the user's TaskON phone app, hidden, on a phone screen, so pages show their mobile layout: nobody is watching and nobody can answer. ${SEARCH_FALLBACK}\n\nAny other step that needs a person (a CAPTCHA on a site the task needs, a sign-in, a password, a payment) cannot be done in this run: ask_user and such steps fail at once. When that happens, finish with done, outcome "failed" or "partial", and say plainly that the site needs a person for that step. Never say that the user declined: nobody was asked.`;
}

function userStepMessage(details: UserStepDetails): string {
  const where = details.site ? ` on ${details.site}` : '';
  switch (details.reason) {
    case 'secret':
      return `Type the password or code into ${details.target}${where} in the browser, then press Continue.`;
    case 'grant':
      return `${details.target}${where} gives a site access to an account. Decide in the browser, then press Continue.`;
    case 'prompt':
      return `The page${where} is asking a question in a dialog. Answer it in the browser, then press Continue.`;
    default:
      return `A step${where} needs you: ${details.target}. Do it in the browser, then press Continue.`;
  }
}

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

type AskHandler = UserPrompt['ask'];
type ConfirmHandler = UserPrompt['confirm'];

/** The run in progress answers the layer's ask_user; with no run, nobody does. */
let currentAsk: AskHandler | null = null;
/** The run in progress answers a request for approval, under "ask me first"; otherwise it is declined. */
let currentConfirm: ConfirmHandler | null = null;
let controller: Promise<Controller> | null = null;

/** One controller for the app's life, as in the extension: it listens to the tabs from its start. */
function sharedController(): Promise<Controller> {
  controller ??= Controller.create({
    attacher: chromeAttacher,
    tabs: mobileTabs,
    epochStore: fileEpochStore,
    prompt: {
      confirm: (request, signal) => (currentConfirm ? currentConfirm(request, signal) : Promise.resolve('decline')),
      ask: (request, signal) => (currentAsk ? currentAsk(request, signal) : Promise.resolve({ outcome: 'cancel' })),
    },
  }).catch(error => {
    controller = null;
    throw error;
  });
  return controller;
}

/** Runs one task to its end. A failure before the agent starts is thrown; the agent's own ending is returned. */
export async function runTask(task: TaskInput, options: RunOptions): Promise<LoopEnd> {
  const { settings } = options;
  const model = await resolveMobileModel(settings);
  const level = autonomyOf(task.autonomy);
  // "Ask me first" shows the browser whatever the setting says; "on its own" never waits for the user.
  const shown = level === 'ask' || !settings.headless;
  const attend = shown && level !== 'free' ? options.attend : undefined;
  // Every tab the run opens, its own and the pages' popups, is closed when it ends.
  const opened = new Set<number>();
  const stopWatching = mobileTabs.onCreated(tab => opened.add(tab.tabId));
  let conversationId: string | undefined;
  void browserScreen.keepAwake(true);
  try {
    const controller = await sharedController();
    currentAsk = async (request, signal) => {
      if (!attend) return { outcome: 'cancel' };
      await mobileTabs.activate(request.tabId).catch(() => undefined);
      return withTimeout(attend, { kind: request.kind, message: request.message, site: request.origin }, signal);
    };
    currentConfirm = async (request, signal) => {
      // A payment is never approved here; anything else is the user's to allow, under "ask me first".
      if (level !== 'ask' || !attend || request.category === 'pay') return 'decline';
      await mobileTabs.activate(request.tabId).catch(() => undefined);
      const answer = await withTimeout(
        attend,
        { kind: 'approve', message: approvalMessage(request), site: request.site },
        signal,
      );
      return answer.outcome === 'continue' ? 'approve' : 'decline';
    };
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

    const tab = await mobileTabs.open(task.url || 'about:blank');
    opened.add(tab.tabId);
    if (shown) void browserScreen.show('TaskON is working here', tab.tabId);
    if (task.url) await mobileTabs.load?.(tab.tabId, task.url, 60_000).catch(() => undefined);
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
      // A payment is never handed over (the user wants none done); a password, an access grant or a page's prompt
      // dialog is, when the browser is shown, and the run goes on once they continue.
      host: {
        handover: async (request, signal) => {
          if (!attend || request.details.reason === 'pay') return 'cancelled';
          await mobileTabs.activate(request.tabId).catch(() => undefined);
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
    currentAsk = null;
    currentConfirm = null;
    stopWatching();
    for (const tabId of opened) await mobileTabs.close(tabId).catch(() => undefined);
    void browserScreen.hide();
    void browserScreen.keepAwake(false);
    if (conversationId) await deleteConversation(conversationId).catch(() => undefined);
  }
}
