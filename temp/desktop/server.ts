// The dashboard's server: serves the page on this computer only, keeps tasks, settings and run logs in the data
// folder, runs tasks one at a time in the background, starts scheduled tasks, and sends live updates to the page.
//
//   node temp/desktop/dist/server.mjs [--open]      then open http://127.0.0.1:4777
import './shims';
import { exec } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { agentSystemPrompt } from '@src/agent/prompt';
import { resolveProfile } from '@src/llm';
import type { ProviderKind } from '@src/llm';
import { providerModels, testModel } from './models';
import { createAssistant } from './assistant';
import type { AgentEvent } from '@src/ui/protocol';
import {
  deleteRun,
  listItem,
  loadChat,
  loadRun,
  loadRuns,
  loadSettings,
  loadTasks,
  nextRun,
  parseSites,
  publicSettings,
  saveChat,
  saveRun,
  saveSettings,
  saveTasks,
  validTask,
} from './data';
import type { DesktopSettings, Run, RunListItem, RunStep, Task } from './data';
import { openSignIn, resolveDesktopModel, runTask, toolNames } from './runner';
import type { AttentionAnswer, AttentionRequest, SignInWindow } from './runner';

const PORT = Number(process.env.NB_PORT) || 4777;
const HERE = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(HERE, '..', 'ui');
const BRAND_DIR = resolve(HERE, '..', '..', '..', 'public', 'brand');
/** A fresh secret per start: the page gets it, and every API call must carry it, so other websites cannot. */
const TOKEN = randomBytes(24).toString('hex');
/** The longest tool result kept in a run's log. */
const STEP_TEXT_CAP = 6_000;

// --- State ---------------------------------------------------------------------------------------------------------

let settings: DesktopSettings = loadSettings();
let tasks: Task[] = loadTasks();
const runs = new Map<string, RunListItem>();
const queue: string[] = [];
let active: { run: Run; abort: AbortController; save: () => void } | null = null;
/** Pictures the page the running task is on, while its Chrome is up: the run page's live view. */
let liveScreen: (() => Promise<{ image: string; url: string; title: string } | null>) | null = null;

/** A step the running task waits on the person for, shown as a card in the dashboard. */
interface Attention extends AttentionRequest {
  id: string;
  runId: string;
  taskName: string;
  at: string;
  resolve: (answer: AttentionAnswer) => void;
}
let attention: Attention | null = null;

function attentionView() {
  if (!attention) return null;
  const { resolve: _, ...view } = attention;
  return view;
}

/** Asks the person at the dashboard; the answer, a timeout or Stop ends the wait. Each is written to the run's log. */
function attendFor(run: Run, save: () => void) {
  return (request: AttentionRequest, signal: AbortSignal): Promise<AttentionAnswer> =>
    new Promise(resolve => {
      const note = (text: string, tone: 'info' | 'warn' | 'error') => {
        const step: RunStep = { kind: 'notice', at: new Date().toISOString(), text, tone };
        run.steps.push(step);
        broadcast('step', { runId: run.id, index: run.steps.length - 1, step });
        save();
      };
      const finish = (answer: AttentionAnswer, text: string, tone: 'info' | 'warn') => {
        if (attention?.id !== id) return;
        attention = null;
        signal.removeEventListener('abort', onAbort);
        note(text, tone);
        changed();
        resolve(answer);
      };
      const id = crypto.randomUUID();
      const onAbort = () => finish({ outcome: 'cancel' }, 'No answer came: the task went on without you.', 'warn');
      attention = {
        ...request,
        id,
        runId: run.id,
        taskName: run.taskName,
        at: new Date().toISOString(),
        resolve: answer =>
          finish(
            answer,
            answer.outcome === 'continue' ? 'You pressed Continue.' : 'You cancelled this step.',
            answer.outcome === 'continue' ? 'info' : 'warn',
          ),
      };
      note(`Waiting for you: ${request.message}`, 'warn');
      signal.addEventListener('abort', onAbort, { once: true });
      changed();
    });
}
let signIn: SignInWindow | null = null;

/** The sign-in window closed: the site goes on the list of sign-ins, and waiting tasks may use the profile again. */
function signInEnded(window: SignInWindow, url: string): void {
  if (signIn !== window) return;
  signIn = null;
  // Opened with no site, to browse freely: there is no one site to put on the list.
  if (url) {
    let site = url;
    try {
      site = new URL(url).hostname.replace(/^(www|accounts)\./, '');
    } catch {
      // Kept as it was given.
    }
    settings = {
      ...settings,
      signIns: [{ site, at: new Date().toISOString() }, ...settings.signIns.filter(s => s.site !== site)].slice(0, 50),
    };
    saveSettings(settings);
  }
  changed();
  void processQueue();
}

// Runs the app was closed during did not finish.
for (const run of loadRuns()) {
  if (run.status === 'running' || run.status === 'queued') {
    run.status = run.status === 'running' ? 'failed' : 'stopped';
    run.reason = 'The app was closed before this task finished.';
    run.endedAt ??= new Date().toISOString();
    saveRun(run);
  }
  runs.set(run.id, listItem(run));
}

// --- Live updates (server-sent events) -----------------------------------------------------------------------------

const clients = new Set<ServerResponse>();

function broadcast(type: string, data: unknown): void {
  const message = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) client.write(message);
}

function stateSnapshot() {
  return {
    settings: publicSettings(settings),
    tasks,
    // Newest first; the sites of one batch, queued together, in their list's order.
    runs: [...runs.values()].sort(
      (a, b) => b.queuedAt.localeCompare(a.queuedAt) || (a.site?.index ?? 0) - (b.site?.index ?? 0),
    ),
    activeRunId: active?.run.id ?? null,
    attention: attentionView(),
    queue: [...queue],
    signIn: !!signIn,
  };
}

function changed(): void {
  broadcast('state', stateSnapshot());
}

// --- Running tasks -------------------------------------------------------------------------------------------------

/** Queues one run per site of the task, in the list's order; a task with no site gets one run on a blank page. */
function enqueue(task: Task, trigger: Run['trigger']): Run[] {
  const sites = task.urls.length ? task.urls : [''];
  const batchId = crypto.randomUUID();
  const queuedAt = new Date().toISOString();
  const made = sites.map(
    (url, i): Run => ({
      id: crypto.randomUUID(),
      taskId: task.id,
      taskName: task.name,
      url,
      instructions: task.instructions,
      autonomy: task.autonomy ?? 'normal',
      trigger,
      batchId,
      ...(sites.length > 1 ? { site: { index: i + 1, total: sites.length } } : {}),
      status: 'queued',
      queuedAt,
      turns: 0,
      steps: [],
    }),
  );
  for (const run of made) {
    saveRun(run);
    runs.set(run.id, listItem(run));
    queue.push(run.id);
  }
  changed();
  void processQueue();
  return made;
}

/** Stops a queued run before it starts. */
function unqueue(run: Run): void {
  const at = queue.indexOf(run.id);
  if (at >= 0) queue.splice(at, 1);
  run.status = 'stopped';
  run.endedAt = new Date().toISOString();
  saveRun(run);
  runs.set(run.id, listItem(run));
}

/** Turns the agent's events into lines of the run's log, and sends each one to the page as it happens. */
function recorder(run: Run, save: () => void): (event: AgentEvent) => void {
  const toolIndex = new Map<string, number>();
  const push = (step: RunStep) => {
    run.steps.push(step);
    broadcast('step', { runId: run.id, index: run.steps.length - 1, step });
    save();
  };
  return event => {
    const at = new Date().toISOString();
    if (event.type === 'turn_start') {
      run.turns = event.turn;
      push({ kind: 'turn', at, turn: event.turn });
    } else if (event.type === 'message_end') {
      const entry = event.entry;
      if (entry.kind === 'assistant' && entry.text.trim()) push({ kind: 'message', at, text: entry.text.trim() });
      if (entry.kind === 'notice') push({ kind: 'notice', at, text: entry.text, tone: entry.tone });
    } else if (event.type === 'tool_execution_start') {
      const { row } = event;
      toolIndex.set(row.toolCallId, run.steps.length);
      push({ kind: 'tool', at, id: row.toolCallId, tool: row.tool, args: row.args, status: row.status });
    } else if (event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      const { row } = event;
      const index = toolIndex.get(row.toolCallId);
      if (index === undefined) return;
      const step = run.steps[index];
      if (step.kind !== 'tool') return;
      step.status = row.status;
      if (row.text) step.text = row.text.slice(0, STEP_TEXT_CAP);
      if (row.allowedBy) step.allowedBy = row.allowedBy;
      broadcast('step', { runId: run.id, index, step });
      save();
    }
  };
}

/** Saves at most twice a second while a run writes its log. */
function throttledSave(run: Run): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      saveRun(run);
    }, 500);
  };
}

async function processQueue(): Promise<void> {
  // One run at a time, and none while the sign-in window holds Chrome's profile.
  if (active || signIn || !queue.length) return;
  const id = queue.shift()!;
  const run = loadRun(id);
  if (!run || run.status !== 'queued') return void processQueue();
  const abort = new AbortController();
  const save = throttledSave(run);
  active = { run, abort, save };
  run.status = 'running';
  run.startedAt = new Date().toISOString();
  run.model = settings.provider.model;
  saveRun(run);
  runs.set(run.id, listItem(run));
  changed();
  try {
    const end = await runTask(
      { url: run.url, instructions: run.instructions, autonomy: run.autonomy },
      {
        settings,
        signal: abort.signal,
        onEvent: recorder(run, save),
        attend: attendFor(run, save),
        onBrowser: screen => (liveScreen = screen),
      },
    );
    run.turns = end.turns;
    run.usage = { input: end.usage.input, output: end.usage.output };
    run.summary = end.summary;
    run.reason = end.reason;
    if (end.status === 'stopped') run.status = 'stopped';
    else if (end.status === 'done') run.status = end.outcome ?? 'success';
    else run.status = 'failed';
  } catch (error) {
    run.status = abort.signal.aborted ? 'stopped' : 'failed';
    run.reason = error instanceof Error ? error.message : String(error);
  }
  run.endedAt = new Date().toISOString();
  // A card the run left open has nothing to answer any more.
  if (attention?.runId === run.id) attention = null;
  saveRun(run);
  runs.set(run.id, listItem(run));
  tasks = tasks.map(t => (t.id === run.taskId ? { ...t, lastRunId: run.id, lastStatus: run.status } : t));
  saveTasks(tasks);
  active = null;
  liveScreen = null;
  pruneRuns();
  changed();
  void processQueue();
}

/** Keeps the newest `keepRuns` finished runs. */
function pruneRuns(): void {
  const finished = [...runs.values()]
    .filter(r => r.status !== 'queued' && r.status !== 'running')
    .sort((a, b) => b.queuedAt.localeCompare(a.queuedAt));
  for (const run of finished.slice(settings.keepRuns)) {
    deleteRun(run.id);
    runs.delete(run.id);
  }
}

// --- Schedules -----------------------------------------------------------------------------------------------------

/** Every 15 seconds: a task whose time has come is queued, and its next time is worked out. */
function tick(): void {
  const now = new Date();
  let dirty = false;
  tasks = tasks.map(task => {
    if (!task.enabled || !task.nextRunAt || new Date(task.nextRunAt) > now) return task;
    const waiting = queue.some(id => runs.get(id)?.taskId === task.id) || active?.run.taskId === task.id;
    if (!waiting) enqueue(task, 'schedule');
    dirty = true;
    return { ...task, nextRunAt: nextRun(task.schedule, now)?.toISOString() ?? null };
  });
  if (dirty) {
    saveTasks(tasks);
    changed();
  }
}

// --- HTTP ----------------------------------------------------------------------------------------------------------

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function body<T>(req: IncomingMessage): Promise<T> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, 'Too large');
    chunks.push(chunk as Buffer);
  }
  try {
    return (chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) as T;
  } catch {
    throw new HttpError(400, 'Not JSON');
  }
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

function serveFile(res: ServerResponse, root: string, name: string): void {
  const path = resolve(root, name);
  if (!path.startsWith(root + sep) || !existsSync(path)) return json(res, 404, { error: 'Not found' });
  let content: Buffer | string = readFileSync(path);
  if (name === 'index.html') content = content.toString('utf8').replace('__NB_TOKEN__', TOKEN);
  res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(content);
}

function defaultPrompt(): string {
  let vision = false;
  try {
    if (settings.provider.model) {
      vision = resolveProfile({
        kind: settings.provider.kind,
        modelName: settings.provider.model,
        baseUrl: settings.provider.baseUrl || undefined,
      }).vision;
    }
  } catch {
    vision = false;
  }
  return agentSystemPrompt({ tools: toolNames(vision) });
}

function updateSettings(input: Partial<DesktopSettings> & { provider?: Record<string, unknown>; clearKey?: boolean }) {
  const next: DesktopSettings = { ...settings, provider: { ...settings.provider } };
  if (input.provider) {
    const p = input.provider;
    if (typeof p.kind === 'string') next.provider.kind = p.kind as DesktopSettings['provider']['kind'];
    if (typeof p.model === 'string') next.provider.model = p.model.trim();
    if (typeof p.baseUrl === 'string') next.provider.baseUrl = p.baseUrl.trim();
    // A key is only replaced when a new one is typed; the page never has the saved one.
    if (typeof p.apiKey === 'string' && p.apiKey.trim()) next.provider.apiKey = p.apiKey.trim();
  }
  if (input.clearKey) delete next.provider.apiKey;
  if (typeof input.reasoning === 'string') next.reasoning = input.reasoning;
  if (typeof input.instructions === 'string') next.instructions = input.instructions;
  if (input.promptMode === 'default' || input.promptMode === 'custom') next.promptMode = input.promptMode;
  if (typeof input.customPrompt === 'string') next.customPrompt = input.customPrompt;
  if (typeof input.headless === 'boolean') next.headless = input.headless;
  if (typeof input.chromePath === 'string') next.chromePath = input.chromePath.trim();
  if (typeof input.actionDelay === 'number' && Number.isFinite(input.actionDelay)) {
    next.actionDelay = Math.min(60, Math.max(0, Math.round(input.actionDelay * 10) / 10));
  }
  if (typeof input.turnCap === 'number') next.turnCap = Math.min(500, Math.max(1, Math.round(input.turnCap)));
  if (typeof input.keepRuns === 'number') next.keepRuns = Math.min(5000, Math.max(10, Math.round(input.keepRuns)));
  settings = next;
  saveSettings(settings);
}

// --- The assistant -------------------------------------------------------------------------------------------------

function stopTask(id: string): void {
  for (const runId of [...queue]) {
    const run = loadRun(runId);
    if (run?.taskId === id) unqueue(run);
  }
  if (active?.run.taskId === id) active.abort.abort();
  changed();
}

function taskById(id: string): Task {
  const task = tasks.find(t => t.id === id);
  if (!task) throw new Error('No such task');
  return task;
}

/** The chat that knows the tasks, the log and the prompt, and changes them through the same rules as the page. */
const assistant = createAssistant({
  device: 'this computer',
  model: async () => (await resolveDesktopModel(settings)).chat,
  settings: () => settings,
  tasks: () => tasks,
  runs: () => stateSnapshot().runs,
  loadRun: id => (active?.run.id === id ? active.run : loadRun(id)),
  activeRunId: () => active?.run.id ?? null,
  waitingFor: () => attention?.message ?? null,
  defaultPrompt,
  createTask: input => {
    const task = validTask(input as Partial<Task>);
    tasks = [...tasks, task];
    saveTasks(tasks);
    changed();
    return task;
  },
  updateTask: (id, input) => {
    const task = validTask(input as Partial<Task>, taskById(id));
    tasks = tasks.map(t => (t.id === id ? task : t));
    saveTasks(tasks);
    changed();
    return task;
  },
  deleteTask: id => {
    taskById(id);
    tasks = tasks.filter(t => t.id !== id);
    saveTasks(tasks);
    changed();
  },
  runTask: id => enqueue(taskById(id), 'manual').map(run => run.id),
  stopTask,
  updateSettings: input => {
    updateSettings(input as Parameters<typeof updateSettings>[0]);
    changed();
  },
  load: () => loadChat<unknown>(),
  save: saveChat,
  changed: view => broadcast('chat', view),
});

async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const parts = url.pathname.split('/').filter(Boolean).slice(1);
  const [what, id, action] = parts;
  const method = req.method ?? 'GET';

  if (what === 'events' && method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`event: state\ndata: ${JSON.stringify(stateSnapshot())}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
    return;
  }
  if (what === 'state' && method === 'GET') return json(res, 200, stateSnapshot());

  if (what === 'settings' && method === 'PUT') {
    updateSettings(await body(req));
    changed();
    return json(res, 200, publicSettings(settings));
  }
  if (what === 'prompt' && id === 'default' && method === 'GET') return json(res, 200, { text: defaultPrompt() });

  // The model picker: the provider as the form shows it, saved or not. A key typed in the form is used; otherwise the
  // saved one, when it is for the same kind of provider.
  if (what === 'models' && method === 'POST') {
    const input = await body<{ kind?: ProviderKind; baseUrl?: string; apiKey?: string; model?: string }>(req);
    if (!input.kind) throw new HttpError(400, 'Choose a provider.');
    const apiKey =
      input.apiKey?.trim() || (input.kind === settings.provider.kind ? settings.provider.apiKey : undefined);
    const provider = { kind: input.kind, baseUrl: input.baseUrl?.trim() || undefined, apiKey };
    if (!id) {
      try {
        return json(res, 200, { models: await providerModels(provider) });
      } catch (error) {
        throw new HttpError(502, error instanceof Error ? error.message : String(error));
      }
    }
    if (id === 'test') {
      if (!input.model?.trim()) throw new HttpError(400, 'Choose a model first.');
      return json(res, 200, await testModel({ ...provider, model: input.model.trim() }));
    }
  }

  if (what === 'tasks') {
    if (!id && method === 'POST') {
      const task = validTask(await body<Partial<Task>>(req));
      tasks = [...tasks, task];
      saveTasks(tasks);
      changed();
      return json(res, 201, task);
    }
    const existing = tasks.find(t => t.id === id);
    if (!existing) throw new HttpError(404, 'No such task');
    if (!action && method === 'PUT') {
      const task = validTask(await body<Partial<Task>>(req), existing);
      tasks = tasks.map(t => (t.id === id ? task : t));
      saveTasks(tasks);
      changed();
      return json(res, 200, task);
    }
    if (!action && method === 'DELETE') {
      tasks = tasks.filter(t => t.id !== id);
      saveTasks(tasks);
      changed();
      return json(res, 200, { ok: true });
    }
    if (action === 'run' && method === 'POST') return json(res, 202, { runs: enqueue(existing, 'manual').map(listItem) });
    // Stops the task everywhere: its sites still waiting are taken out of the queue, and the one running is stopped.
    if (action === 'stop' && method === 'POST') {
      for (const runId of [...queue]) {
        const run = loadRun(runId);
        if (run?.taskId === id) unqueue(run);
      }
      if (active?.run.taskId === id) active.abort.abort();
      changed();
      return json(res, 200, { ok: true });
    }
  }

  if (what === 'runs') {
    if (!id && method === 'DELETE') {
      // Clears the history; a queued or running task stays.
      for (const run of [...runs.values()]) {
        if (run.status === 'queued' || run.status === 'running') continue;
        deleteRun(run.id);
        runs.delete(run.id);
      }
      changed();
      return json(res, 200, { ok: true });
    }
    const run = id ? (active?.run.id === id ? active.run : loadRun(id)) : null;
    if (!run) throw new HttpError(404, 'No such run');
    if (!action && method === 'GET') return json(res, 200, run);
    // The live view: a picture of the page the agent is on now. Nothing once the run has ended.
    if (action === 'screen' && method === 'GET') {
      const shot = active?.run.id === id && liveScreen ? await liveScreen() : null;
      return json(res, 200, shot ?? { image: null });
    }
    if (action === 'stop' && method === 'POST') {
      if (active?.run.id === id) active.abort.abort();
      else if (queue.includes(run.id)) {
        unqueue(run);
        changed();
      }
      return json(res, 200, { ok: true });
    }
    if (!action && method === 'DELETE') {
      if (run.status === 'running' || run.status === 'queued') throw new HttpError(409, 'Stop the run first.');
      deleteRun(run.id);
      runs.delete(run.id);
      changed();
      return json(res, 200, { ok: true });
    }
  }

  if (what === 'chat') {
    if (!id && method === 'GET') return json(res, 200, assistant.view());
    if (id === 'prompt' && method === 'GET') return json(res, 200, assistant.prompt());
    if (!id && method === 'POST') {
      const { text } = await body<{ text?: string }>(req);
      try {
        return json(res, 202, assistant.send(text));
      } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : String(error));
      }
    }
    if (id === 'stop' && method === 'POST') {
      assistant.stop();
      return json(res, 200, { ok: true });
    }
    try {
      if (id === 'new' && method === 'POST') return json(res, 200, assistant.newChat());
      if (id === 'open' && method === 'POST') return json(res, 200, assistant.open((await body<{ id?: string }>(req)).id));
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
    if (id && method === 'DELETE') return json(res, 200, assistant.remove(id));
  }

  // The person's answer to the card: Continue (with a typed answer for a question) or Cancel.
  if (what === 'attention' && id && method === 'POST') {
    if (!attention || attention.id !== id) throw new HttpError(409, 'The task is no longer waiting for this.');
    const input = await body<{ answer?: string; data?: string }>(req);
    attention.resolve(
      input.answer === 'continue'
        ? { outcome: 'continue', ...(typeof input.data === 'string' ? { data: input.data.slice(0, 2_000) } : {}) }
        : { outcome: 'cancel' },
    );
    return json(res, 200, { ok: true });
  }

  if (what === 'signin') {
    if (!id && method === 'POST') {
      if (active) throw new HttpError(409, 'A task is running. Sign in when it has finished.');
      if (signIn) throw new HttpError(409, 'The sign-in window is already open.');
      // `blank` opens the agent's browser with no site, for the user to go anywhere and sign in to anything.
      const { url, blank } = await body<{ url?: string; blank?: boolean }>(req);
      let site = '';
      if (!blank) {
        try {
          site = parseSites(url ?? '')[0];
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
        if (!site) throw new HttpError(400, 'Give the address of the site to sign in to.');
      }
      const window = await openSignIn(settings, site);
      signIn = window;
      // Closing Chrome by hand ends the sign-in: Chrome saves the login as it exits, and waiting tasks may start.
      void window.closed.then(() => signInEnded(window, site));
      changed();
      return json(res, 200, { ok: true });
    }
    if (id === 'close' && method === 'POST') {
      await signIn?.close();
      return json(res, 200, { ok: true });
    }
  }

  throw new HttpError(404, 'Not found');
}

const server = createServer((req, res) => {
  void (async () => {
    // Only this computer's own addresses: a page on another site that points a name at 127.0.0.1 is refused.
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return json(res, 403, { error: 'Forbidden' });
    const url = new URL(req.url ?? '/', `http://${host}`);
    if (url.pathname.startsWith('/api/')) {
      // Every API call carries the start's secret, which only the page this server served has.
      const token = req.headers['x-nb-token'] ?? url.searchParams.get('token');
      if (token !== TOKEN) return json(res, 401, { error: 'Reload the page.' });
      return api(req, res, url);
    }
    if (url.pathname.startsWith('/brand/')) return serveFile(res, BRAND_DIR, url.pathname.slice('/brand/'.length));
    if (url.pathname === '/' || url.pathname === '/index.html') return serveFile(res, UI_DIR, 'index.html');
    return serveFile(res, UI_DIR, url.pathname.slice(1));
  })().catch(error => {
    const status = error instanceof HttpError ? error.status : 400;
    if (!res.headersSent) json(res, status, { error: error instanceof Error ? error.message : String(error) });
  });
});

const address = `http://127.0.0.1:${PORT}`;
const openPage = () => {
  const command =
    process.platform === 'win32' ? `start "" "${address}"` : process.platform === 'darwin' ? `open ${address}` : `xdg-open ${address}`;
  exec(command);
};

server.once('error', (error: NodeJS.ErrnoException) => {
  // Already running (a second click on the shortcut): just open the page.
  if (error.code === 'EADDRINUSE') {
    console.log(`The dashboard is already running at ${address}`);
    if (process.argv.includes('--open')) openPage();
    setTimeout(() => process.exit(0), 500);
    return;
  }
  throw error;
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`TaskON dashboard: ${address}`);
  if (process.argv.includes('--open')) openPage();
  tick();
  setInterval(tick, 15_000);
});

// Closing the app stops the running task and Chrome with it.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    active?.abort.abort();
    void signIn?.close();
    setTimeout(() => process.exit(0), 1_500);
  });
}
