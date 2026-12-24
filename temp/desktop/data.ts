// The dashboard's data, kept as JSON files in the data folder: settings, tasks, and one file per run with its log.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ProviderKind, ReasoningEffort } from '@src/llm';
import { DATA_DIR } from './shims';

export interface DesktopSettings {
  provider: { kind: ProviderKind; model: string; baseUrl?: string; apiKey?: string };
  reasoning: ReasoningEffort;
  /** Who the agent works for and the details it fills in; sent with every task. */
  instructions: string;
  /** 'default' uses the built-in prompt; 'custom' sends `customPrompt` in its place. */
  promptMode: 'default' | 'custom';
  customPrompt: string;
  /** false runs tasks in a visible Chrome window. */
  headless: boolean;
  /** Chrome or Edge to run; empty finds one. */
  chromePath: string;
  turnCap: number;
  /** Seconds the agent waits before each action on a page; 0 is no pause. */
  actionDelay: number;
  /** The newest this many runs are kept. */
  keepRuns: number;
  /** The sites the user signed in to through the sign-in window, newest first: a record, not proof the login lasts. */
  signIns: Array<{ site: string; at: string }>;
}

export const DEFAULT_SETTINGS: DesktopSettings = {
  provider: { kind: 'anthropic', model: '' },
  reasoning: 'medium',
  instructions: '',
  promptMode: 'default',
  customPrompt: '',
  headless: true,
  chromePath: '',
  turnCap: 50,
  actionDelay: 0,
  keepRuns: 200,
  signIns: [],
};

export type Schedule =
  | { type: 'manual' }
  | { type: 'once'; at: string }
  | { type: 'interval'; every: number; unit: 'minutes' | 'hours' | 'days' }
  /** At a local time, on the given weekdays (0 is Sunday); no days means every day. */
  | { type: 'daily'; time: string; days: number[] };

/** How freely the agent acts in a task: see temp/desktop/autonomy.ts. */
export type Autonomy = 'ask' | 'normal' | 'free';

export interface Task {
  id: string;
  name: string;
  /**
   * The websites the task runs on: one run per site, with the same instructions, one after another. Empty is one run
   * that starts on a blank page and lets the agent find its way.
   */
  urls: string[];
  /** What the agent should do. */
  instructions: string;
  schedule: Schedule;
  /** Left out in tasks from earlier versions: 'normal'. */
  autonomy?: Autonomy;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunId?: string;
  lastStatus?: RunStatus;
  createdAt: string;
  updatedAt: string;
}

export type RunStatus = 'queued' | 'running' | 'success' | 'partial' | 'failed' | 'stopped';

/** One line of a run's log. */
export type RunStep =
  | { kind: 'turn'; at: string; turn: number }
  | { kind: 'message'; at: string; text: string }
  | {
      kind: 'tool';
      at: string;
      id: string;
      tool: string;
      args: unknown;
      status: 'running' | 'done' | 'failed' | 'skipped' | 'waiting';
      text?: string;
      allowedBy?: string;
    }
  | { kind: 'notice'; at: string; text: string; tone: 'info' | 'warn' | 'error' };

export interface Run {
  id: string;
  taskId: string;
  taskName: string;
  url: string;
  instructions: string;
  autonomy?: Autonomy;
  trigger: 'manual' | 'schedule';
  /** The runs one start of a task made, one per site, share this id. */
  batchId?: string;
  /** This run's place in its batch: site `index` (from 1) of `total`. */
  site?: { index: number; total: number };
  status: RunStatus;
  queuedAt: string;
  startedAt?: string;
  endedAt?: string;
  turns: number;
  usage?: { input: number; output: number };
  summary?: string;
  reason?: string;
  model?: string;
  steps: RunStep[];
}

/** A run without its log, for lists. */
export type RunListItem = Omit<Run, 'steps' | 'instructions'> & { stepCount: number };

const SETTINGS_FILE = resolve(DATA_DIR, 'settings.json');
const TASKS_FILE = resolve(DATA_DIR, 'tasks.json');
const RUNS_DIR = resolve(DATA_DIR, 'runs');

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Written to a temporary file first, so a crash mid-write never leaves half a file. */
function writeJson(path: string, value: unknown): void {
  mkdirSync(resolve(path, '..'), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}

// --- Settings ------------------------------------------------------------------------------------------------------

export function loadSettings(): DesktopSettings {
  if (!existsSync(SETTINGS_FILE)) {
    // The step-1 config file, when there is one, becomes the first settings.
    const old = readJson<Partial<DesktopSettings> | null>(resolve(DATA_DIR, 'config.json'), null);
    if (old) return { ...DEFAULT_SETTINGS, ...old, provider: { ...DEFAULT_SETTINGS.provider, ...old.provider } };
  }
  const stored = readJson<Partial<DesktopSettings>>(SETTINGS_FILE, {});
  return { ...DEFAULT_SETTINGS, ...stored, provider: { ...DEFAULT_SETTINGS.provider, ...stored.provider } };
}

export function saveSettings(settings: DesktopSettings): void {
  writeJson(SETTINGS_FILE, settings);
}

/** Settings as the page sees them: the API key is never sent, only whether one is saved and its last characters. */
export function publicSettings(settings: DesktopSettings) {
  const key = settings.provider.apiKey ?? '';
  const { apiKey: _, ...provider } = settings.provider;
  return { ...settings, provider: { ...provider, hasKey: !!key, keyHint: key ? key.slice(-4) : '' } };
}

// --- Tasks ---------------------------------------------------------------------------------------------------------

export function loadTasks(): Task[] {
  // Tasks saved before site lists had one `url`.
  return readJson<Array<Task & { url?: string }>>(TASKS_FILE, []).map(({ url, ...task }) => ({
    ...task,
    urls: task.urls ?? (url ? [url] : []),
  }));
}

/** The most sites one task can hold. */
export const MAX_SITES = 1000;

/**
 * The sites in what the page sent: a list, or text with one site per line (or separated by commas, spaces or tabs, as
 * a pasted spreadsheet column or a CSV gives them). A bare host such as `example.com` gets https://. Duplicates go.
 */
export function parseSites(input: unknown): string[] {
  const parts = Array.isArray(input) ? input.map(String) : String(input ?? '').split(/[\s,;]+/);
  const sites: string[] = [];
  for (const raw of parts) {
    const text = raw.trim().replace(/^["']|["']$/g, '');
    if (!text) continue;
    const url = /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`“${text}” is not a website address.`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`“${text}” is not a website address: only http:// and https:// can be used.`);
    }
    if (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost') {
      throw new Error(`“${text}” is not a website address.`);
    }
    if (!sites.includes(parsed.href)) sites.push(parsed.href);
  }
  if (sites.length > MAX_SITES) throw new Error(`A task can hold at most ${MAX_SITES} sites.`);
  return sites;
}

export function saveTasks(tasks: Task[]): void {
  writeJson(TASKS_FILE, tasks);
}

const UNIT_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };

/** When a schedule next fires after `from`, or null when it never does again. */
export function nextRun(schedule: Schedule, from: Date): Date | null {
  switch (schedule.type) {
    case 'manual':
      return null;
    case 'once': {
      const at = new Date(schedule.at);
      return Number.isNaN(at.getTime()) || at <= from ? null : at;
    }
    case 'interval': {
      const every = Math.max(1, Math.floor(schedule.every));
      return new Date(from.getTime() + every * UNIT_MS[schedule.unit]);
    }
    case 'daily': {
      const [h, m] = schedule.time.split(':').map(Number);
      if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
      for (let d = 0; d <= 7; d++) {
        const day = new Date(from);
        day.setDate(day.getDate() + d);
        day.setHours(h, m, 0, 0);
        if (day <= from) continue;
        if (schedule.days.length && !schedule.days.includes(day.getDay())) continue;
        return day;
      }
      return null;
    }
  }
}

/** Checks a task the page sent, and fills in what it leaves out. Throws with a message for the page. */
export function validTask(input: Partial<Task> & { url?: string }, existing?: Task): Task {
  const now = new Date();
  const name = String(input.name ?? existing?.name ?? '').trim();
  const instructions = String(input.instructions ?? existing?.instructions ?? '').trim();
  const urls =
    input.urls !== undefined ? parseSites(input.urls) : input.url !== undefined ? parseSites(input.url) : (existing?.urls ?? []);
  if (!name) throw new Error('Give the task a name.');
  if (!instructions) throw new Error('Say what the agent should do.');
  const schedule = (input.schedule ?? existing?.schedule ?? { type: 'manual' }) as Schedule;
  if (!['manual', 'once', 'interval', 'daily'].includes(schedule.type)) throw new Error('Unknown schedule.');
  if (schedule.type === 'interval' && !(schedule.every >= 1)) throw new Error('Repeat at least every 1 unit.');
  if (schedule.type === 'daily' && !/^\d{1,2}:\d{2}$/.test(schedule.time)) throw new Error('Give a time like 09:00.');
  if (schedule.type === 'once' && Number.isNaN(new Date(schedule.at).getTime())) throw new Error('Give a date and time.');
  const enabled = input.enabled ?? existing?.enabled ?? true;
  return {
    id: existing?.id ?? crypto.randomUUID(),
    name,
    urls,
    instructions,
    schedule,
    autonomy: (['ask', 'normal', 'free'] as const).find(a => a === input.autonomy) ?? existing?.autonomy ?? 'normal',
    enabled,
    nextRunAt: enabled ? (nextRun(schedule, now)?.toISOString() ?? null) : null,
    lastRunId: existing?.lastRunId,
    lastStatus: existing?.lastStatus,
    createdAt: existing?.createdAt ?? now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

// --- Runs ----------------------------------------------------------------------------------------------------------

export function saveRun(run: Run): void {
  writeJson(resolve(RUNS_DIR, `${run.id}.json`), run);
}

export function loadRun(id: string): Run | null {
  if (!/^[\w-]+$/.test(id)) return null;
  return readJson<Run | null>(resolve(RUNS_DIR, `${id}.json`), null);
}

export function deleteRun(id: string): void {
  if (!/^[\w-]+$/.test(id)) return;
  rmSync(resolve(RUNS_DIR, `${id}.json`), { force: true });
}

export function listItem(run: Run): RunListItem {
  const { steps, instructions: _, ...rest } = run;
  return { ...rest, stepCount: steps.length };
}

/** Every stored run, newest first. */
export function loadRuns(): Run[] {
  if (!existsSync(RUNS_DIR)) return [];
  const runs: Run[] = [];
  for (const file of readdirSync(RUNS_DIR)) {
    if (!file.endsWith('.json')) continue;
    const run = readJson<Run | null>(resolve(RUNS_DIR, file), null);
    if (run) runs.push(run);
  }
  return runs.sort((a, b) => b.queuedAt.localeCompare(a.queuedAt));
}

// --- The assistant's chat ------------------------------------------------------------------------------------------

const CHAT_FILE = resolve(DATA_DIR, 'chat.json');

export function loadChat<T>(): T[] {
  const stored = readJson<T[]>(CHAT_FILE, []);
  return Array.isArray(stored) ? stored : [];
}

export function saveChat(messages: unknown[]): void {
  writeJson(CHAT_FILE, messages);
}
