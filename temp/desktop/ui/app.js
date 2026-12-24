// The dashboard page: Overview, Tasks, Task log (runs and their step-by-step logs) and Settings. It talks only to the
// server that served it, with the secret the server put into the page. Everything shown from a run's log is page text
// or model text, so it is always escaped before it reaches the page.
'use strict';

const TOKEN = window.NB_TOKEN;
/** The TaskON Android app runs this same page, with the tasks run by the phone's own browser. */
const MOBILE = !!window.TASKON_MOBILE;
const DEVICE = MOBILE ? 'this phone' : 'this computer';
/** Phone-width screens get stacked, collapsible layouts in place of wide tables and side-by-side columns. */
const narrowScreen = window.matchMedia('(max-width: 720px)');
/** Which collapsible sections the user opened or closed, kept across redraws. */
const openSections = new Map();

/** A collapsible card section; `key` remembers whether the user left it open. */
function fold(key, title, body, { open = true, meta = '' } = {}) {
  const isOpen = openSections.get(key) ?? open;
  return `<details class="card fold" data-fold="${esc(key)}" ${isOpen ? 'open' : ''}>
    <summary class="card-head"><h2>${esc(title)}</h2>${meta}</summary>${body}</details>`;
}
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const esc = value =>
  String(value ?? '').replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

async function api(method, path, body) {
  const response = await fetch(`/api${path}`, {
    method,
    headers: { 'x-nb-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `The request failed (${response.status}).`);
  return data;
}

let toastTimer;
function toast(text, error = false) {
  const el = $('#toast');
  el.textContent = text;
  el.className = `toast shown${error ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = 'toast'), error ? 5000 : 2600);
}

// --- Formatting -------------------------------------------------------------------------------------------------

const STATUS_LABELS = {
  queued: 'Queued',
  running: 'Running',
  success: 'Success',
  partial: 'Partly done',
  failed: 'Failed',
  stopped: 'Stopped',
};

function badge(status) {
  return `<span class="badge ${esc(status)}">${esc(STATUS_LABELS[status] ?? status)}</span>`;
}

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function fmtTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (sameDay(date, now)) return `Today ${time}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return `Yesterday ${time}`;
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (sameDay(date, tomorrow)) return `Tomorrow ${time}`;
  return `${date.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
}

function fmtIn(iso) {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 60_000) return 'due now';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} days`;
}

function fmtDuration(start, end) {
  if (!start) return '—';
  const seconds = Math.max(0, Math.round(((end ? new Date(end) : new Date()) - new Date(start)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function scheduleText(schedule) {
  switch (schedule?.type) {
    case 'once':
      return `Once · ${fmtTime(schedule.at)}`;
    case 'interval':
      return `Every ${schedule.every} ${schedule.every === 1 ? schedule.unit.replace(/s$/, '') : schedule.unit}`;
    case 'daily': {
      const days = schedule.days?.length
        ? [...schedule.days]
            .sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
            .map(d => DAY_NAMES[d])
            .join(', ')
        : 'Daily';
      return `${days} at ${schedule.time}`;
    }
    default:
      return 'Manual';
  }
}

/** "3 sites", or the one site's host, or "No site". */
function sitesLabel(urls) {
  if (!urls?.length) return 'No site';
  if (urls.length === 1) return hostOf(urls[0]);
  return `${urls.length} sites`;
}

/** Where one run worked: "Site 3 of 12 · example.com". */
function runPlace(run) {
  const host = hostOf(run.url);
  if (run.site) return `Site ${run.site.index} of ${run.site.total}${host ? ` · ${host}` : ''}`;
  return host;
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

// What each tool call did, in plain words.
const TOOL_LABELS = {
  snapshot: 'Looked at the page',
  find: 'Searched the page',
  read: 'Read the page',
  screenshot: 'Took a screenshot',
  click: 'Clicked',
  set: 'Filled in',
  fill_form: 'Filled in a form',
  type: 'Typed',
  press: 'Pressed',
  hover: 'Hovered over',
  scroll: 'Scrolled',
  wait: 'Waited',
  navigate: 'Went to',
  tabs: 'Tabs',
  handle_dialog: 'Answered a dialog',
  ask_user: 'Needed a person',
  done: 'Finished',
};

const TOOL_ICONS = {
  snapshot: '◎',
  find: '⌕',
  read: '¶',
  screenshot: '▣',
  click: '➚',
  set: '✎',
  fill_form: '✎',
  type: '⌨',
  press: '⌨',
  hover: '➚',
  scroll: '↕',
  wait: '⏱',
  navigate: '→',
  tabs: '❐',
  handle_dialog: '!',
  ask_user: '?',
  done: '✓',
};

function targetOf(args) {
  if (!args || typeof args !== 'object') return '';
  const parts = [];
  const t = args.target;
  if (t && typeof t === 'object') {
    if (t.ref) parts.push(t.ref);
    else if (t.role) parts.push(`${t.role}${t.name ? ` “${t.name}”` : ''}`);
  }
  if (typeof args.url === 'string') parts.push(args.url);
  if (typeof args.action === 'string' && !t) parts.push(args.action);
  if ('value' in args) parts.push(`→ “${String(args.value)}”`);
  if (typeof args.text === 'string') parts.push(`“${args.text}”`);
  if (typeof args.keys === 'string') parts.push(args.keys);
  if (Array.isArray(args.fields)) parts.push(`${args.fields.length} fields`);
  if (typeof args.query === 'string') parts.push(`“${args.query}”`);
  if (typeof args.outcome === 'string') parts.push(args.outcome);
  return parts.join(' ');
}

// --- State ------------------------------------------------------------------------------------------------------

let state = null;
let route = { view: 'overview' };
/** The run shown on the run page, with its full log. */
let openRun = null;
/** The latest tool step of each running run, for the live line on the Overview. */
const latestStep = new Map();
let runFilters = { task: '', status: '' };
/** The built-in prompt, fetched when Settings opens. */
let builtInPrompt = '';
/** The assistant's chat: its messages, whether a reply is on its way, and the reply as it is written. */
let chat = { id: null, chats: [], messages: [], busy: false, pending: null };

function connect() {
  const events = new EventSource(`/api/events?token=${encodeURIComponent(TOKEN)}`);
  events.addEventListener('state', event => {
    const previous = state;
    state = JSON.parse(event.data);
    onState(previous);
  });
  events.addEventListener('step', event => onStep(JSON.parse(event.data)));
  events.addEventListener('chat', event => {
    chat = JSON.parse(event.data);
    if (route.view === 'chat') renderChatLog();
    else if (route.view === 'chatHistory') renderChatHistoryList();
  });
  events.onerror = () => {
    $('#agent-status').innerHTML =
      '<strong>Not connected</strong>The dashboard app is not running. Start it again, then reload this page.';
  };
}

function onState(previous) {
  renderStatus();
  renderStorageGate();
  // The first state: draw the page the address asks for.
  if (!previous) return void navigate();
  if (['overview', 'tasks', 'runs'].includes(route.view)) render();
  else if (route.view === 'run' && openRun) {
    const item = state.runs.find(r => r.id === openRun.id);
    if (item && item.status !== openRun.status) {
      // The run started or finished: fetch it again for its summary and final log.
      void loadRun(openRun.id);
    }
  } else if (route.view === 'settings') {
    renderSignIn();
  }
}

function onStep({ runId, index, step }) {
  if (step.kind === 'tool') latestStep.set(runId, step);
  if (route.view === 'overview') {
    const live = $('#live-step');
    if (live && state.activeRunId === runId && step.kind === 'tool') live.innerHTML = liveLine(step);
  }
  if (route.view === 'run' && openRun?.id === runId) {
    const existing = $(`[data-step="${index}"]`);
    openRun.steps[index] = step;
    if (existing) {
      const open = $('details', existing)?.open;
      existing.outerHTML = stepHtml(step, index);
      if (open) $('details', $(`[data-step="${index}"]`)).open = true;
    } else {
      $('#timeline')?.insertAdjacentHTML('beforeend', stepHtml(step, index));
      $('#timeline-empty')?.remove();
    }
  }
}

/** The "Needs you" card, above every page while the running task waits for the person. */
function renderAttention() {
  const slot = $('#attention');
  const a = state?.attention;
  if (!a) {
    slot.innerHTML = '';
    slot.dataset.id = '';
    return;
  }
  // Drawn once per request, so a half-typed answer is not wiped by the next update.
  if (slot.dataset.id === a.id) return;
  slot.dataset.id = a.id;
  const run = state.runs.find(r => r.id === a.runId);
  slot.innerHTML = `<section class="attention" role="alertdialog" aria-labelledby="attention-title">
    <div class="attention-icon" aria-hidden="true">!</div>
    <div class="attention-body">
      <h2 id="attention-title">Needs you · ${esc(a.taskName)}${run && runPlace(run) ? ` <span class="place">${esc(runPlace(run))}</span>` : ''}</h2>
      <p>${esc(a.message)}</p>
      ${
        a.kind === 'input'
          ? '<input id="attention-input" placeholder="Your answer" aria-label="Your answer" />'
          : a.kind === 'approve'
            ? '<p class="hint">This task asks you first. The agent waits up to 15 minutes; with no answer it does not do this.</p>'
          : MOBILE
            ? '<p class="hint">Tap Show browser, do the step there, tap Back to TaskON, then press Continue. The task waits up to 15 minutes.</p>'
            : '<p class="hint">Do it in the Chrome window the task opened, then press Continue. The task waits up to 15 minutes.</p>'
      }
    </div>
    <div class="attention-actions">
      ${MOBILE ? '<button class="btn" data-action="show-browser">Show browser</button>' : ''}
      <button class="btn primary" data-action="attention-continue" data-id="${esc(a.id)}">${a.kind === 'approve' ? 'Allow' : 'Continue'}</button>
      <button class="btn" data-action="attention-cancel" data-id="${esc(a.id)}">${a.kind === 'approve' ? 'Don’t allow' : 'Cancel'}</button>
    </div>
  </section>`;
}

function renderStatus() {
  const el = $('#agent-status');
  if (!state) return;
  renderAttention();
  // The tab's title says so too, for a dashboard in a background tab.
  document.title = state.attention ? '(!) Needs you · TaskON' : 'TaskON';
  const running = state.activeRunId && state.runs.find(r => r.id === state.activeRunId);
  if (state.attention) {
    el.innerHTML = `<strong>Needs you</strong>${esc(state.attention.taskName)} is waiting for you.`;
  } else if (running) {
    el.innerHTML = `<strong>Working</strong>${esc(running.taskName)}<br />${
      MOBILE
        ? `<a href="#" data-action="show-browser">Watch live</a> · <a href="#/runs/${esc(running.id)}">Steps</a>`
        : `<a href="#/runs/${esc(running.id)}">Watch live</a>`
    }${state.queue.length ? ` · ${state.queue.length} waiting` : ''}`;
  } else if (state.signIn) {
    el.innerHTML = MOBILE
      ? '<strong>Signing in</strong>Tasks wait until you tap Done in the browser.'
      : '<strong>Browser open</strong>Tasks wait until you close that Chrome window.';
  } else {
    const next = upcoming()[0];
    el.innerHTML = `<strong>Idle</strong>${next ? `Next: ${esc(next.name)} ${esc(fmtIn(next.nextRunAt))}` : 'No task scheduled'}`;
  }
}

function upcoming() {
  return state.tasks
    .filter(t => t.enabled && t.nextRunAt)
    .sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt));
}

// --- Routing ----------------------------------------------------------------------------------------------------

function parseRoute() {
  const [view, id] = location.hash.replace(/^#\/?/, '').split('/');
  if (view === 'runs' && id) return { view: 'run', id };
  if (view === 'chat' && id === 'history') return { view: 'chatHistory' };
  if (view === 'chat' && id === 'prompt') return { view: 'chatPrompt' };
  if (['overview', 'tasks', 'runs', 'chat', 'settings'].includes(view)) return { view };
  return { view: 'overview' };
}

function setHeader(title, subtitle, actions = '') {
  $('#page-title').textContent = title;
  $('#page-subtitle').textContent = subtitle;
  $('#page-actions').innerHTML = actions;
  // The tab always shows the app name.
  document.title = state?.attention ? '(!) Needs you · TaskON' : 'TaskON';
}

function render() {
  if (!state) return;
  const nav = route.view === 'run' ? 'runs' : route.view;
  $$('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === nav));
  if (route.view === 'overview') renderOverview();
  else if (route.view === 'tasks') renderTasks();
  else if (route.view === 'runs') renderRuns();
}

async function navigate() {
  route = parseRoute();
  openRun = null;
  // Until the server's first state arrives there is nothing to draw; onState calls this again then.
  if (!state) return;
  render();
  if (route.view === 'run') {
    $$('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === 'runs'));
    setHeader('Task log', '');
    $('#view').innerHTML = '<div class="card"><div class="empty">Loading…</div></div>';
    await loadRun(route.id);
  } else if (route.view === 'settings') {
    $$('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === 'settings'));
    await renderSettings();
  } else if (route.view === 'chat') {
    await renderChat();
  } else if (route.view === 'chatHistory') {
    await renderChatHistory();
  } else if (route.view === 'chatPrompt') {
    await renderChatPrompt();
  }
}

// --- Assistant --------------------------------------------------------------------------------------------------

const CHAT_STARTERS = [
  'What tasks do I have, and when does each run next?',
  'Why did my last run fail?',
  'Create a task that checks a website every day at 9:00',
  'What does the agent’s prompt tell it to do?',
];

/** The assistant's text: escaped, with **bold**, `code` and "- " lists shown as such. */
function chatText(text) {
  return esc(text)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/^#{1,4}\s+(.+)$/gm, '<strong>$1</strong>')
    .replace(/^\s*[-*]\s+/gm, '• ');
}

function chatMessageHtml(message) {
  const actions = (message.actions ?? [])
    .map(a =>
      a.href
        ? `<a class="chat-action" href="${esc(a.href)}">${esc(a.label)} ›</a>`
        : `<span class="chat-action">${esc(a.label)}</span>`,
    )
    .join('');
  return `<div class="chat-msg ${message.role}${message.error ? ' error' : ''}">
    <div class="chat-bubble">${message.role === 'assistant' ? chatText(message.text) : esc(message.text)}</div>
    ${actions ? `<div class="chat-actions">${actions}</div>` : ''}
    <div class="chat-time">${message.error ? 'Could not answer · ' : ''}${fmtTime(message.at)}</div>
  </div>`;
}

function renderChatLog() {
  const log = $('#chat-log');
  if (!log) return;
  // The view follows the newest message unless the user scrolled up to read an earlier one.
  const scroller = document.scrollingElement;
  const atEnd = scroller.scrollHeight - scroller.scrollTop - window.innerHeight < 160;
  if (!chat.messages.length && !chat.busy) {
    const noModel = !state.settings.provider.model;
    log.innerHTML = `<div class="chat-empty">
      <strong>Ask TaskON anything, or tell it what to do</strong>
      <p>It knows your tasks, their schedules, the task log, the agent’s prompt and your settings. It can add,
      schedule, change, start and stop tasks for you.</p>
      ${
        noModel
          ? '<p class="hint">Choose a model first in <a href="#/settings">Settings → Model</a>: the assistant uses the same one as your tasks.</p>'
          : `<div class="chat-starters">${CHAT_STARTERS.map(
              text => `<button type="button" class="btn small" data-action="chat-starter" data-id="${esc(text)}">${esc(text)}</button>`,
            ).join('')}</div>`
      }
    </div>`;
  } else {
    const pending = chat.busy
      ? `<div class="chat-msg assistant pending">
          <div class="chat-bubble">${
            chat.pending?.text ? chatText(chat.pending.text) : `<span class="chat-doing">${esc(chat.pending?.doing ?? 'Thinking')}…</span>`
          }</div>
        </div>`
      : '';
    log.innerHTML = chat.messages.map(chatMessageHtml).join('') + pending;
  }
  const send = $('#chat-send');
  if (send) {
    send.textContent = chat.busy ? 'Stop' : 'Send';
    send.classList.toggle('primary', !chat.busy);
    send.dataset.action = chat.busy ? 'chat-stop' : 'chat-send';
  }
  // New chat has nothing to do in a chat that is still empty.
  const fresh = $('#page-actions [data-action="chat-new"]');
  if (fresh) fresh.hidden = !chat.messages.length;
  const history = $('#chat-history-link');
  if (history) history.textContent = chat.chats.length ? `History (${chat.chats.length})` : 'History';
  if (atEnd) scroller.scrollTop = scroller.scrollHeight;
}

async function renderChat() {
  $$('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === 'chat'));
  setHeader(
    'Assistant',
    'Ask about your tasks and their results, or have it add, schedule and change them.',
    '<a class="btn" href="#/chat/prompt">Prompt</a><a class="btn" id="chat-history-link" href="#/chat/history">History</a><button class="btn" data-action="chat-new" hidden>New chat</button>',
  );
  $('#view').innerHTML = `<div class="chat">
    <div class="chat-log" id="chat-log" aria-live="polite"></div>
    <form class="chat-compose" id="chat-form">
      <textarea id="chat-input" rows="1" maxlength="8000" placeholder="Message TaskON…" aria-label="Message"></textarea>
      <button type="submit" class="btn primary" id="chat-send" data-action="chat-send">Send</button>
    </form>
  </div>`;
  renderChatLog();
  try {
    chat = await api('GET', '/chat');
  } catch (error) {
    toast(error.message, true);
  }
  if (route.view !== 'chat') return;
  renderChatLog();
  document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight;
  if (!narrowScreen.matches) $('#chat-input')?.focus();
}

// The history: every earlier chat, newest first. A chat opens when chosen; each has its own Delete.
function renderChatHistoryList() {
  const el = $('#chat-history');
  if (!el) return;
  el.innerHTML = chat.chats.length
    ? chat.chats
        .map(
          c => `<div class="chat-row${c.id === chat.id ? ' current' : ''}">
            <button type="button" class="chat-row-main" data-action="chat-open" data-id="${esc(c.id)}">
              <strong>${esc(c.title)}</strong>
              <span class="cell-sub">${esc(fmtTime(c.updatedAt))} · ${c.count} message${c.count === 1 ? '' : 's'}${
                c.id === chat.id ? ' · open now' : ''
              }</span>
            </button>
            <button type="button" class="btn small ghost danger" data-action="chat-delete" data-id="${esc(c.id)}" aria-label="Delete the chat ${esc(c.title)}">Delete</button>
          </div>`,
        )
        .join('')
    : '<div class="empty"><strong>No chats yet</strong>Each conversation with the assistant is kept here.</div>';
}

async function renderChatHistory() {
  $$('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === 'chat'));
  setHeader(
    'Chat history',
    'Your earlier conversations with the assistant. Open one to read it or go on with it.',
    '<a class="btn" href="#/chat">Back to chat</a><button class="btn primary" data-action="chat-new">New chat</button>',
  );
  $('#view').innerHTML = '<div class="card"><div class="card-body flush" id="chat-history"></div></div>';
  try {
    chat = await api('GET', '/chat');
  } catch (error) {
    toast(error.message, true);
  }
  if (route.view === 'chatHistory') renderChatHistoryList();
}

// The assistant's own instructions, to read: they are fixed, and are not the browsing agent's prompt.
async function renderChatPrompt() {
  $$('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === 'chat'));
  setHeader(
    'Assistant prompt',
    'What the assistant is told with every message. It is fixed and cannot be edited here.',
    '<a class="btn" href="#/chat">Back to chat</a>',
  );
  $('#view').innerHTML = '<div class="card"><div class="empty">Loading…</div></div>';
  let prompt;
  try {
    prompt = await api('GET', '/chat/prompt');
  } catch (error) {
    return toast(error.message, true);
  }
  if (route.view !== 'chatPrompt') return;
  $('#view').innerHTML = `
    <div class="card"><div class="card-head"><h2>Instructions</h2><span class="meta">read-only</span></div><div class="card-body">
      <p class="hint" style="margin-top:0">The rules come first and stay the same. The lines after them are written fresh for each
      message: the time, your settings, your tasks and the latest runs. The browsing agent that does the tasks has
      its own prompt, in <a href="#/settings">Settings → Agent prompt</a>.</p>
      <textarea class="code" readonly rows="22" aria-label="The assistant's instructions">${esc(prompt.text)}</textarea>
    </div></div>
    <div class="card"><div class="card-head"><h2>What it can do</h2><span class="meta">${prompt.tools.length} tools</span></div><div class="card-body">
      <ul class="tool-list">${prompt.tools
        .map(t => `<li><code>${esc(t.name)}</code><span>${esc(t.description)}</span></li>`)
        .join('')}</ul>
    </div></div>`;
}

async function sendChat(text) {
  const box = $('#chat-input');
  const message = (text ?? box?.value ?? '').trim();
  if (!message || chat.busy) return;
  if (box && text === undefined) {
    box.value = '';
    box.style.height = '';
  }
  try {
    chat = await api('POST', '/chat', { text: message });
    renderChatLog();
    document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight;
  } catch (error) {
    // The message was not taken: it goes back in the box.
    if (box && text === undefined) box.value = message;
    toast(error.message, true);
  }
}

// --- Overview ---------------------------------------------------------------------------------------------------

function liveLine(step) {
  return `<span class="what">${esc(TOOL_LABELS[step.tool] ?? step.tool)}</span> <span class="target">${esc(
    targetOf(step.args),
  )}</span>`;
}

function renderOverview() {
  const { tasks, runs } = state;
  const today = new Date();
  const runsToday = runs.filter(r => sameDay(new Date(r.queuedAt), today));
  const finished = runs.filter(r => !['queued', 'running'].includes(r.status)).slice(0, 20);
  const succeeded = finished.filter(r => r.status === 'success').length;
  const next = upcoming();
  const active = state.activeRunId && runs.find(r => r.id === state.activeRunId);
  setHeader(
    'Overview',
    'Your tasks, what is coming up and what the agent did.',
    '<button class="btn" data-action="browser-open">Open browser</button><button class="btn primary" data-action="new-task">+ New task</button>',
  );

  const stats = `
    <section class="stats">
      <div class="card stat"><div class="label">Tasks</div><div class="value num">${tasks.length}</div>
        <div class="note">${tasks.filter(t => t.enabled && t.nextRunAt).length} scheduled</div></div>
      <div class="card stat"><div class="label">Runs today</div><div class="value num">${runsToday.length}</div>
        <div class="note">${runsToday.filter(r => r.status === 'success').length} succeeded</div></div>
      <div class="card stat"><div class="label">Success rate</div>
        <div class="value num">${finished.length ? `${Math.round((succeeded / finished.length) * 100)}%` : '—'}</div>
        <div class="note">last ${finished.length} runs</div></div>
      <div class="card stat"><div class="label">Next run</div>
        <div class="value" style="font-size:18px;margin-top:8px">${next[0] ? esc(fmtIn(next[0].nextRunAt)) : '—'}</div>
        <div class="note">${next[0] ? esc(next[0].name) : 'Nothing scheduled'}</div></div>
    </section>`;

  const step = active && latestStep.get(active.id);
  const now = active
    ? `<div class="card"><div class="card-head"><h2>Running now</h2>${badge('running')}</div>
        <div class="card-body">
          <div class="cell-title">${esc(active.taskName)}${
            runPlace(active) ? ` <span class="place">${esc(runPlace(active))}</span>` : ''
          }</div>
          <div class="item-title" id="live-step" style="margin-top:6px">${step ? liveLine(step) : '<span class="target">Starting…</span>'}</div>
          <div class="row" style="margin-top:14px">
            ${
              MOBILE
                ? `<button class="btn small primary" data-action="show-browser">Watch live</button>
                   <a class="btn small" href="#/runs/${esc(active.id)}">Steps</a>`
                : `<a class="btn small" href="#/runs/${esc(active.id)}">Watch live</a>`
            }
            <button class="btn small danger" data-action="stop-run" data-id="${esc(active.id)}">Stop</button>
          </div>
        </div></div>`
    : '';

  const recent = runs.slice(0, 8);
  const recentCard = `
    <div class="card"><div class="card-head"><h2>Recent runs</h2><a class="meta" href="#/runs">See all</a></div>
      <div class="card-body flush">${
        recent.length
          ? `<table class="table"><tbody>${recent
              .map(
                r => `<tr class="clickable" data-href="#/runs/${esc(r.id)}">
                  <td><div class="cell-title">${esc(r.taskName)}${
                    runPlace(r) ? ` <span class="place">${esc(runPlace(r))}</span>` : ''
                  }</div><div class="cell-sub">${esc(r.summary || r.reason || '')}</div></td>
                  <td>${badge(r.status)}</td>
                  <td class="num" style="color:var(--muted);white-space:nowrap">${esc(fmtTime(r.startedAt || r.queuedAt))}</td>
                </tr>`,
              )
              .join('')}</tbody></table>`
          : '<div class="empty"><strong>No runs yet</strong>Run a task and its log appears here.</div>'
      }</div></div>`;

  const upcomingCard = `
    <div class="card"><div class="card-head"><h2>Coming up</h2><a class="meta" href="#/tasks">All tasks</a></div>
      <div class="card-body flush">${
        next.length
          ? `<ul class="list">${next
              .slice(0, 6)
              .map(
                t => `<li><div><div class="cell-title">${esc(t.name)}</div><div class="cell-sub">${esc(
                  scheduleText(t.schedule),
                )}</div></div><span class="badge plain">${esc(fmtIn(t.nextRunAt))}</span></li>`,
              )
              .join('')}</ul>`
          : '<div class="empty"><strong>Nothing scheduled</strong>Give a task a schedule to run it on its own.</div>'
      }</div></div>`;

  $('#view').innerHTML = `${stats}<section class="grid-2"><div class="stack">${now}${recentCard}</div>${upcomingCard}</section>`;
}

// --- Tasks ------------------------------------------------------------------------------------------------------

function renderTasks() {
  setHeader(
    'Tasks',
    'What the agent does, where it starts, and when it runs.',
    '<button class="btn primary" data-action="new-task">+ New task</button>',
  );
  const { tasks } = state;
  if (!tasks.length) {
    $('#view').innerHTML = `<div class="card"><div class="empty"><strong>No tasks yet</strong>
      Add the first one: a website and what the agent should do there.<br /><br />
      <button class="btn primary" data-action="new-task">+ New task</button></div></div>`;
    return;
  }
  const busy = new Set([
    ...state.queue.map(id => state.runs.find(r => r.id === id)?.taskId),
    state.runs.find(r => r.id === state.activeRunId)?.taskId,
  ]);
  if (narrowScreen.matches) return renderTaskCards(tasks, busy);
  $('#view').innerHTML = `<div class="card"><div class="card-body flush"><table class="table">
    <thead><tr><th>Task</th><th>Schedule</th><th>Last run</th><th>On</th><th></th></tr></thead>
    <tbody>${tasks
      .map(t => {
        const last = t.lastRunId && state.runs.find(r => r.id === t.lastRunId);
        return `<tr>
          <td><div class="cell-title">${esc(t.name)}</div>
            <div class="cell-sub">${esc(sitesLabel(t.urls))} · ${esc(t.instructions)}</div></td>
          <td><div>${esc(scheduleText(t.schedule) + actsLabel(t))}</div>
            <div class="cell-sub">${t.enabled && t.nextRunAt ? `Next ${esc(fmtTime(t.nextRunAt))}` : t.enabled ? '' : 'Paused'}</div></td>
          <td>${
            last
              ? `<a href="#/runs/${esc(last.id)}" style="text-decoration:none">${badge(last.status)}</a>
                 <div class="cell-sub">${esc(fmtTime(last.startedAt || last.queuedAt))}</div>`
              : '<span class="cell-sub">Never</span>'
          }</td>
          <td><input type="checkbox" data-action="toggle-task" data-id="${esc(t.id)}" ${t.enabled ? 'checked' : ''}
            aria-label="Enable ${esc(t.name)}" /></td>
          <td><div class="actions">
            ${
              busy.has(t.id)
                ? `<button class="btn small danger" data-action="stop-task" data-id="${esc(t.id)}">Stop all</button>`
                : `<button class="btn small" data-action="run-task" data-id="${esc(t.id)}">Run now</button>`
            }
            <button class="btn small" data-action="edit-task" data-id="${esc(t.id)}">Edit</button>
            <button class="btn small ghost danger" data-action="delete-task" data-id="${esc(t.id)}" aria-label="Delete ${esc(
              t.name,
            )}">Delete</button>
          </div></td>
        </tr>`;
      })
      .join('')}</tbody></table></div></div>`;
}

/** The tasks on a phone: one card each, with Run now always in sight and the rest folded away. */
function renderTaskCards(tasks, busy) {
  $('#view').innerHTML = `<div class="task-cards">${tasks
    .map(t => {
      const last = t.lastRunId && state.runs.find(r => r.id === t.lastRunId);
      const key = `task-${t.id}`;
      const next = t.enabled && t.nextRunAt ? ` · next ${fmtTime(t.nextRunAt)}` : t.enabled ? '' : ' · paused';
      return `<details class="card task-card" data-fold="${esc(key)}" ${openSections.get(key) ? 'open' : ''}>
        <summary>
          <span class="task-card-title"><span class="cell-title">${esc(t.name)}</span>
            <span class="cell-sub">${esc(scheduleText(t.schedule) + next + actsLabel(t))}</span></span>
          ${last ? badge(last.status) : ''}
          ${
            busy.has(t.id)
              ? `<button class="btn small danger" data-action="stop-task" data-id="${esc(t.id)}">Stop all</button>`
              : `<button class="btn small primary" data-action="run-task" data-id="${esc(t.id)}">Run now</button>`
          }
        </summary>
        <div class="task-card-body">
          <div class="cell-sub">${esc(sitesLabel(t.urls))}</div>
          <div class="summary">${esc(t.instructions)}</div>
          <div class="cell-sub">${
            last
              ? `Last run <a href="#/runs/${esc(last.id)}">${esc(fmtTime(last.startedAt || last.queuedAt))}</a>`
              : 'Never run'
          }</div>
          <label class="switch"><input type="checkbox" data-action="toggle-task" data-id="${esc(t.id)}" ${
            t.enabled ? 'checked' : ''
          } /><span>Enabled</span></label>
          <div class="actions">
            <button class="btn small" data-action="edit-task" data-id="${esc(t.id)}">Edit</button>
            <button class="btn small ghost danger" data-action="delete-task" data-id="${esc(t.id)}">Delete</button>
          </div>
        </div>
      </details>`;
    })
    .join('')}</div>`;
}

function toLocalInput(iso) {
  const d = iso ? new Date(iso) : new Date(Date.now() + 3_600_000);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function showSchedulePart() {
  const type = $('#task-form').scheduleType.value;
  $$('.schedule-part').forEach(p => p.classList.toggle('shown', p.dataset.part === type));
}

let editingTask = null;

/** The sites in the dialog's list, as the server reads them: one per line, or separated by commas or spaces. */
function sitesIn(text) {
  return [...new Set(text.split(/[\s,;]+/).map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean))];
}

function countSites() {
  const n = sitesIn($('#task-form').urls.value).length;
  $('#site-count').textContent =
    n === 0
      ? 'No site: the agent starts on a blank page.'
      : n === 1
        ? '1 site.'
        : `${n} sites: ${n} runs, one after another, each with its own log.`;
}

/**
 * The sites in an imported file, line by line: the web addresses written out in full on a line; on a line with none,
 * the first cell that looks like a domain (a column of domains in a CSV). A header row has neither and is skipped.
 */
function sitesFromFile(text) {
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    const full = line.match(/https?:\/\/[^\s,;"'<>]+/gi);
    if (full) {
      found.push(...full);
      continue;
    }
    const cell = line
      .split(/[,;\t]/)
      .map(c => c.trim().replace(/^["']|["']$/g, ''))
      .find(c => /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(c));
    if (cell) found.push(cell);
  }
  return [...new Set(found)];
}

const AUTONOMY_LABELS = { ask: 'Asks me first', normal: 'Normal', free: 'On its own' };
const AUTONOMY_HINTS = {
  ask: 'The browser is shown for this task, whatever the setting says, and each submit, send, delete and upload waits for you to press Allow. Nothing is sent without your OK.',
  normal: 'The agent submits and sends by itself. When the browser is shown, a sign-in, a password or a “verify you are human” check waits for you; hidden, such a step fails.',
  free: 'The agent does every step it can and never stops to ask you. A step only a person may do (a sign-in, a password, a “verify you are human” check) is left out and reported. It never pays.',
};

/** ' · Asks me first' or ' · On its own' after a task's schedule; nothing for the usual level. */
function actsLabel(task) {
  return task.autonomy && task.autonomy !== 'normal' ? ` · ${AUTONOMY_LABELS[task.autonomy]}` : '';
}

function showAutonomyHint() {
  const form = $('#task-form');
  $('#autonomy-hint').textContent = AUTONOMY_HINTS[form.autonomy.value] ?? '';
}

function openTaskDialog(task) {
  editingTask = task ?? null;
  const form = $('#task-form');
  form.reset();
  $('#task-error').textContent = '';
  $('#task-dialog-title').textContent = task ? 'Edit task' : 'New task';
  form.name.value = task?.name ?? '';
  form.urls.value = (task?.urls ?? []).join('\n');
  countSites();
  form.instructions.value = task?.instructions ?? '';
  form.enabled.checked = task?.enabled ?? true;
  form.autonomy.value = task?.autonomy ?? 'normal';
  showAutonomyHint();
  const s = task?.schedule ?? { type: 'manual' };
  form.scheduleType.value = s.type;
  form.onceAt.value = toLocalInput(s.type === 'once' ? s.at : null);
  form.dailyTime.value = s.type === 'daily' ? s.time : '09:00';
  $$('input[name="day"]', form).forEach(box => (box.checked = s.type === 'daily' && s.days.includes(Number(box.value))));
  form.every.value = s.type === 'interval' ? s.every : 1;
  form.unit.value = s.type === 'interval' ? s.unit : 'hours';
  showSchedulePart();
  $('#task-dialog').showModal();
  form.name.focus();
}

async function saveTask(event) {
  event.preventDefault();
  const form = $('#task-form');
  const type = form.scheduleType.value;
  let schedule = { type: 'manual' };
  if (type === 'once') {
    if (!form.onceAt.value) return void ($('#task-error').textContent = 'Give a date and time.');
    schedule = { type, at: new Date(form.onceAt.value).toISOString() };
  } else if (type === 'daily') {
    const days = $$('input[name="day"]:checked', form).map(box => Number(box.value));
    schedule = { type, time: form.dailyTime.value, days };
  } else if (type === 'interval') {
    schedule = { type, every: Number(form.every.value), unit: form.unit.value };
  }
  const payload = {
    name: form.name.value,
    urls: form.urls.value,
    instructions: form.instructions.value,
    enabled: form.enabled.checked,
    autonomy: form.autonomy.value,
    schedule,
  };
  const button = $('#task-save');
  button.disabled = true;
  try {
    if (editingTask) await api('PUT', `/tasks/${editingTask.id}`, payload);
    else await api('POST', '/tasks', payload);
    $('#task-dialog').close();
    toast(editingTask ? 'Task saved' : 'Task added');
  } catch (error) {
    $('#task-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

// --- Task log ---------------------------------------------------------------------------------------------------

function renderRuns() {
  setHeader(
    'Task log',
    'Every run: what the agent did, step by step, and how it ended.',
    state.runs.length ? '<button class="btn danger" data-action="clear-runs">Clear history</button>' : '',
  );
  const taskNames = [...new Map(state.runs.map(r => [r.taskId, r.taskName])).entries()];
  const runs = state.runs.filter(
    r => (!runFilters.task || r.taskId === runFilters.task) && (!runFilters.status || r.status === runFilters.status),
  );
  const filters = `<div class="filters">
      <select data-filter="task" aria-label="Task"><option value="">All tasks</option>${taskNames
        .map(([id, name]) => `<option value="${esc(id)}" ${runFilters.task === id ? 'selected' : ''}>${esc(name)}</option>`)
        .join('')}</select>
      <select data-filter="status" aria-label="Status"><option value="">Any result</option>${Object.entries(STATUS_LABELS)
        .map(([s, label]) => `<option value="${s}" ${runFilters.status === s ? 'selected' : ''}>${esc(label)}</option>`)
        .join('')}</select>
    </div>`;
  $('#view').innerHTML = `<div class="card">
    <div class="card-head">${filters}<span class="meta">${runs.length} runs</span></div>
    <div class="card-body flush">${
      runs.length
        ? `<table class="table"><thead><tr><th>Task</th><th>Result</th><th>Started</th><th>Took</th><th>Steps</th></tr></thead><tbody>${runs
            .map(
              r => `<tr class="clickable" data-href="#/runs/${esc(r.id)}">
                <td><div class="cell-title">${esc(r.taskName)}${
                  runPlace(r) ? ` <span class="place">${esc(runPlace(r))}</span>` : ''
                }</div><div class="cell-sub">${esc(
                  r.summary || r.reason || (r.trigger === 'schedule' ? 'Scheduled run' : 'Run by hand'),
                )}</div></td>
                <td>${badge(r.status)}</td>
                <td class="num" style="white-space:nowrap">${esc(fmtTime(r.startedAt || r.queuedAt))}</td>
                <td class="num">${esc(r.status === 'queued' ? '—' : fmtDuration(r.startedAt, r.endedAt))}</td>
                <td class="num">${r.turns || '—'}</td>
              </tr>`,
            )
            .join('')}</tbody></table>`
        : '<div class="empty"><strong>No runs here</strong>Runs appear when a task is run by hand or on its schedule.</div>'
    }</div></div>`;
}

async function loadRun(id) {
  try {
    openRun = await api('GET', `/runs/${encodeURIComponent(id)}`);
  } catch (error) {
    $('#view').innerHTML = `<div class="card"><div class="empty"><strong>This run is gone</strong>${esc(
      error.message,
    )}<br /><br /><a class="btn" href="#/runs">Back to the task log</a></div></div>`;
    return;
  }
  if (route.view === 'run' && route.id === id) renderRun();
}

function stepHtml(step, index) {
  if (step.kind === 'turn') return `<li class="turn" data-step="${index}">Step ${step.turn}</li>`;
  if (step.kind === 'message') {
    return `<li class="item" data-step="${index}"><div class="dot message">“</div>
      <div><div class="item-title"><span class="what">Agent</span></div><div class="item-text">${esc(step.text)}</div></div></li>`;
  }
  if (step.kind === 'notice') {
    return `<li class="item" data-step="${index}"><div class="dot ${step.tone === 'error' ? 'failed' : 'message'}">i</div>
      <div><div class="item-text">${esc(step.text)}</div></div></li>`;
  }
  const failed = step.status === 'failed';
  let firstLine = (step.text ?? '').split('\n')[0];
  // The layer's code for an ask nobody answered, in words: in the background nobody can be asked.
  if (step.tool === 'ask_user' && /USER_DECLINED/.test(firstLine)) {
    firstLine = 'Nobody could do this step: the task ran in the background, or the step was cancelled.';
  }
  return `<li class="item" data-step="${index}">
    <div class="dot ${failed ? 'failed' : step.status === 'skipped' ? 'skipped' : ''}" aria-hidden="true">${esc(
      TOOL_ICONS[step.tool] ?? '•',
    )}</div>
    <div>
      <div class="item-title">
        <span class="what">${esc(TOOL_LABELS[step.tool] ?? step.tool)}</span>
        <span class="target">${esc(targetOf(step.args))}</span>
        ${
          step.status === 'running'
            ? badge('running')
            : failed
              ? '<span class="badge failed">Failed</span>'
              : step.status === 'skipped'
                ? '<span class="badge">Skipped</span>'
                : ''
        }
        ${step.allowedBy === 'auto' ? '<span class="badge plain" title="Ran without asking (Auto mode)">auto</span>' : ''}
      </div>
      ${failed && firstLine ? `<div class="item-text" style="color:var(--bad)">${esc(firstLine)}</div>` : ''}
      ${
        step.text || step.args
          ? `<details><summary>Details</summary>${
              step.args ? `<pre>${esc(JSON.stringify(step.args, null, 2))}</pre>` : ''
            }${step.text ? `<pre>${esc(step.text)}</pre>` : ''}</details>`
          : ''
      }
    </div></li>`;
}

// The live view on the run page: a picture of the page the agent is on, taken again every second and a half while
// the run goes on. The desktop only: on the phone, Show browser brings the browser itself to the front.
function liveViewCard(run) {
  if (MOBILE || run.status !== 'running') return '';
  return `<div class="card" id="live-view"><div class="card-head"><h2>Live browser</h2>
      <span class="meta">the whole page area of the agent’s browser, as it is now</span></div>
    <div class="live-address" id="live-screen-url">Connecting…</div>
    <div class="live-frame">
      <img id="live-screen" class="live-screen" alt="The page the agent is on now" hidden />
      <div class="empty" id="live-screen-empty">Waiting for the browser…</div>
    </div>
    <div class="card-body"><p class="hint" style="margin:0">Nothing is cut off: this is everything the browser shows, scaled to fit. Click the picture to see it at full size. It is a view only: to work in the browser yourself, use <strong>Open browser</strong> on the Overview when no task is running.</p></div>
  </div>`;
}

let liveScreenBusy = false;
async function refreshLiveScreen() {
  const img = $('#live-screen');
  if (!img || liveScreenBusy || route.view !== 'run' || openRun?.status !== 'running' || document.hidden) return;
  liveScreenBusy = true;
  try {
    const shot = await api('GET', `/runs/${openRun.id}/screen`);
    const empty = $('#live-screen-empty');
    if (shot.image && $('#live-screen') === img) {
      img.src = `data:image/jpeg;base64,${shot.image}`;
      img.hidden = false;
      if (empty) empty.hidden = true;
      $('#live-screen-url').textContent = shot.url || shot.title || '';
    }
  } catch {
    // The next turn tries again.
  } finally {
    liveScreenBusy = false;
  }
}
setInterval(refreshLiveScreen, 1000);

function renderRun() {
  const run = openRun;
  const live = run.status === 'running' || run.status === 'queued';
  const taskExists = state.tasks.some(t => t.id === run.taskId);
  setHeader(
    run.taskName,
    [runPlace(run), run.trigger === 'schedule' ? 'Scheduled run' : 'Run by hand', fmtTime(run.startedAt || run.queuedAt)]
      .filter(Boolean)
      .join(' · '),
    `${MOBILE && run.status === 'running' ? '<button class="btn primary" data-action="show-browser">Watch live</button>' : ''}
     ${live ? `<button class="btn danger" data-action="stop-run" data-id="${esc(run.id)}">Stop</button>` : ''}
     ${!live && taskExists ? `<button class="btn" data-action="run-task" data-id="${esc(run.taskId)}">Run again</button>` : ''}
     ${!live ? `<button class="btn ghost danger" data-action="delete-run" data-id="${esc(run.id)}">Delete</button>` : ''}`,
  );
  const outcome = run.summary || run.reason;
  const tokens = run.usage ? `${(run.usage.input + run.usage.output).toLocaleString()}` : '—';
  if (narrowScreen.matches) {
    renderRunNarrow(run, live, outcome, tokens);
    $('#view').insertAdjacentHTML('afterbegin', liveViewCard(run));
    return void refreshLiveScreen();
  }
  $('#view').innerHTML = `
    <a class="back" href="#/runs">← Task log</a>
    <div class="card"><div class="card-body">
      <dl class="facts">
        <div><dt>Result</dt><dd>${badge(run.status)}</dd></div>
        <div><dt>Took</dt><dd class="num">${esc(run.status === 'queued' ? '—' : fmtDuration(run.startedAt, run.endedAt))}</dd></div>
        <div><dt>Steps</dt><dd class="num">${run.turns || '—'}</dd></div>
        <div><dt>Tokens</dt><dd class="num">${esc(tokens)}</dd></div>
        <div><dt>Website</dt><dd>${run.url ? esc(run.url) : 'None (blank page)'}</dd></div>
        <div><dt>Model</dt><dd>${esc(run.model || '—')}</dd></div>
        <div><dt>Queued</dt><dd>${esc(fmtTime(run.queuedAt))}</dd></div>
        <div><dt>Ended</dt><dd>${esc(fmtTime(run.endedAt))}</dd></div>
      </dl>
    </div></div>
    ${liveViewCard(run)}
    <section class="grid-2">
      <div class="card"><div class="card-head"><h2>What the agent did</h2>
        <span class="meta">${live ? 'Updating live' : `${run.steps.filter(s => s.kind === 'tool').length} actions`}</span></div>
        <ol class="timeline" id="timeline">${
          run.steps.length
            ? run.steps.map(stepHtml).join('')
            : `<li class="empty" id="timeline-empty">${live ? 'Waiting for the first step…' : 'No steps were recorded.'}</li>`
        }</ol>
      </div>
      <div class="stack">
        <div class="card"><div class="card-head"><h2>Summary</h2></div><div class="card-body">
          ${
            outcome
              ? `<div class="summary ${run.status === 'failed' && !run.summary ? 'failed' : ''}">${esc(outcome)}</div>`
              : `<div class="hint">${live ? 'The summary appears when the task ends.' : 'No summary was written.'}</div>`
          }
        </div></div>
        <div class="card"><div class="card-head"><h2>The task</h2></div><div class="card-body">
          <div class="summary">${esc(run.instructions)}</div>
        </div></div>
      </div>
    </section>`;
  void refreshLiveScreen();
}

/** A run on a phone: the summary first, then the steps, the facts and the task, each collapsible. */
function renderRunNarrow(run, live, outcome, tokens) {
  const timeline = `<ol class="timeline" id="timeline">${
    run.steps.length
      ? run.steps.map(stepHtml).join('')
      : `<li class="empty" id="timeline-empty">${live ? 'Waiting for the first step…' : 'No steps were recorded.'}</li>`
  }</ol>`;
  const facts = `<div class="card-body"><dl class="facts">
      <div><dt>Result</dt><dd>${badge(run.status)}</dd></div>
      <div><dt>Took</dt><dd class="num">${esc(run.status === 'queued' ? '—' : fmtDuration(run.startedAt, run.endedAt))}</dd></div>
      <div><dt>Steps</dt><dd class="num">${run.turns || '—'}</dd></div>
      <div><dt>Tokens</dt><dd class="num">${esc(tokens)}</dd></div>
      <div><dt>Website</dt><dd>${run.url ? esc(run.url) : 'None (blank page)'}</dd></div>
      <div><dt>Model</dt><dd>${esc(run.model || '—')}</dd></div>
      <div><dt>Queued</dt><dd>${esc(fmtTime(run.queuedAt))}</dd></div>
      <div><dt>Ended</dt><dd>${esc(fmtTime(run.endedAt))}</dd></div>
    </dl></div>`;
  $('#view').innerHTML = `
    <a class="back" href="#/runs">← Task log</a>
    <div class="card"><div class="card-head"><h2>Summary</h2>${badge(run.status)}</div><div class="card-body">
      ${
        outcome
          ? `<div class="summary ${run.status === 'failed' && !run.summary ? 'failed' : ''}">${esc(outcome)}</div>`
          : `<div class="hint">${live ? 'The summary appears when the task ends.' : 'No summary was written.'}</div>`
      }
    </div></div>
    ${fold('run-steps', 'What the agent did', timeline, {
      meta: `<span class="meta">${live ? 'Updating live' : `${run.steps.filter(s => s.kind === 'tool').length} actions`}</span>`,
    })}
    ${fold('run-facts', 'Details', facts, { open: false })}
    ${fold('run-task', 'The task', `<div class="card-body"><div class="summary">${esc(run.instructions)}</div></div>`, {
      open: false,
    })}`;
}

// --- Settings ---------------------------------------------------------------------------------------------------

const PROVIDERS = [
  ['anthropic', 'Anthropic'],
  ['openai', 'OpenAI'],
  ['gemini', 'Google Gemini'],
  ['openrouter', 'OpenRouter'],
  ['bedrock', 'Amazon Bedrock'],
  ['openai-compatible', 'OpenAI-compatible'],
  ['ollama', 'Ollama (on this computer)'],
  ['lmstudio', 'LM Studio (on this computer)'],
];

/** Local servers and routers on this computer; most need no key. */
const LOCAL_KINDS = new Set(['openai-compatible', 'ollama', 'lmstudio']);

/** Quick setup: a label, the provider kind and the server's usual address. */
const LOCAL_PRESETS = MOBILE
  ? // On the phone, localhost is the phone itself: the quick setup is OpenRouter, which needs only a key.
    [['OpenRouter', 'openrouter', '']]
  : [
      ['OmniRoute', 'openai-compatible', 'http://localhost:20128/v1'],
      ['Ollama', 'ollama', 'http://localhost:11434/v1'],
      ['LM Studio', 'lmstudio', 'http://localhost:1234/v1'],
    ];

function basePlaceholder(kind) {
  const preset = LOCAL_PRESETS.find(([, k]) => k === kind && LOCAL_KINDS.has(k));
  if (kind === 'openai-compatible') return 'http://localhost:20128/v1';
  if (preset) return preset[2];
  if (kind === 'bedrock') return 'The region, such as us-east-1';
  return 'Leave empty for the provider’s own address';
}

/** The model picker: the loaded list, and how it is narrowed. */
const picker = { models: [], source: '', search: '', showHidden: false };
/** The most models drawn at once; typing narrows the rest. */
const PICKER_LIMIT = 300;

function fmtContext(n) {
  if (!n) return '';
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1000)}K`;
}

function providerFromForm() {
  const form = $('#settings-form');
  return { kind: form.kind.value, baseUrl: form.baseUrl.value.trim(), apiKey: form.apiKey.value.trim() };
}

function renderPicker() {
  const el = $('#model-picker');
  if (!el) return;
  if (!picker.models.length) {
    el.innerHTML = '';
    return;
  }
  const current = $('#settings-form').model.value.trim();
  const visible = picker.models.filter(m => picker.showHidden || !m.hidden);
  const sources = [...new Map(visible.map(m => [m.source, 0])).keys()];
  const count = source => visible.filter(m => m.source === source).length;
  const words = picker.search.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = visible.filter(
    m => (!picker.source || m.source === picker.source) && words.every(w => m.id.toLowerCase().includes(w)),
  );
  const hiddenCount = picker.models.length - picker.models.filter(m => !m.hidden).length;
  el.innerHTML = `<div class="picker">
    <div class="picker-bar">
      <select id="picker-source" aria-label="Source">
        <option value="">All sources (${visible.length})</option>
        ${sources
          .map(s => `<option value="${esc(s)}" ${picker.source === s ? 'selected' : ''}>${esc(s)} (${count(s)})</option>`)
          .join('')}
      </select>
      <input id="picker-search" type="search" placeholder="Search models, e.g. gemini flash" value="${esc(picker.search)}" aria-label="Search models" />
      ${
        hiddenCount
          ? `<label class="switch"><input type="checkbox" id="picker-hidden" ${picker.showHidden ? 'checked' : ''} /><span>Show ${hiddenCount} hidden</span></label>`
          : ''
      }
    </div>
    <ul class="picker-list" role="listbox" aria-label="Models">${
      matches.length
        ? matches
            .slice(0, PICKER_LIMIT)
            .map(
              m => `<li role="option" aria-selected="${m.id === current}" class="${m.id === current ? 'selected' : ''}"
                  data-action="pick-model" data-id="${esc(m.id)}" tabindex="0">
                <span class="picker-id">${esc(m.id)}</span>
                <span class="picker-tags">
                  ${m.context ? `<span class="tag">${esc(fmtContext(m.context))}</span>` : ''}
                  ${m.vision ? '<span class="tag">images</span>' : ''}
                  ${m.tools === false ? '<span class="tag bad" title="The server says this model cannot call tools; the agent needs tools.">no tools</span>' : ''}
                  ${m.hidden ? '<span class="tag">hidden</span>' : ''}
                </span>
              </li>`,
            )
            .join('')
        : '<li class="empty">No model matches.</li>'
    }</ul>
    <p class="hint">${
      matches.length > PICKER_LIMIT
        ? `Showing ${PICKER_LIMIT} of ${matches.length}. Type to narrow the list.`
        : `${matches.length} models`
    } · Click a model to choose it, then press Save changes.</p>
  </div>`;
}

async function loadModels() {
  const status = $('#model-status');
  const button = $('[data-action="load-models"]');
  button.disabled = true;
  status.textContent = 'Loading the models…';
  status.style.color = '';
  try {
    const { models } = await api('POST', '/models', providerFromForm());
    picker.models = models;
    picker.search = '';
    picker.showHidden = false;
    // Open on the current model's source, when it has one.
    const current = models.find(m => m.id === $('#settings-form').model.value.trim());
    picker.source = current?.source ?? '';
    status.textContent = `${models.length} models found.`;
    renderPicker();
  } catch (error) {
    picker.models = [];
    renderPicker();
    status.textContent = error.message;
    status.style.color = 'var(--bad)';
  } finally {
    button.disabled = false;
  }
}

async function testChosenModel() {
  const form = $('#settings-form');
  const status = $('#model-status');
  const button = $('[data-action="test-model"]');
  button.disabled = true;
  status.style.color = '';
  status.textContent = `Testing ${form.model.value.trim() || 'the model'}…`;
  try {
    const result = await api('POST', '/models/test', { ...providerFromForm(), model: form.model.value.trim() });
    if (result.ok && result.toolCalling) {
      status.textContent = `Works: the model answered and called a tool (${(result.ms / 1000).toFixed(1)}s).`;
      status.style.color = 'var(--ok)';
    } else if (result.ok) {
      status.textContent = 'The model answered, but did not call the tool. The agent needs a model that calls tools.';
      status.style.color = 'var(--warn)';
    } else {
      status.textContent = `Failed: ${result.error ?? 'no answer'}`;
      status.style.color = 'var(--bad)';
    }
  } catch (error) {
    status.textContent = error.message;
    status.style.color = 'var(--bad)';
  } finally {
    button.disabled = false;
  }
}

async function renderSettings() {
  picker.models = [];
  setHeader(
    'Settings',
    `The model, the agent’s prompt, the browser and your data. Kept on ${DEVICE} only.`,
    '<button class="btn primary" data-action="save-settings">Save changes</button>',
  );
  try {
    builtInPrompt = (await api('GET', '/prompt/default')).text;
  } catch {
    builtInPrompt = '';
  }
  if (route.view !== 'settings') return;
  const s = state.settings;
  const p = s.provider;
  $('#view').innerHTML = `
  <form id="settings-form" class="settings-grid" novalidate>
    <div class="card wide"><div class="card-head"><h2>Model</h2>
      <div class="row"><span class="meta">Quick setup:</span>${LOCAL_PRESETS.map(
        ([label]) => `<button type="button" class="btn small" data-action="preset" data-id="${esc(label)}">${esc(label)}</button>`,
      ).join('')}</div></div><div class="card-body">
      <div class="form-row">
        <label class="field"><span>Provider</span><select name="kind">${PROVIDERS.map(
          ([v, label]) => `<option value="${v}" ${p.kind === v ? 'selected' : ''}>${esc(label)}</option>`,
        ).join('')}</select></label>
        <label class="field"><span>Server address <em id="base-optional">optional</em></span>
          <input name="baseUrl" value="${esc(p.baseUrl ?? '')}" placeholder="${esc(basePlaceholder(p.kind))}" /></label>
      </div>
      <div class="form-row">
        <label class="field"><span>API key <em>${LOCAL_KINDS.has(p.kind) ? 'if the server asks for one' : ''}</em></span>
          <div class="row">
            <input name="apiKey" type="password" autocomplete="off" placeholder="${esc(
              p.hasKey ? `Saved, ends in ${p.keyHint}. Type a new key to replace it.` : 'Paste your API key',
            )}" />
            ${p.hasKey ? '<button type="button" class="btn small ghost danger" data-action="remove-key">Remove</button>' : ''}
          </div>
        </label>
        <label class="field"><span>Reasoning effort</span><select name="reasoning">${['none', 'low', 'medium', 'high']
          .map(r => `<option value="${r}" ${s.reasoning === r ? 'selected' : ''}>${r[0].toUpperCase() + r.slice(1)}</option>`)
          .join('')}</select></label>
      </div>
      <div class="field" style="margin-bottom:0"><span>Model</span>
        <div class="row">
          <input name="model" value="${esc(p.model)}" placeholder="Load the models, or type a model's name" aria-label="Model" />
          <button type="button" class="btn" data-action="load-models">Load models</button>
          <button type="button" class="btn" data-action="test-model">Test</button>
        </div>
        <p class="hint" id="model-status">The key is stored in ${DEVICE}’s ${MOBILE ? 'app storage' : 'data folder'} and is only sent to the provider.</p>
        <div id="model-picker"></div>
      </div>
    </div></div>

    <div class="card"><div class="card-head"><h2>Browser</h2></div><div class="card-body">
      <label class="switch" style="margin-bottom:16px"><input type="checkbox" name="headless" ${s.headless ? 'checked' : ''} />
        <span>${MOBILE ? 'Keep the browser hidden while tasks run' : 'Run tasks in the background, with no window'}</span></label>
      <p class="hint" style="margin:-8px 0 16px">${
        MOBILE
          ? 'Hidden, nobody can step in: a task that meets a CAPTCHA or a sign-in stops there. Shown, it waits for you: do the step in the browser and press Continue. Keep TaskON open while a task runs.'
          : 'In the background nobody can step in: a task that meets a CAPTCHA or a sign-in stops there. With a window, it waits for you: do the step in Chrome and press Continue in the dashboard.'
      }</p>
      <div class="form-row">
        <label class="field"><span>Most steps per task</span><input name="turnCap" type="number" min="1" max="500" value="${s.turnCap}" /></label>
        <label class="field"><span>Runs to keep</span><input name="keepRuns" type="number" min="10" max="5000" value="${s.keepRuns}" /></label>
      </div>
      <label class="field"><span>Pause before each action <em>seconds; 0 is no pause</em></span>
        <input name="actionDelay" type="number" min="0" max="60" step="0.5" value="${s.actionDelay ?? 0}" />
        <span class="hint">The agent waits this long before every click, typing, key press, scroll and page change. It makes tasks slower, gives pages time to settle and is lighter on the site. It does not hide that an agent is at work.</span></label>
      ${
        MOBILE
          ? ''
          : `<label class="field"><span>Chrome or Edge <em>optional</em></span>
        <input name="chromePath" value="${esc(s.chromePath)}" placeholder="Found on its own when empty" /></label>`
      }
      <div class="field" style="margin-bottom:0"><span>Sign in</span>
        <p class="hint" style="margin:0 0 8px">${
          MOBILE
            ? 'Opens the browser inside TaskON. Sign in as you always do, then tap Done. Every task uses that login from then on. Google sometimes refuses sign-ins made inside an app; searches fall back to Bing when Google asks to verify.'
            : 'Opens a normal Chrome window with the app’s own profile. Sign in as you always do, then close the window. Every task, in the background or not, uses that login from then on. Being signed in to Google also makes its “verify you are human” checks much rarer.'
        }</p>
        <div id="signin"></div>
      </div>
    </div></div>

    <div class="card"><div class="card-head"><h2>Data</h2></div><div class="card-body">
      ${
        MOBILE
          ? '<div id="storage-box" style="margin-bottom:14px"><p class="hint" style="margin-top:0">Checking where files are kept…</p></div>'
          : '<p class="hint" style="margin-top:0">Tasks, run logs, settings and the browser’s logins are kept in the app’s data folder (temp/data).</p>'
      }
      <button type="button" class="btn danger" data-action="clear-runs">Clear the task log</button>
    </div></div>

    <div class="card wide"><div class="card-head"><h2>Agent prompt</h2></div><div class="card-body">
      <label class="field"><span>Your details and standing instructions</span>
        <textarea name="instructions" rows="6" placeholder="I am Jane Doe. Email: jane@example.com. Phone: +1 555 0100. Address: …
Always use these details when a form asks for them. Never accept marketing emails.">${esc(s.instructions)}</textarea>
        <span class="hint">Sent with every task. Do not put passwords or card numbers here: the agent never types those.</span>
      </label>
      <fieldset class="field">
        <legend>System prompt</legend>
        <div class="segmented" role="radiogroup">
          <label><input type="radio" name="promptMode" value="default" ${s.promptMode === 'default' ? 'checked' : ''} /> Built-in</label>
          <label><input type="radio" name="promptMode" value="custom" ${s.promptMode === 'custom' ? 'checked' : ''} /> Custom</label>
        </div>
      </fieldset>
      <div id="prompt-part"></div>
    </div></div>
  </form>`;
  renderPromptPart(s.promptMode, s.customPrompt);
  renderSignIn();
  if (MOBILE) void renderStorage();
}

/**
 * The phone app's first-run screen: TaskON keeps everything in a folder on the phone, which must be chosen before
 * the app is used. It comes back if the folder can no longer be reached.
 */
function renderStorageGate() {
  if (!MOBILE || !state) return;
  let gate = $('#storage-gate');
  if (state.storageReady !== false) {
    gate?.remove();
    return;
  }
  if (gate) return;
  gate = document.createElement('div');
  gate.id = 'storage-gate';
  gate.className = 'gate';
  gate.innerHTML = `<div class="gate-box" role="dialog" aria-labelledby="gate-title">
    <span class="brand-mark">Task<span>ON</span></span>
    <h2 id="gate-title">Choose TaskON’s folder</h2>
    <p>TaskON keeps everything in one folder on this phone: your settings and API key, your tasks and every run’s log,
      as files you can see and back up.</p>
    <p class="hint">Pick or create a folder (for example Documents/TaskON), then tap <strong>Use this folder</strong> and
      <strong>Allow</strong>. Keep it private: anyone who can open the folder can read your API key.</p>
    <button type="button" class="btn primary" data-action="storage-pick">Choose a folder</button>
  </div>`;
  document.body.append(gate);
}

/** The phone app: where tasks, run logs and settings are kept, and the folder picker. */
async function renderStorage() {
  const box = $('#storage-box');
  if (!box) return;
  let info;
  try {
    info = await api('GET', '/storage');
  } catch (error) {
    box.innerHTML = `<p class="hint" style="margin-top:0">${esc(error.message)}</p>`;
    return;
  }
  const inFolder = info.kind === 'folder';
  box.innerHTML = `
    <div class="field" style="margin-bottom:8px"><span>Where files are kept</span>
      <div class="summary"><strong>${esc(info.name)}</strong></div></div>
    <p class="hint" style="margin:0 0 10px">${
      inFolder
        ? 'Settings, your API key (key.json), tasks and every run’s log are saved in this folder as files you can see and back up. Keep the folder private: anyone who can open it can read your key.'
        : 'No folder is chosen yet. TaskON needs one to keep its files.'
    } The browser’s logins and cache stay inside the app: Android does not let an app move them.</p>
    <div class="row">
      <button type="button" class="btn small primary" data-action="storage-pick">${inFolder ? 'Move to another folder…' : 'Choose a folder…'}</button>
    </div>`;
}

function renderPromptPart(mode, customText) {
  const part = $('#prompt-part');
  if (!part) return;
  if (mode === 'custom') {
    part.innerHTML = `
      <div class="notice warn">Your prompt replaces the built-in one entirely. Keep its “Untrusted content” section: it is what
        stops a web page from giving the agent orders.</div>
      <textarea class="code" name="customPrompt" spellcheck="false" aria-label="Custom system prompt">${esc(customText)}</textarea>
      <div class="row" style="margin-top:10px">
        <button type="button" class="btn small" data-action="prompt-reset">Start again from the built-in prompt</button>
      </div>`;
  } else {
    part.innerHTML = `
      <p class="hint" style="margin-top:0">The prompt the agent gets now. Your details above are added at its end.</p>
      <textarea class="code" readonly aria-label="Built-in system prompt">${esc(builtInPrompt)}</textarea>
      <div class="row" style="margin-top:10px">
        <button type="button" class="btn small" data-action="prompt-customize">Edit a copy of it</button>
      </div>`;
  }
}

function renderSignIn() {
  const el = $('#signin');
  if (!el || !state) return;
  const done = state.settings.signIns ?? [];
  const list = done.length
    ? `<ul class="signins">${done
        .map(
          s =>
            `<li><span>${esc(s.site)}</span><span class="cell-sub">signed in ${esc(fmtTime(s.at))}</span>
              <button type="button" class="btn small ghost" data-action="signin-again" data-id="${esc(s.site)}">Sign in again</button></li>`,
        )
        .join('')}</ul>`
    : '';
  if (MOBILE) {
    el.innerHTML = state.signIn
      ? `<div class="notice">The browser is open. Sign in there, then tap <strong>Done</strong> at its top.
          <div class="row" style="margin-top:10px"><button type="button" class="btn small" data-action="show-browser">Show browser</button>
          <button type="button" class="btn small ghost" data-action="signin-close">Done</button></div></div>${list}`
      : `<div class="row" style="flex-wrap:wrap">
          <button type="button" class="btn small primary" data-action="browser-open">Open browser</button>
          <button type="button" class="btn small" data-action="signin-google">Sign in to Google</button>
          <input name="signinUrl" placeholder="Or a site, e.g. outlook.com" aria-label="Site to sign in to" />
          <button type="button" class="btn small" data-action="signin-open">Open</button>
        </div>
        <p class="hint"><strong>Open browser</strong> brings the agent’s browser up on top of TaskON, inside the app. It
        does not go to any site by itself and never leaves TaskON: type an address in the box at its top, sign in to
        Outlook or anything else, then tap <strong>Done</strong> to come back. Tasks use those logins afterwards. While
        a task is running, it shows the page the task is on.</p>
        <p class="hint">Google sometimes refuses sign-ins made inside an app (“This browser or app may not be secure”).
        If it does, that is Google’s rule and TaskON does not get around it; other sites sign in as usual.</p>${list}`;
    return;
  }
  el.innerHTML = state.signIn
    ? `<div class="notice">A Chrome window is open. Sign in there, then <strong>close that Chrome window</strong>: closing it
        is what saves the login. Tasks wait until it is closed.
        <div class="row" style="margin-top:10px"><button type="button" class="btn small ghost danger" data-action="signin-close">Force it closed</button>
        <span class="hint" style="margin:0">only if the window is stuck; a login can be lost this way</span></div></div>${list}`
    : `<div class="row" style="flex-wrap:wrap">
        <button type="button" class="btn small primary" data-action="browser-open">Open browser</button>
        <button type="button" class="btn small" data-action="signin-google">Sign in to Google</button>
        <input name="signinUrl" placeholder="Or a site, e.g. outlook.com" aria-label="Site to sign in to" />
        <button type="button" class="btn small" data-action="signin-open">Open</button>
      </div>
      <p class="hint"><strong>Open browser</strong> opens the agent’s own Chrome with no site: go anywhere, sign in to
      Outlook or anything else, then close the window. Tasks wait while it is open, and use those logins afterwards.</p>${list}`;
}

async function saveSettings() {
  const form = $('#settings-form');
  if (!form) return;
  const payload = {
    provider: { kind: form.kind.value, model: form.model.value, baseUrl: form.baseUrl.value, apiKey: form.apiKey.value },
    reasoning: form.reasoning.value,
    instructions: form.instructions.value,
    promptMode: form.promptMode.value,
    headless: form.headless.checked,
    ...(form.chromePath ? { chromePath: form.chromePath.value } : {}),
    turnCap: Number(form.turnCap.value),
    actionDelay: Number(form.actionDelay.value) || 0,
    keepRuns: Number(form.keepRuns.value),
  };
  if (form.customPrompt) payload.customPrompt = form.customPrompt.value;
  if (payload.promptMode === 'custom' && !(payload.customPrompt ?? state.settings.customPrompt).trim()) {
    return toast('The custom prompt is empty. Write one, or choose Built-in.', true);
  }
  try {
    const saved = await api('PUT', '/settings', payload);
    state.settings = saved;
    form.apiKey.value = '';
    toast('Settings saved');
    await renderSettings();
  } catch (error) {
    toast(error.message, true);
  }
}

// --- Actions ----------------------------------------------------------------------------------------------------

async function act(action, id, el) {
  switch (action) {
    case 'new-task':
      return openTaskDialog();
    case 'edit-task':
      return openTaskDialog(state.tasks.find(t => t.id === id));
    case 'delete-task': {
      const task = state.tasks.find(t => t.id === id);
      if (!confirm(`Delete the task “${task?.name}”? Its past runs stay in the task log.`)) return;
      await api('DELETE', `/tasks/${id}`);
      return toast('Task deleted');
    }
    case 'run-task': {
      const { runs } = await api('POST', `/tasks/${id}/run`);
      if (runs.length === 1) {
        toast('Task queued');
        location.hash = `#/runs/${runs[0].id}`;
      } else {
        // One run per site: the task log, showing this task's runs.
        toast(`${runs.length} sites queued`);
        runFilters = { task: id, status: '' };
        if (location.hash === '#/runs') renderRuns();
        else location.hash = '#/runs';
      }
      return;
    }
    case 'stop-task':
      if (!confirm('Stop this task? The run in progress ends, and its sites still waiting are taken out of the queue.')) return;
      await api('POST', `/tasks/${id}/stop`);
      return toast('Stopping this task on every site…');
    case 'toggle-task':
      await api('PUT', `/tasks/${id}`, { enabled: el.checked });
      return toast(el.checked ? 'Task enabled' : 'Task paused');
    case 'stop-run':
      if (!confirm('Stop this run? What it has done so far is kept in the log.')) return;
      await api('POST', `/runs/${id}/stop`);
      return toast('Stopping…');
    case 'delete-run':
      if (!confirm('Delete this run and its log?')) return;
      await api('DELETE', `/runs/${id}`);
      location.hash = '#/runs';
      return toast('Run deleted');
    case 'clear-runs':
      if (!confirm('Delete every finished run and its log?')) return;
      await api('DELETE', '/runs');
      return toast('Task log cleared');
    case 'save-settings':
      return saveSettings();
    case 'remove-key':
      if (!confirm('Remove the saved API key?')) return;
      state.settings = await api('PUT', '/settings', { clearKey: true });
      toast('Key removed');
      return renderSettings();
    case 'prompt-customize': {
      const custom = $('#settings-form input[name="promptMode"][value="custom"]');
      custom.checked = true;
      return renderPromptPart('custom', state.settings.customPrompt || builtInPrompt);
    }
    case 'prompt-reset':
      if (!confirm('Replace the text in the editor with the built-in prompt?')) return;
      $('#settings-form').customPrompt.value = builtInPrompt;
      return;
    case 'browser-open': {
      const opened = await api('POST', '/signin', { blank: true });
      // On the phone, while a task runs, the browser just comes to the front on the task's page.
      if (opened.shown === 'task') return;
      return toast(
        MOBILE
          ? 'Type an address at the top, then tap Done when finished'
          : 'The agent’s browser is open: use it as you like, then close it',
      );
    }
    case 'signin-open':
    case 'signin-google':
    case 'signin-again': {
      const url =
        action === 'signin-google'
          ? 'https://accounts.google.com/'
          : action === 'signin-again'
            ? id === 'google.com'
              ? 'https://accounts.google.com/'
              : id
            : $('#settings-form').signinUrl.value.trim();
      if (!url) return toast('Type the address of the site to sign in to.', true);
      await api('POST', '/signin', { url });
      return toast(MOBILE ? 'Sign in, then tap Done at the top' : 'Chrome window opened: sign in, then close it');
    }
    case 'attention-continue':
    case 'attention-cancel': {
      const data = $('#attention-input')?.value;
      await api('POST', `/attention/${id}`, {
        answer: action === 'attention-continue' ? 'continue' : 'cancel',
        ...(data !== undefined ? { data } : {}),
      });
      return toast(action === 'attention-continue' ? 'The task goes on' : 'Step not done');
    }
    case 'load-models':
      return loadModels();
    case 'test-model':
      return testChosenModel();
    case 'pick-model': {
      const form = $('#settings-form');
      form.model.value = id;
      const status = $('#model-status');
      status.style.color = '';
      status.textContent = `Chosen: ${id}. Press Save changes to use it, or Test to try it first.`;
      return renderPicker();
    }
    case 'preset': {
      const preset = LOCAL_PRESETS.find(([label]) => label === id);
      if (!preset) return;
      const form = $('#settings-form');
      form.kind.value = preset[1];
      form.baseUrl.value = preset[2];
      form.baseUrl.placeholder = basePlaceholder(preset[1]);
      picker.models = [];
      renderPicker();
      return loadModels();
    }
    case 'signin-close':
      if (!MOBILE && !confirm('Force the sign-in window closed? The login may not be saved. Closing the Chrome window yourself is safer.')) return;
      await api('POST', '/signin/close');
      return toast('Login saved');
    case 'show-browser':
      return api('POST', '/browser/show');
    case 'chat-send':
      return sendChat();
    case 'chat-starter':
      return sendChat(id);
    case 'chat-stop':
      return api('POST', '/chat/stop');
    case 'chat-new':
      // The chat that was open stays in the history.
      chat = await api('POST', '/chat/new');
      if (route.view === 'chat') return renderChatLog();
      location.hash = '#/chat';
      return;
    case 'chat-open':
      chat = await api('POST', '/chat/open', { id });
      location.hash = '#/chat';
      return;
    case 'chat-delete': {
      const title = chat.chats.find(c => c.id === id)?.title ?? 'this chat';
      if (!confirm(`Delete the chat “${title}”? This cannot be undone.`)) return;
      chat = await api('DELETE', `/chat/${id}`);
      toast('Chat deleted');
      return renderChatHistoryList();
    }
    case 'storage-pick': {
      const info = await api('POST', '/storage/pick');
      toast(`TaskON’s files are kept in ${info.name}`);
      return renderStorage();
    }
  }
}

document.addEventListener('click', event => {
  // The live picture grows to fill the window, and shrinks back, when clicked.
  if (event.target.id === 'live-screen') return void event.target.classList.toggle('zoom');
  const close = event.target.closest('[data-close]');
  if (close) return close.closest('dialog').close();
  const button = event.target.closest('[data-action]');
  if (button && button.type !== 'checkbox') {
    event.preventDefault();
    act(button.dataset.action, button.dataset.id, button).catch(error => toast(error.message, true));
    return;
  }
  const row = event.target.closest('[data-href]');
  if (row && !event.target.closest('a, button, input')) location.hash = row.dataset.href;
});

// A collapsible section keeps the state the user left it in when the page redraws.
document.addEventListener(
  'toggle',
  event => {
    const el = event.target;
    if (el instanceof HTMLDetailsElement && el.dataset.fold) openSections.set(el.dataset.fold, el.open);
  },
  true,
);

// Turning a phone, or resizing a window across the phone width, redraws the page in the other layout.
narrowScreen.addEventListener('change', () => {
  if (!state) return;
  if (route.view === 'run' && openRun) renderRun();
  else render();
});

document.addEventListener('change', event => {
  const el = event.target;
  if (el.dataset.action === 'toggle-task') {
    act('toggle-task', el.dataset.id, el).catch(error => toast(error.message, true));
  } else if (el.dataset.filter) {
    runFilters = { ...runFilters, [el.dataset.filter]: el.value };
    renderRuns();
  } else if (el.name === 'scheduleType') {
    showSchedulePart();
  } else if (el.name === 'autonomy' && el.closest('#task-form')) {
    showAutonomyHint();
  } else if (el.id === 'site-file' && el.files?.[0]) {
    // An imported list is added to the sites already in the box.
    void el.files[0].text().then(text => {
      const found = sitesFromFile(text);
      const box = $('#task-form').urls;
      const merged = [...new Set([...sitesIn(box.value), ...found])];
      box.value = merged.join('\n');
      el.value = '';
      countSites();
      toast(found.length ? `${found.length} sites imported` : 'No website address was found in that file.', !found.length);
    });
  } else if (el.id === 'picker-source') {
    picker.source = el.value;
    renderPicker();
  } else if (el.id === 'picker-hidden') {
    picker.showHidden = el.checked;
    renderPicker();
  } else if (el.name === 'kind' && el.closest('#settings-form')) {
    // Another provider: its own address and models.
    $('#settings-form').baseUrl.placeholder = basePlaceholder(el.value);
    picker.models = [];
    renderPicker();
  } else if (el.name === 'promptMode' && el.closest('#settings-form')) {
    const editor = $('#settings-form').customPrompt;
    renderPromptPart(el.value, editor ? editor.value : state.settings.customPrompt || builtInPrompt);
  }
});

// The model search narrows the list as the user types; the box keeps its focus and caret when the list is redrawn.
document.addEventListener('input', event => {
  if (event.target.id === 'task-urls') return countSites();
  if (event.target.id === 'chat-input') {
    // The message box grows with what is typed, up to a few lines.
    event.target.style.height = 'auto';
    event.target.style.height = `${Math.min(event.target.scrollHeight, 160)}px`;
    return;
  }
  if (event.target.id !== 'picker-search') return;
  picker.search = event.target.value;
  const caret = event.target.selectionStart;
  renderPicker();
  const box = $('#picker-search');
  box.focus();
  box.setSelectionRange(caret, caret);
});

// Enter or Space on a model in the list chooses it, as a click does.
document.addEventListener('keydown', event => {
  // Enter sends the message; Shift+Enter, and Enter on a phone's keyboard, starts a new line.
  if (event.target.id === 'chat-input' && event.key === 'Enter' && !event.shiftKey && !event.isComposing && !narrowScreen.matches) {
    event.preventDefault();
    return void sendChat();
  }
  const option = event.target.closest?.('[data-action="pick-model"]');
  if (option && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    act('pick-model', option.dataset.id, option).catch(error => toast(error.message, true));
  }
  // Enter in the search box must not submit the settings form.
  if (event.target.id === 'picker-search' && event.key === 'Enter') event.preventDefault();
});

$('#task-form').addEventListener('submit', saveTask);
window.addEventListener('hashchange', () => void navigate());

// Times such as "in 5 min" and "Running for" move on: the list pages are drawn again every 30 seconds.
setInterval(() => {
  if (['overview', 'tasks', 'runs'].includes(route.view)) render();
  renderStatus();
}, 30_000);

connect();
