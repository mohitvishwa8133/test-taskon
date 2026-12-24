// The dashboard's back end inside the TaskON app: the same API and live updates the desktop server gives, answered in
// the page itself. The shared dashboard page (temp/desktop/ui/app.js) calls fetch('/api/...') and opens an
// EventSource on /api/events; here both are answered by this module, with no server and no network.
import { agentSystemPrompt } from '@src/agent/prompt';
import { resolveProfile } from '@src/llm';
import type { ProviderKind } from '@src/llm';
import type { AgentEvent } from '@src/ui/protocol';
import { providerModels, testModel } from '../../desktop/models';
import { createAssistant } from '../../desktop/assistant';
import { call, inApp, onEvent } from './native';
import { browserScreen } from './host';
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
} from './store';
import type { MobileSettings, Run, RunListItem, RunStep, Task } from './store';
import { resolveMobileModel, runTask, toolNames } from './runner';
import type { AttentionAnswer, AttentionRequest } from './runner';

/** The longest tool result kept in a run's log. */
const STEP_TEXT_CAP = 6_000;

// --- State ---------------------------------------------------------------------------------------------------------

let settings: MobileSettings = loadSettings();
let tasks: Task[] = loadTasks();
const runs = new Map<string, RunListItem>();
const queue: string[] = [];
let active: { run: Run; abort: AbortController; save: () => void } | null = null;
/**
 * Whether the user has chosen TaskON's folder on the phone. Choosing one is required: until then the setup screen
 * covers the app and no task starts. Outside the app (a plain browser) there is no folder to choose.
 */
let storageReady = !inApp;
void call<{ kind?: string }>('storage.info')
  .then(info => {
    storageReady = info.kind === 'folder';
    changed();
    void processQueue();
  })
  .catch(() => undefined);

/** The site being signed in to in the app's browser, while the user does it. */
/** `free` is the browser opened to go anywhere (Open browser): no one site goes on the list of sign-ins. */
let signIn: { url: string; free?: boolean } | null = null;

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

/** Asks the person in the app; the answer, a timeout or Stop ends the wait. Each is written to the run's log. */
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
        void browserScreen.show('TaskON is working here');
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
      // The dashboard shows the card; the browser's bar says so too, for someone already looking at the page.
      void browserScreen.hide();
      changed();
    });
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

// --- Live updates --------------------------------------------------------------------------------------------------

/** The dashboard's EventSource on /api/events, answered here. */
class LocalEventSource extends EventTarget {
  readonly url: string;
  readyState = 1;
  onerror: ((event: Event) => void) | null = null;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(url: string | URL) {
    super();
    this.url = String(url);
    clients.add(this);
    setTimeout(() => this.dispatchEvent(new MessageEvent('state', { data: JSON.stringify(stateSnapshot()) })), 0);
  }

  close(): void {
    this.readyState = 2;
    clients.delete(this);
  }
}

const clients = new Set<LocalEventSource>();

function broadcast(type: string, data: unknown): void {
  const text = JSON.stringify(data);
  for (const client of clients) client.dispatchEvent(new MessageEvent(type, { data: text }));
}

function stateSnapshot() {
  return {
    settings: publicSettings(settings),
    tasks,
    runs: [...runs.values()].sort(
      (a, b) => b.queuedAt.localeCompare(a.queuedAt) || (a.site?.index ?? 0) - (b.site?.index ?? 0),
    ),
    activeRunId: active?.run.id ?? null,
    attention: attentionView(),
    queue: [...queue],
    signIn: !!signIn,
    storageReady,
  };
}

function changed(): void {
  broadcast('state', stateSnapshot());
}

// --- Running tasks -------------------------------------------------------------------------------------------------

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

function unqueue(run: Run): void {
  const at = queue.indexOf(run.id);
  if (at >= 0) queue.splice(at, 1);
  run.status = 'stopped';
  run.endedAt = new Date().toISOString();
  saveRun(run);
  runs.set(run.id, listItem(run));
}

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
  // One run at a time, none while the user signs in to a site in the app's browser, and none before TaskON's folder
  // is chosen.
  if (active || signIn || !storageReady || !queue.length) return;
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
      { settings, signal: abort.signal, onEvent: recorder(run, save), attend: attendFor(run, save) },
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
  if (attention?.runId === run.id) attention = null;
  saveRun(run);
  runs.set(run.id, listItem(run));
  tasks = tasks.map(t => (t.id === run.taskId ? { ...t, lastRunId: run.id, lastStatus: run.status } : t));
  saveTasks(tasks);
  active = null;
  pruneRuns();
  changed();
  void processQueue();
}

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

/** Every 15 seconds while the app is open: a task whose time has come is queued. */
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

// --- Sign-in -------------------------------------------------------------------------------------------------------

/** The user tapped Done in the browser: the site goes on the list of sign-ins, and waiting tasks may start. */
onEvent('signin.done', () => {
  if (!signIn) return;
  if (signIn.free) {
    signIn = null;
    changed();
    void processQueue();
    return;
  }
  let site = signIn.url;
  try {
    site = new URL(signIn.url).hostname.replace(/^(www|accounts|login)\./, '');
  } catch {
    // Kept as it was given.
  }
  signIn = null;
  settings = {
    ...settings,
    signIns: [{ site, at: new Date().toISOString() }, ...settings.signIns.filter(s => s.site !== site)].slice(0, 50),
  };
  saveSettings(settings);
  changed();
  void processQueue();
});

// --- The API -------------------------------------------------------------------------------------------------------

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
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

function updateSettings(
  input: Omit<Partial<MobileSettings>, 'provider'> & { provider?: Record<string, unknown>; clearKey?: boolean },
) {
  const next: MobileSettings = { ...settings, provider: { ...settings.provider } };
  if (input.provider) {
    const p = input.provider;
    if (typeof p.kind === 'string') next.provider.kind = p.kind as MobileSettings['provider']['kind'];
    if (typeof p.model === 'string') next.provider.model = p.model.trim();
    if (typeof p.baseUrl === 'string') next.provider.baseUrl = p.baseUrl.trim();
    if (typeof p.apiKey === 'string' && p.apiKey.trim()) next.provider.apiKey = p.apiKey.trim();
  }
  if (input.clearKey) delete next.provider.apiKey;
  if (typeof input.reasoning === 'string') next.reasoning = input.reasoning;
  if (typeof input.instructions === 'string') next.instructions = input.instructions;
  if (input.promptMode === 'default' || input.promptMode === 'custom') next.promptMode = input.promptMode;
  if (typeof input.customPrompt === 'string') next.customPrompt = input.customPrompt;
  if (typeof input.headless === 'boolean') next.headless = input.headless;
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
  device: 'this phone',
  model: async () => (await resolveMobileModel(settings)).chat,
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

type Body = Record<string, unknown>;

async function api(method: string, url: URL, body: Body): Promise<{ status: number; body: unknown }> {
  const ok = (value: unknown, status = 200) => ({ status, body: value });
  const [what, id, action] = url.pathname.split('/').filter(Boolean).slice(1);

  if (what === 'state' && method === 'GET') return ok(stateSnapshot());

  if (what === 'settings' && method === 'PUT') {
    updateSettings(body as Parameters<typeof updateSettings>[0]);
    changed();
    return ok(publicSettings(settings));
  }
  if (what === 'prompt' && id === 'default' && method === 'GET') return ok({ text: defaultPrompt() });

  if (what === 'models' && method === 'POST') {
    const input = body as { kind?: ProviderKind; baseUrl?: string; apiKey?: string; model?: string };
    if (!input.kind) throw new HttpError(400, 'Choose a provider.');
    const apiKey =
      input.apiKey?.trim() || (input.kind === settings.provider.kind ? settings.provider.apiKey : undefined);
    const provider = { kind: input.kind, baseUrl: input.baseUrl?.trim() || undefined, apiKey };
    // A key typed in the form that works is kept at once, with its provider: on a phone it is easy to load the models
    // and test, then leave without Save changes, and a task would then have no key.
    const keep = () => {
      const typed = input.apiKey?.trim();
      if (!typed) return;
      updateSettings({ provider: { kind: provider.kind, apiKey: typed, baseUrl: input.baseUrl ?? '' } });
      changed();
    };
    if (!id) {
      let models;
      try {
        models = await providerModels(provider);
      } catch (error) {
        throw new HttpError(502, error instanceof Error ? error.message : String(error));
      }
      keep();
      return ok({ models });
    }
    if (id === 'test') {
      if (!input.model?.trim()) throw new HttpError(400, 'Choose a model first.');
      const result = await testModel({ ...provider, model: input.model.trim() });
      if (result.ok) keep();
      return ok(result);
    }
  }

  if (what === 'tasks') {
    if (!id && method === 'POST') {
      const task = validTask(body as Partial<Task>);
      tasks = [...tasks, task];
      saveTasks(tasks);
      changed();
      return ok(task, 201);
    }
    const existing = tasks.find(t => t.id === id);
    if (!existing) throw new HttpError(404, 'No such task');
    if (!action && method === 'PUT') {
      const task = validTask(body as Partial<Task>, existing);
      tasks = tasks.map(t => (t.id === id ? task : t));
      saveTasks(tasks);
      changed();
      return ok(task);
    }
    if (!action && method === 'DELETE') {
      tasks = tasks.filter(t => t.id !== id);
      saveTasks(tasks);
      changed();
      return ok({ ok: true });
    }
    if (action === 'run' && method === 'POST') return ok({ runs: enqueue(existing, 'manual').map(listItem) }, 202);
    if (action === 'stop' && method === 'POST') {
      for (const runId of [...queue]) {
        const run = loadRun(runId);
        if (run?.taskId === id) unqueue(run);
      }
      if (active?.run.taskId === id) active.abort.abort();
      changed();
      return ok({ ok: true });
    }
  }

  if (what === 'runs') {
    if (!id && method === 'DELETE') {
      for (const run of [...runs.values()]) {
        if (run.status === 'queued' || run.status === 'running') continue;
        deleteRun(run.id);
        runs.delete(run.id);
      }
      changed();
      return ok({ ok: true });
    }
    const run = id ? (active?.run.id === id ? active.run : loadRun(id)) : null;
    if (!run) throw new HttpError(404, 'No such run');
    if (!action && method === 'GET') return ok(run);
    if (action === 'stop' && method === 'POST') {
      if (active?.run.id === id) active.abort.abort();
      else if (queue.includes(run.id)) {
        unqueue(run);
        changed();
      }
      return ok({ ok: true });
    }
    if (!action && method === 'DELETE') {
      if (run.status === 'running' || run.status === 'queued') throw new HttpError(409, 'Stop the run first.');
      deleteRun(run.id);
      runs.delete(run.id);
      changed();
      return ok({ ok: true });
    }
  }

  if (what === 'chat') {
    if (!id && method === 'GET') return ok(assistant.view());
    if (id === 'prompt' && method === 'GET') return ok(assistant.prompt());
    if (!id && method === 'POST') {
      try {
        return ok(assistant.send(body.text), 202);
      } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : String(error));
      }
    }
    if (id === 'stop' && method === 'POST') {
      assistant.stop();
      return ok({ ok: true });
    }
    try {
      if (id === 'new' && method === 'POST') return ok(assistant.newChat());
      if (id === 'open' && method === 'POST') return ok(assistant.open(body.id));
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
    if (id && method === 'DELETE') return ok(assistant.remove(id));
  }

  if (what === 'attention' && id && method === 'POST') {
    if (!attention || attention.id !== id) throw new HttpError(409, 'The task is no longer waiting for this.');
    const input = body as { answer?: string; data?: string };
    attention.resolve(
      input.answer === 'continue'
        ? { outcome: 'continue', ...(typeof input.data === 'string' ? { data: input.data.slice(0, 2_000) } : {}) }
        : { outcome: 'cancel' },
    );
    return ok({ ok: true });
  }

  if (what === 'browser' && id === 'show' && method === 'POST') {
    await browserScreen.show(
      attention ? `TaskON needs you: ${attention.message}` : active ? 'TaskON is working here' : undefined,
    );
    return ok({ ok: true });
  }

  // Where the files are kept: the app's private storage, or a folder chosen with Android's folder picker.
  if (what === 'storage') {
    if (!id && method === 'GET') return ok(await call('storage.info'));
    if (id === 'pick' && method === 'POST') {
      if (active) throw new HttpError(409, 'A task is running. Change the folder when it has finished.');
      const info = await call<{ kind?: string }>('storage.pick');
      // Every file the page keeps in memory is written again, so the new folder has the latest of each.
      saveSettings(settings);
      saveTasks(tasks);
      assistant.persist();
      storageReady = info.kind === 'folder';
      changed();
      void processQueue();
      return ok(info);
    }
  }

  if (what === 'signin') {
    if (!id && method === 'POST') {
      // `blank` is Open browser: the app's browser comes up on top of TaskON and goes nowhere by itself. While a task
      // runs or a sign-in is open, it shows that page as it is; otherwise an empty page, with the address box.
      const free = body.blank === true;
      if (free && (active || signIn)) {
        await browserScreen.show(active ? 'TaskON is working here' : undefined);
        return ok({ ok: true, shown: active ? 'task' : 'signin' });
      }
      if (active) throw new HttpError(409, 'A task is running. Sign in when it has finished.');
      if (signIn) throw new HttpError(409, 'The browser is already open for a sign-in.');
      let site = '';
      if (!free) {
        try {
          site = parseSites(String(body.url ?? ''))[0];
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
        if (!site) throw new HttpError(400, 'Give the address of the site to sign in to.');
      }
      await call('signin.open', { url: site });
      signIn = { url: site, ...(free ? { free: true } : {}) };
      changed();
      return ok({ ok: true });
    }
    if (id === 'close' && method === 'POST') {
      await call('signin.close').catch(() => undefined);
      return ok({ ok: true });
    }
  }

  throw new HttpError(404, 'Not found');
}

// --- Wiring the page to it -----------------------------------------------------------------------------------------

const realFetch = window.fetch.bind(window);

window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(href, location.href);
  // Only the dashboard's own API is answered here; the model providers and everything else go to the network.
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return realFetch(input, init);
  const method = (init?.method ?? 'GET').toUpperCase();
  let body: Body = {};
  try {
    body = init?.body ? (JSON.parse(String(init.body)) as Body) : {};
  } catch {
    return Response.json({ error: 'Not JSON' }, { status: 400 });
  }
  try {
    const answer = await api(method, url, body);
    return Response.json(answer.body, { status: answer.status });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 400;
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status });
  }
};

(window as unknown as { EventSource: unknown }).EventSource = LocalEventSource;
window.TASKON_MOBILE = true;

tick();
setInterval(tick, 15_000);
