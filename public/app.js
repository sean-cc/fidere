import { escapeHtml, renderMarkdown } from './markdown.js';
import { createSSEParser } from './sse.js';
import { createRuler } from './ruler.js';
import { createFind } from './find.js';
import { formatBytes, attachmentIsImage, attachmentLabel, escapeAttr } from './util.js';
import { parseAttachmentMessage, renderToolCall, renderThinking, renderToolImages, createMessageElement, createMessageStep } from './messages.js';
import { t, getLocale, getLocaleInfo, LOCALES, setLocale } from './i18n.js';

// ── Theme ───────────────────────────────────────────────────────────────────
const THEME_KEY = 'fidere-theme';

function getTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === 'light' || saved === 'dark') return saved;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem(THEME_KEY, theme);
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') || 'dark';
  const next = current === 'dark' ? 'light' : 'dark';
  applyTheme(next);
}

// ── State ──────────────────────────────────────────────────────────────────
const state = {
  sessionId: null,
  currentModel: null,    // { provider, id, name }
  currentStream: null,   // AbortController for this page's own turn
  streamSid: null,       // session id of this page's own turn
  isStreaming: false,
  messages: [],          // { id, role, content, toolCalls, thinking, images, timestamp }
  editing: null,         // { sessionId, entryId, previousValue } for edit-and-resend
  pendingAttachments: [], // attachments uploaded or uploading for the next message
  uploading: 0,
  commands: null,        // slash commands for the current session
  commandsSessionId: null,
  modelsData: null,      // cached /api/models response
  defaultModel: null,    // { provider, id, name, source } used by new sessions
  noticeSessionId: null, // session whose model-swap notice was already shown
  modelCollapsedProviders: null, // Set of provider ids hidden in the picker
  sessionPickerSessions: [],
  sessions: [],          // last /api/sessions response, for restoring the list
  // Directory this fidere was launched in. Sessions are listed from every
  // project, so the UI needs to know which ones belong to "here".
  workspace: null,        // { cwd, name } from /api/workspace
  version: null,          // /api/version response; fetched once, shown in About
  slash: {
    open: false,
    mode: 'commands',    // commands | models | skills | prompts
    query: '',
    key: '',
    items: [],
    selected: 0,
    loading: false,
  },
};

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

// ── DOM refs ──────────────────────────────────────────────────────────────
const chatMessages = $('#chatMessages');
const welcomeTemplate = $('.welcome', chatMessages)?.cloneNode(true) || null;
const chatRuler = $('#chatRuler');
const rulerTrack = $('#rulerTrack');
const rulerTip = $('#rulerTip');
const rulerTipRole = $('#rulerTipRole');
const rulerTipText = $('#rulerTipText');
const btnScrollBottom = $('#btnScrollBottom');
const promptInput = $('#promptInput');
const btnSend = $('#btnSend');
const btnAbort = $('#btnAbort');
const btnNewChat = $('#btnNewChat');
const sessionList = $('#sessionList');
const sidebarSearch = $('#sidebarSearch');
const sidebarModel = $('#sidebarModel');
const sidebarUsage = $('#sidebarUsage');
const attachmentTray = $('#attachmentTray');
const fileInput = $('#fileInput');
const btnAttach = $('#btnAttach');
const chatInputContainer = $('#chatInputContainer');
const sidebar = $('#sidebar');
const btnSidebarToggle = $('#btnSidebarToggle');
const btnSidebarClose = $('#btnSidebarClose');
const sidebarBackdrop = $('#sidebarBackdrop');
const editBanner = $('#editBanner');
const btnCancelEdit = $('#btnCancelEdit');
const sessionNotice = $('#sessionNotice');
const sessionNoticeText = $('#sessionNoticeText');
const btnDismissNotice = $('#btnDismissNotice');
const slashMenu = $('#slashMenu');
const sessionModal = $('#sessionModal');
const sessionPickerList = $('#sessionPickerList');
const sessionSearch = $('#sessionSearch');

const MAX_ATTACHMENTS = 4;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

// ── API helpers ───────────────────────────────────────────────────────────

function readCookie(name) {
  const prefix = `${name}=`;
  for (const part of document.cookie.split('; ')) {
    if (!part.startsWith(prefix)) continue;
    try { return decodeURIComponent(part.slice(prefix.length)); } catch { return ''; }
  }
  return '';
}

// Double-submit CSRF token: the cookie is deliberately script-readable, and the
// server compares it with this header on every state-changing request.
function requestHeaders(extra = {}) {
  const headers = { ...extra };
  const csrf = readCookie('fidere_csrf');
  if (csrf) headers['X-CSRF-Token'] = csrf;
  return headers;
}

async function api(method, path, body) {
  const opts = {
    method,
    headers: requestHeaders({ 'Content-Type': 'application/json' }),
  };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(path, opts);
  if (res.status === 401) showLogin();
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    const error = new Error(err.error || `HTTP ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return res;
}

async function apiJSON(method, path, body) {
  const res = await api(method, path, body);
  return res.json();
}

// ── Scheduled tasks ───────────────────────────────────────────────────────
// The daemon owns the schedule and the ledger; this panel only reads
// /api/tasks and asks it to start a run. Nothing here is authoritative, so the
// panel can be closed, reloaded or stale without affecting a running task.
let taskRefreshTimer = null;

function formatTaskTime(iso) {
  if (!iso) return t('tasks.never');
  try {
    return new Intl.DateTimeFormat(getLocale(), {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString();
  }
}

function renderTaskList(data) {
  const container = $('#taskList');
  const workflows = data?.workflows || [];
  if (!workflows.length) {
    container.innerHTML = `<div class="modal-empty">${escapeHtml(t('tasks.empty'))}</div>`;
    return;
  }

  const today = data.today || { runs: 0, ok: 0, costUsd: 0 };
  const cny = (Number(today.costUsd) * USD_TO_CNY).toFixed(2);
  const summary = `<div class="task-summary">${escapeHtml(t('tasks.today', {
    ok: today.ok || 0, runs: today.runs || 0, cost: cny,
  }))}</div>`;

  const rows = workflows.map((w) => {
    const state = w.running
      ? '<span class="task-badge running">' + escapeHtml(t('tasks.running')) + '</span>'
      : w.lastOk === true
        ? '<span class="task-badge ok">' + escapeHtml(t('tasks.ok')) + '</span>'
        : w.lastOk === false
          ? '<span class="task-badge fail">' + escapeHtml(t('tasks.failed')) + '</span>'
          : '';
    const schedule = w.schedule || t('tasks.manual');
    const last = w.lastRun ? formatTaskTime(w.lastRun) : t('tasks.never');
    const next = w.nextRunAt ? formatTaskTime(w.nextRunAt) : '—';
    return `
      <div class="task-row" data-task="${escapeAttr(w.name)}">
        <div class="task-main">
          <div class="task-name">${escapeHtml(w.name)} ${state}</div>
          <div class="task-desc">${escapeHtml(w.description || '')}</div>
          <div class="task-meta">
            <span class="task-schedule">${escapeHtml(schedule)}</span>
            <span>${escapeHtml(t('tasks.next', { time: next }))}</span>
            <span>${escapeHtml(t('tasks.last', { time: last }))}</span>
          </div>
        </div>
        <button class="task-run" type="button" data-run="${escapeAttr(w.name)}">${escapeHtml(t('tasks.run'))}</button>
      </div>`;
  }).join('');

  container.innerHTML = summary + rows;
}

async function renderTasks() {
  const container = $('#taskList');
  try {
    renderTaskList(await apiJSON('GET', 'api/tasks'));
  } catch (err) {
    container.innerHTML = `<div class="modal-empty">${escapeHtml(t('tasks.loadFailed', { message: err.message }))}</div>`;
  }
}

async function openTasks() {
  $('#taskModal').classList.remove('hidden');
  await renderTasks();
  clearInterval(taskRefreshTimer);
  taskRefreshTimer = setInterval(() => {
    if (!$('#taskModal').classList.contains('hidden')) renderTasks();
  }, 15000);
}

function closeTasks() {
  $('#taskModal').classList.add('hidden');
  clearInterval(taskRefreshTimer);
  taskRefreshTimer = null;
}

$('#btnTasks').addEventListener('click', openTasks);
$('#btnTaskModalClose').addEventListener('click', closeTasks);
$('#taskModal').addEventListener('click', (e) => {
  if (e.target.id === 'taskModal') closeTasks();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#taskModal').classList.contains('hidden')) closeTasks();
});

$('#taskList').addEventListener('click', async (e) => {
  const button = e.target.closest('[data-run]');
  if (!button) return;
  const name = button.dataset.run;
  button.disabled = true;
  button.textContent = t('tasks.starting');
  try {
    await apiJSON('POST', `api/tasks/${encodeURIComponent(name)}/run`);
    button.textContent = t('tasks.started');
  } catch (err) {
    button.textContent = t('tasks.startFailed');
    button.title = err.message;
    button.disabled = false;
    return;
  }
  // The run is asynchronous; poll a couple of times so the row reflects it
  // without the user having to reopen the panel.
  setTimeout(renderTasks, 2500);
  setTimeout(renderTasks, 8000);
});

// ── Version / About ───────────────────────────────────────────────────────
// One GET of /api/version feeds both the sidebar footer and the About panel.
// The server computes the payload once per process, so caching it here for the
// life of the page is no more stale than a page reload would be.
const btnVersion = $('#btnVersion');
const sidebarVersion = $('#sidebarVersion');

function formatVersionTime(iso) {
  const ms = Date.parse(iso || '');
  if (Number.isNaN(ms)) return '';
  try {
    return new Intl.DateTimeFormat(getLocale(), {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

function formatUptime(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m`;
  return `${total}s`;
}

async function loadVersion() {
  if (state.version) return state.version;
  try {
    state.version = await apiJSON('GET', 'api/version');
  } catch (err) {
    // Don't cache a failure: a reload may well succeed, and a retry after the
    // server comes back should not be blocked by a stale error.
    return { error: err.message };
  }
  return state.version;
}

// The footer shows only the release number. The full `git describe` string
// (v1.1.2-7-g94d201e) lives in the panel: it is useful when debugging, but too
// long for a footer and meaningless to someone who installed from npm.
async function renderSidebarVersion() {
  if (!sidebarVersion) return;
  const info = await loadVersion();
  if (info.error || !info.version) return;
  sidebarVersion.textContent = `Fidere v${info.version}`;
  const build = info.git ? `${info.git.describe}${info.git.dirty ? ' *' : ''}` : '';
  if (btnVersion) {
    btnVersion.title = build ? `${t('about.open')} · ${build}` : `${t('about.open')} · v${info.version}`;
  }
}

function aboutRow(label, value) {
  return `<div class="about-row">
      <span class="about-label">${escapeHtml(label)}</span>
      <span class="about-value">${escapeHtml(value == null || value === '' ? '—' : String(value))}</span>
    </div>`;
}

async function renderAbout() {
  const body = $('#aboutBody');
  if (!body) return;
  const info = await loadVersion();
  if (info.error) {
    body.innerHTML = `<div class="modal-empty">${escapeHtml(t('about.error'))}</div>`;
    return;
  }

  const rows = [aboutRow(t('about.version'), info.version)];

  if (info.git) {
    const build = info.git.dirty
      ? `${info.git.describe} · ${t('about.dirty')}`
      : info.git.describe;
    rows.push(aboutRow(t('about.build'), build));
    rows.push(aboutRow(t('about.commit'), [info.git.commit, formatVersionTime(info.git.date)].filter(Boolean).join(' · ')));
  } else {
    // Published install: there is no checkout, only the released version.
    rows.push(aboutRow(t('about.build'), `v${info.version}`));
  }

  rows.push(aboutRow(t('about.sdk'), info.sdk));
  rows.push(aboutRow(t('about.node'), info.node));
  rows.push(aboutRow(t('about.server'), `${info.host || '—'}:${info.port ?? '—'} · pid ${info.pid ?? '—'}`));
  rows.push(aboutRow(t('about.workspace'), info.cwd));

  const started = Date.parse(info.startedAt || '');
  const uptime = Number.isNaN(started) ? '' : formatUptime(Date.now() - started);
  rows.push(aboutRow(t('about.started'),
    [formatVersionTime(info.startedAt), uptime].filter(Boolean).join(' · ')));

  body.innerHTML = `<div class="about-list">${rows.join('')}</div>
    <div class="about-actions">
      <button type="button" class="btn-about-restart" id="btnRestartServer">${escapeHtml(t('about.restart'))}</button>
      <span class="about-restart-status" id="aboutRestartStatus" role="status"></span>
    </div>`;
  $('#btnRestartServer')?.addEventListener('click', restartServerFromUi);
}

// The server replaces itself through POST /api/restart (it is the parent of
// every agent turn, so a restart has to come from inside). Once the request
// is accepted the old process exits; poll until the replacement answers, then
// reload into it.
async function restartServerFromUi() {
  if (!confirm(t('about.restartConfirm'))) return;
  const btn = $('#btnRestartServer');
  const status = $('#aboutRestartStatus');
  if (btn) btn.disabled = true;
  if (status) status.textContent = t('about.restarting');
  try {
    await api('POST', 'api/restart');
  } catch (err) {
    if (status) status.textContent = t('about.restartFailed', { message: err.message });
    if (btn) btn.disabled = false;
    return;
  }
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      const probe = await fetch('api/auth', { cache: 'no-store' });
      if (probe.ok) { location.reload(); return; }
    } catch {}
  }
  if (status) status.textContent = t('about.restartFailed', { message: 'timeout' });
  if (btn) btn.disabled = false;
}

async function openAbout() {
  const modal = $('#aboutModal');
  if (!modal) return;
  modal.classList.remove('hidden');
  await renderAbout();
  $('#btnAboutClose')?.focus();
}

function closeAbout() {
  $('#aboutModal')?.classList.add('hidden');
}

btnVersion?.addEventListener('click', openAbout);
$('#btnAboutClose')?.addEventListener('click', closeAbout);
$('#aboutModal')?.addEventListener('click', (e) => {
  if (e.target.id === 'aboutModal') closeAbout();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#aboutModal')?.classList.contains('hidden')) closeAbout();
});

// ── Sign-in gate ──────────────────────────────────────────────────────────

function showLogin(message = '') {
  const overlay = $('#loginOverlay');
  if (!overlay) return;
  overlay.classList.remove('hidden');
  const error = $('#loginError');
  if (error) error.textContent = message;
  const input = $('#loginToken');
  if (input) input.focus();
}

function hideLogin() {
  const overlay = $('#loginOverlay');
  if (overlay) overlay.classList.add('hidden');
}

function bindLogin() {
  const form = $('#loginForm');
  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('#loginToken');
    const error = $('#loginError');
    const token = input?.value.trim() || '';
    if (!token) return;
    error.textContent = '';

    let res;
    try {
      res = await fetch('api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
    } catch {
      error.textContent = t('login.err.network');
      return;
    }

    if (!res.ok) {
      error.textContent = res.status === 429
        ? t('login.err.rate')
        : t('login.err.rejected');
      return;
    }

    if (input) input.value = '';
    hideLogin();
    await init();
  });

  // `/#token=...` keeps the token out of server logs: fragments never leave the
  // browser. Strip it from the address bar before anything else can read it.
  const fromHash = new URLSearchParams(location.hash.slice(1)).get('token');
  if (fromHash) {
    history.replaceState(null, '', `${location.pathname}${location.search}`);
    const input = $('#loginToken');
    if (input) input.value = fromHash;
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.dispatchEvent(new Event('submit', { cancelable: true }));
  }
}

// Is this session still generating? The dedicated endpoint answers in a few
// bytes; a server older than that route answers with the whole transcript
// (or with index.html for an unknown path), so fall back to the full call
// and keep the same shape. A 404 is rethrown: the session is gone.
async function sessionStatus(sid) {
  try {
    const data = await apiJSON('GET', `api/sessions/${sid}/status`);
    if (typeof data?.isStreaming === 'boolean') return data;
  } catch (err) {
    if (err.status === 404) throw err;
  }
  return apiJSON('GET', `api/sessions/${sid}`);
}

// ── Attachments ───────────────────────────────────────────────────────────

async function uploadAttachment(file) {
  const res = await fetch('api/uploads', {
    method: 'POST',
    headers: requestHeaders({
      'Content-Type': file.type || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name || 'attachment'),
    }),
    body: file,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || t('err.upload'));
  }
  return res.json();
}

async function addFiles(fileList) {
  const files = [...fileList].filter(Boolean);
  if (!files.length) return;

  const room = MAX_ATTACHMENTS - state.pendingAttachments.length;
  if (room <= 0) {
    showError(t('err.maxFiles', { count: MAX_ATTACHMENTS }));
    return;
  }
  const accepted = files.slice(0, room);
  if (files.length > room) {
    showError(t('err.roomFiles', { count: room }));
  }

  for (const file of accepted) {
    if (file.size > MAX_ATTACHMENT_BYTES) {
      showError(t('err.tooLarge', { name: file.name || t('msg.empty') }));
      continue;
    }
    const local = {
      id: 'upload_' + Math.random().toString(36).slice(2) + Date.now(),
      name: file.name || 'attachment',
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      kind: String(file.type || '').startsWith('image/') ? 'image' : 'file',
      uploading: true,
      preview: String(file.type || '').startsWith('image/') ? URL.createObjectURL(file) : '',
      text: '',
    };
    state.pendingAttachments.push(local);
    state.uploading += 1;
    renderAttachmentTray();
    updateSendState();

    uploadAttachment(file).then((data) => {
      if (!state.pendingAttachments.includes(local)) return;
      const oldPreview = local.preview;
      Object.assign(local, data, { uploading: false });
      local.preview = attachmentIsImage(local) ? (local.url || oldPreview) : '';
      if (oldPreview && oldPreview.startsWith('blob:') && local.preview !== oldPreview) {
        URL.revokeObjectURL(oldPreview);
      }
      renderAttachmentTray();
    }).catch((err) => {
      const index = state.pendingAttachments.indexOf(local);
      if (index >= 0) state.pendingAttachments.splice(index, 1);
      showError(t('err.attachFailed', { name: local.name, message: err.message }));
    }).finally(() => {
      state.uploading = Math.max(0, state.uploading - 1);
      renderAttachmentTray();
      updateSendState();
    });
  }
}

function renderAttachmentTray() {
  const items = state.pendingAttachments;
  attachmentTray.classList.toggle('hidden', items.length === 0);
  if (!items.length) {
    attachmentTray.innerHTML = '';
    return;
  }

  const imageWarning = items.some(attachmentIsImage) &&
    state.currentModel && Array.isArray(state.currentModel.input) &&
    !state.currentModel.input.includes('image');

  attachmentTray.innerHTML = items.map((a) => {
    const name = escapeHtml(a.name || 'attachment');
    const meta = `${escapeHtml(a.mimeType || '')}${a.size ? ' · ' + formatBytes(a.size) : ''}`;
    const preview = attachmentIsImage(a) && a.preview
      ? `<img class="attachment-thumb" src="${escapeAttr(a.preview)}" alt="">`
      : `<span class="attachment-icon">${a.kind === 'text' ? '📄' : a.kind === 'image' ? '🖼️' : '📎'}</span>`;
    return `<div class="attachment-chip${a.uploading ? ' uploading' : ''}">
      ${preview}
      <span class="attachment-copy">
        <span class="attachment-name" title="${escapeAttr(a.path || a.name)}">${name}</span>
        <span class="attachment-meta">${a.uploading ? escapeHtml(t('attach.uploading')) : meta}</span>
      </span>
      ${a.uploading ? `<span class="attachment-spinner" aria-label="${escapeAttr(t('attach.uploading'))}"></span>` : `
        <button class="attachment-btn ref" data-act="ref" data-id="${escapeAttr(a.id)}" title="${escapeAttr(t('attach.refTitle'))}" aria-label="${escapeAttr(t('attach.ref', { name }))}">@</button>
        <button class="attachment-btn remove" data-act="remove" data-id="${escapeAttr(a.id)}" title="${escapeAttr(t('attach.remove'))}" aria-label="${escapeAttr(t('attach.remove'))}">×</button>`}
    </div>`;
  }).join('') + (imageWarning
    ? `<div class="attachment-warning" title="${escapeAttr(t('attach.chooseVision'))}">${escapeHtml(t('attach.imageWarning'))}</div>`
    : '');
}

function updateSendState() {
  const hasContent = promptInput.value.trim().length > 0 || state.pendingAttachments.length > 0;
  btnSend.disabled = state.isStreaming || state.uploading > 0 || !hasContent;
}

function insertAttachmentReference(name) {
  const start = promptInput.selectionStart ?? promptInput.value.length;
  const end = promptInput.selectionEnd ?? start;
  const before = promptInput.value.slice(0, start);
  const token = `${before && !/\s/.test(before.slice(-1)) ? ' ' : ''}@${/\s/.test(name) ? `"${name}"` : name} `;
  promptInput.setRangeText(token, start, end, 'end');
  promptInput.focus();
  autoResize();
  updateSendState();
}

function buildAttachmentMessage(text, attachments) {
  if (!attachments.length) return text;
  const meta = attachments.map((a) => ({
    id: a.id,
    name: a.name,
    mimeType: a.mimeType,
    size: a.size,
    kind: a.kind,
    url: a.url || '',
    path: a.path || '',
    truncated: Boolean(a.truncated),
    inline: a.kind === 'image' ? Boolean(a.data) : true,
  }));
  const lines = attachments.map((a, index) => {
    const where = a.kind === 'image'
      ? (a.data ? 'image attached inline' : 'image saved as a file (too large to inline)')
      : a.kind === 'text'
        ? 'text contents below'
        : 'file saved for the agent';
    return `${index + 1}. ${attachmentLabel(a)}: ${a.name} (${a.mimeType || 'application/octet-stream'}, ${formatBytes(a.size)}) — ${where}${a.path ? ` · ${a.path}` : ''}`;
  });

  let fileContents = '';
  for (const a of attachments) {
    if (a.kind === 'text' && a.text) {
      fileContents += `<fidere-content id="${escapeAttr(a.id)}">\n<file name="${escapeAttr(a.path || a.name)}">\n${a.text}\n${a.truncated ? '\n[Content truncated; the full file is at the path above.]\n' : ''}</file>\n</fidere-content>\n\n`;
    }
  }

  const marker = JSON.stringify(meta)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/--/g, '\\u002d\\u002d');

  return `<fidere-attachments>${marker}</fidere-attachments>\n[Attached files]\n${lines.join('\n')}\n[End attachments]\n\n${String(text || '').trim()}\n\n${fileContents}`.trim();
}

function showNotice(message) {
  const div = document.createElement('div');
  div.className = 'msg-warning';
  div.textContent = message;
  chatMessages.appendChild(div);
  scrollToBottom();
  setTimeout(() => div.remove(), 9000);
}

function openSidebar() {
  sidebar.classList.add('open');
  sidebarBackdrop.classList.remove('hidden');
  btnSidebarToggle?.setAttribute('aria-expanded', 'true');
}

function closeSidebar() {
  sidebar.classList.remove('open');
  sidebarBackdrop.classList.add('hidden');
  btnSidebarToggle?.setAttribute('aria-expanded', 'false');
}

// ── Message rendering ─────────────────────────────────────────────────────

function messageCopyText(msg) {
  if (msg.role === 'user') {
    const parsed = parseAttachmentMessage(msg.content || '');
    const files = (parsed.attachments || []).map(a => a.name).filter(Boolean);
    return [parsed.text, files.length ? files.map(name => `[${name}]`).join(' ') : '']
      .filter(Boolean)
      .join('\n\n');
  }
  return String(msg.content || '');
}

// Provider pricing is in USD. Show an approximate CNY conversion; override
// the rate in the browser with:
//   localStorage.setItem('fidere-usd-cny', '7.30')
const USD_TO_CNY = (() => {
  try {
    const saved = Number(localStorage.getItem('fidere-usd-cny'));
    return Number.isFinite(saved) && saved > 0 ? saved : 7.2;
  } catch {
    return 7.2;
  }
})();

function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const currency = usage.currency || 'USD';
  const cost = typeof usage.cost === 'number' ? usage.cost : Number(usage.cost?.total) || 0;
  const costs = usage.costs && typeof usage.costs === 'object'
    ? { ...usage.costs }
    : { [currency]: cost };
  return {
    input: Number(usage.input) || 0,
    output: Number(usage.output) || 0,
    cacheRead: Number(usage.cacheRead) || 0,
    cacheWrite: Number(usage.cacheWrite) || 0,
    reasoning: Number(usage.reasoning) || 0,
    totalTokens: Number(usage.totalTokens) || 0,
    cost,
    currency,
    costs,
    priceSource: usage.priceSource || '',
    pricePeriod: usage.pricePeriod || '',
  };
}

function mergeUsage(existing, next) {
  const a = normalizeUsage(existing);
  const b = normalizeUsage(next);
  if (!a) return b;
  if (!b) return a;
  const costs = { ...a.costs };
  for (const [currency, value] of Object.entries(b.costs)) {
    costs[currency] = (costs[currency] || 0) + (Number(value) || 0);
  }
  const currency = a.currency || b.currency || 'USD';
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    reasoning: a.reasoning + b.reasoning,
    totalTokens: a.totalTokens + b.totalTokens,
    cost: costs[currency] ?? 0,
    currency,
    costs,
    priceSource: a.priceSource === b.priceSource ? a.priceSource : '',
    pricePeriod: a.pricePeriod === b.pricePeriod ? a.pricePeriod : '',
  };
}

function sumUsage(messages) {
  let total = null;
  for (const msg of messages || []) {
    if (!msg || msg.role !== 'assistant') continue;
    const usage = normalizeUsage(msg.usage);
    if (!usage) continue;
    total = mergeUsage(total, usage);
  }
  return total;
}

function formatTokenCount(value) {
  const number = Number(value) || 0;
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(number >= 10_000_000 ? 0 : 1)}M`;
  if (number >= 1_000) return `${(number / 1_000).toFixed(number >= 10_000 ? 0 : 1)}k`;
  return String(number);
}

const CURRENCY_SYMBOLS = { USD: '$', CNY: '¥', EUR: '€', GBP: '£', JPY: 'JP¥' };

// Show the vendor's own currency: prices from DeepSeek/OpenRouter are USD, and
// a CNY-priced provider must stay in CNY instead of being converted. The fixed
// USD/CNY rate is only used for the estimated conversion in the tooltip.
function formatCost(value, currency = 'USD') {
  const amount = Number(value) || 0;
  if (amount <= 0) return '';
  const symbol = CURRENCY_SYMBOLS[currency] || `${currency} `;
  if (amount >= 100) return `${symbol}${amount.toFixed(0)}`;
  if (amount >= 1) return `${symbol}${amount.toFixed(2)}`;
  if (amount >= 0.01) return `${symbol}${amount.toFixed(3)}`;
  if (amount >= 0.001) return `${symbol}${amount.toFixed(4)}`;
  return `${symbol}${amount.toFixed(5)}`;
}

function formatUsageCost(usage) {
  if (!usage) return '';
  const costs = usage.costs && typeof usage.costs === 'object'
    ? usage.costs
    : { [usage.currency || 'USD']: usage.cost };
  return Object.entries(costs)
    .filter(([, value]) => Number(value) > 0)
    .map(([currency, value]) => formatCost(value, currency))
    .join(' · ');
}

function formatUsageLabel(usage) {
  if (!usage) return '';
  const tokens = `↑${formatTokenCount(usage.input)} ↓${formatTokenCount(usage.output)}`;
  const cost = formatUsageCost(usage);
  return cost ? `${tokens} · ${cost}` : tokens;
}

function formatUsageTitle(usage) {
  if (!usage) return '';
  const costs = usage.costs && typeof usage.costs === 'object'
    ? usage.costs
    : { [usage.currency || 'USD']: usage.cost };
  const costText = Object.entries(costs)
    .filter(([, value]) => Number(value) > 0)
    .map(([currency, value]) => {
      const amount = Number(value) || 0;
      const symbol = CURRENCY_SYMBOLS[currency] || '';
      const base = symbol
        ? `${symbol}${amount.toFixed(6)} ${currency}`
        : `${currency} ${amount.toFixed(6)}`;
      if (currency === 'USD') {
        return base + t('usage.usdApprox', {
          cny: (amount * USD_TO_CNY).toFixed(4),
          rate: USD_TO_CNY,
        });
      }
      return base;
    })
    .join(' / ') || '—';
  const source = usage.priceSource && usage.priceSource !== 'local'
    ? t('usage.priceFrom', { source: usage.priceSource + (usage.pricePeriod ? ` (${usage.pricePeriod})` : '') })
    : usage.priceSource === 'local'
      ? t('usage.priceLocal')
      : t('usage.priceMixed');
  const locale = getLocale();
  return t('usage.title', {
    input: usage.input.toLocaleString(locale),
    output: usage.output.toLocaleString(locale),
    cacheRead: usage.cacheRead.toLocaleString(locale),
    cacheWrite: usage.cacheWrite.toLocaleString(locale),
    cost: costText,
    source,
  });
}

function updateMessageMeta(el) {
  const messages = el._messages || [];
  const last = messages[messages.length - 1];
  const timeEl = el.querySelector('.msg-time');
  const usageEl = el.querySelector('.msg-usage');

  if (timeEl) {
    const date = last ? new Date(last.timestamp) : null;
    const valid = date && !Number.isNaN(date.getTime());
    timeEl.textContent = valid ? date.toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' }) : '';
    timeEl.dateTime = valid ? date.toISOString() : '';
    timeEl.title = valid ? date.toLocaleString(getLocale()) : '';
  }

  if (usageEl) {
    const usage = sumUsage(messages);
    usageEl.textContent = formatUsageLabel(usage);
    usageEl.title = formatUsageTitle(usage);
    usageEl.classList.toggle('hidden', !usage);
  }
}

function updateSidebarUsage() {
  if (!sidebarUsage) return;
  const usage = sumUsage(state.messages);
  if (!usage) {
    sidebarUsage.textContent = '';
    sidebarUsage.title = '';
    sidebarUsage.classList.add('hidden');
    return;
  }
  const cost = formatUsageCost(usage);
  sidebarUsage.textContent = `↑${formatTokenCount(usage.input)} ↓${formatTokenCount(usage.output)}${cost ? ` · ${cost}` : ''}`;
  sidebarUsage.title = t('usage.sessionTotals', { details: formatUsageTitle(usage) });
  sidebarUsage.classList.remove('hidden');
}

function groupCopyText(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  if (messages[0].role === 'user') return messageCopyText(messages[0]);
  return messages
    .map(msg => String(msg.content || '').trim())
    .filter(Boolean)
    .join('\n\n');
}

function updateMessageCopyButton(el) {
  const btn = el.querySelector('.msg-copy-btn');
  if (!btn) return;
  btn.classList.toggle('hidden', !groupCopyText(el._messages || []));
}

function attachCodeCopyHandlers(root) {
  root.querySelectorAll('.copy-btn').forEach(btn => {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      copyButtonWithFeedback(btn);
    });
  });
}

function renderEditBanner() {
  editBanner?.classList.toggle('hidden', !state.editing);
}

function refreshMessageEditButton(msg) {
  if (!msg?.id) return;
  const el = document.querySelector(`#chatMessages .msg[data-id="${CSS.escape(msg.id)}"]`);
  const button = el?.querySelector('.msg-edit-btn');
  if (!button) return;
  const parsed = parseAttachmentMessage(msg.content || '');
  button.classList.toggle('hidden', !msg.entryId || parsed.attachments.length > 0);
}

function startEditMessage(msg) {
  if (!msg?.entryId || state.isStreaming) return;
  const parsed = parseAttachmentMessage(msg.content || '');
  if (parsed.attachments.length > 0) return;
  state.editing = {
    sessionId: state.sessionId,
    entryId: msg.entryId,
    previousValue: promptInput.value,
  };
  setComposerValue(parsed.text);
  renderEditBanner();
  promptInput.focus();
}

function cancelEdit() {
  if (!state.editing) return;
  const previous = state.editing.previousValue || '';
  state.editing = null;
  renderEditBanner();
  setComposerValue(previous);
}

function appendMessage(msg) {
  const last = chatMessages.lastElementChild;

  // Consecutive assistant steps belong to the same reply. Keep one P avatar
  // and one copy button for the whole group.
  if (msg.role === 'assistant'
      && last?.classList.contains('msg-assistant')
      && Array.isArray(last._messages)) {
    const step = createMessageStep(msg);
    last.querySelector('.msg-steps')?.appendChild(step);
    last._messages.push(msg);
    attachCodeCopyHandlers(step);
    updateMessageCopyButton(last);
    updateMessageMeta(last);
    refreshMessageDetails(last);
    if (!stickToBottom && !loadingEarlier) markNewOutput();
    scrollToBottom();
    return last;
  }

  const el = createMessageElement(msg);
  el._messages = [msg];
  chatMessages.appendChild(el);
  if (!stickToBottom && !loadingEarlier) markNewOutput();
  scrollToBottom();
  attachCodeCopyHandlers(el);
  updateMessageCopyButton(el);
  updateMessageMeta(el);
  refreshMessageDetails(el);

  const detailsBtn = el.querySelector('.btn-msg-details');
  detailsBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleMessageDetails(el);
  });

  const editBtn = el.querySelector('.msg-edit-btn');
  if (editBtn) {
    const parsed = msg.role === 'user' ? parseAttachmentMessage(msg.content || '') : null;
    editBtn.classList.toggle('hidden', !msg.entryId || Boolean(parsed?.attachments?.length));
    editBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (msg.entryId) startEditMessage(msg);
    });
  }

  const messageCopyBtn = el.querySelector('.msg-copy-btn');
  messageCopyBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    copyToClipboard(groupCopyText(el._messages)).then((ok) => {
      if (!ok) return;
      clearTimeout(messageCopyBtn._copyTimer);
      messageCopyBtn.classList.add('copied');
      messageCopyBtn.textContent = '✓';
      messageCopyBtn._copyTimer = setTimeout(() => {
        messageCopyBtn.classList.remove('copied');
        messageCopyBtn.textContent = '⧉';
      }, 1200);
    });
  });
  return el;
}

function getLastAssistantEl() {
  const all = $$('.msg-assistant', chatMessages);
  return all[all.length - 1];
}

// Auto-scroll only while the user is (or has returned to) the bottom of the
// transcript. If they scroll up to read earlier output, incoming stream deltas
// must leave their viewport alone; once they scroll back down we resume.
const SCROLL_STICK_THRESHOLD = 48;
let stickToBottom = true;
let hasNewOutput = false;

function isNearBottom() {
  const distance = chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight;
  return distance <= SCROLL_STICK_THRESHOLD;
}

let lastScrollTop = chatMessages.scrollTop;
let ruler = null;

chatMessages.addEventListener('scroll', () => {
  const top = chatMessages.scrollTop;

  // Only a genuine upward move means the reader is looking at earlier output.
  // Deriving this from distance-to-bottom alone is racy: a burst of streamed
  // content can grow the transcript before the programmatic scroll event is
  // processed, making it look like the user scrolled away.
  //
  // A decrease that still ends at the bottom is not a user scroll-up: it is
  // caused by collapsing a thinking/tool block, which shortens the transcript
  // and clamps scrollTop. Keep following in that case.
  const nearBottom = isNearBottom();
  if (top < lastScrollTop - 1 && !nearBottom) {
    stickToBottom = false;
  } else if (nearBottom) {
    stickToBottom = true;
    hasNewOutput = false;
  }

  lastScrollTop = top;
  updateScrollBottomButton();
  ruler?.scheduleUpdate();
}, { passive: true });

// Treat an upward wheel/touch gesture as intent immediately, before the scroll
// event arrives. A stream delta landing between the gesture and the event must
// not yank the viewport back down.
chatMessages.addEventListener('wheel', (event) => {
  if (event.deltaY < 0 && chatMessages.scrollTop > 0) {
    stickToBottom = false;
    updateScrollBottomButton();
  }
}, { passive: true });

let lastTouchY = null;
chatMessages.addEventListener('touchstart', (event) => {
  lastTouchY = event.touches[0]?.clientY ?? null;
}, { passive: true });
chatMessages.addEventListener('touchmove', (event) => {
  const y = event.touches[0]?.clientY;
  // Dragging the finger down reveals earlier output.
  if (chatMessages.scrollTop > 0 && lastTouchY !== null && y !== undefined && y > lastTouchY + 1) {
    stickToBottom = false;
    updateScrollBottomButton();
  }
  lastTouchY = y ?? null;
}, { passive: true });
chatMessages.addEventListener('touchend', () => {
  lastTouchY = null;
}, { passive: true });

// Lazy-loaded images can change the scroll height after we pinned to bottom.
chatMessages.addEventListener('load', () => {
  if (stickToBottom) scrollToBottom();
}, true);

// force=true is for explicit jumps (session switch, sending a prompt) that
// should always follow the latest output regardless of scroll position.
function scrollToBottom(force = false) {
  if (force) {
    stickToBottom = true;
    hasNewOutput = false;
    updateScrollBottomButton();
  }
  if (!stickToBottom) return;
  chatMessages.scrollTop = chatMessages.scrollHeight;
  // A forced jump (session switch, sending a prompt) may land above the old
  // scroll position when the new transcript is shorter. Keep the scroll
  // handler from mistaking that for a user scroll-up.
  if (force) lastScrollTop = chatMessages.scrollTop;
}

// ── Conversation timeline (right-hand ruler) ─────────────────────────────
// One tick per user prompt, 18px apart while they fit and tightening to 9px
// before the rail turns into a scrolling window. Hovering previews the prompt;
// clicking or dragging the rail jumps to the nearest prompt.
function maxChatScroll() {
  return Math.max(0, chatMessages.scrollHeight - chatMessages.clientHeight);
}

// Show the jump-to-latest button whenever the reader is above the live edge.
function updateScrollBottomButton() {
  const show = maxChatScroll() > 8 && !stickToBottom;
  btnScrollBottom.classList.toggle('hidden', !show);
  btnScrollBottom.classList.toggle('has-new', show && hasNewOutput);
}

function markNewOutput() {
  if (stickToBottom) return;
  hasNewOutput = true;
  updateScrollBottomButton();
}

btnScrollBottom.addEventListener('click', () => {
  // Re-enable follow mode: while a stream keeps producing output, every new
  // delta will keep the view pinned to the newest message.
  scrollToBottom(true);
  updateScrollBottomButton();
});

btnScrollBottom.addEventListener('wheel', (event) => {
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? chatMessages.clientHeight : 1;
  chatMessages.scrollTop += event.deltaY * unit;
  event.preventDefault();
}, { passive: false });

function setStickToBottom(value) {
  stickToBottom = value;
  if (value) hasNewOutput = false;
  updateScrollBottomButton();
}

ruler = createRuler({
  chatMessages,
  rulerEl: chatRuler,
  trackEl: rulerTrack,
  tipEl: rulerTip,
  tipRoleEl: rulerTipRole,
  tipTextEl: rulerTipText,
  isNearBottom,
  updateJumpButton: updateScrollBottomButton,
  setStickToBottom,
});

// ── Find in conversation (⌘/Ctrl+F) ───────────────────────────────────────
// Scoped to the transcript: the browser's own find also matches the sidebar,
// the ruler tooltips and the composer, which makes the hit count useless.
const find = createFind({
  chatMessages,
  barEl: $('#findBar'),
  inputEl: $('#findInput'),
  countEl: $('#findCount'),
  prevBtn: $('#btnFindPrev'),
  nextBtn: $('#btnFindNext'),
  closeBtn: $('#btnFindClose'),
  setStickToBottom,
  // Closing with Escape or ✕ must not leave the caret in a hidden input; the
  // reader almost always closed the bar to keep typing in the composer.
  onClose() {
    promptInput.focus();
  },
});

document.addEventListener('keydown', (event) => {
  const findKey = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
    && (event.key === 'f' || event.key === 'F');
  if (!findKey) return;
  // Behind the sign-in gate the bar would be invisible under the overlay and
  // searching an empty transcript is pointless: leave the browser's own find.
  if (!$('#loginOverlay')?.classList.contains('hidden')) return;
  event.preventDefault();
  ensureAllMessagesRendered();
  find.open();
});

function copyToClipboard(text) {
  if (navigator.clipboard) {
    return navigator.clipboard.writeText(text)
      .then(() => true)
      .catch(() => fallbackCopyToClipboard(text));
  }
  return Promise.resolve(fallbackCopyToClipboard(text));
}

function fallbackCopyToClipboard(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {}
  document.body.removeChild(ta);
  return ok;
}

// Copy the code attached to a button and briefly show a check mark when the
// clipboard write succeeded.
function copyButtonWithFeedback(btn) {
  let code = btn.dataset.code || '';
  try { code = decodeURIComponent(code); } catch {}
  copyToClipboard(code).then((ok) => {
    if (!ok) return;
    clearTimeout(btn._copyFeedbackTimer);
    btn.classList.add('copied');
    btn.textContent = t('copy.done');
    btn._copyFeedbackTimer = setTimeout(() => {
      btn.classList.remove('copied');
      btn.textContent = t('copy.action');
    }, 1500);
  });
}

// ── Tool block toggle ─────────────────────────────────────────────────────

window.toggleToolBlock = function (headerOrBody) {
  let header, body;
  if (headerOrBody.classList.contains('tool-header')) {
    header = headerOrBody;
    body = header.nextElementSibling;
  } else {
    body = headerOrBody;
    header = body.previousElementSibling;
  }
  header.classList.toggle('open');
  body.classList.toggle('open');
  ruler?.markOffsetsDirty();
};

// ── Per-reply details toggle (thinking / tool calls) ─────────────────────
// Every assistant reply owns a button that hides just its own reasoning and
// tool output. A live reply stays expanded; it collapses when the turn ends.

function stepHasAnswer(step) {
  const answer = step.querySelector('.msg-answer');
  if (answer && answer.textContent.trim()) return true;
  if (step.querySelector('.msg-attachments')) return true;
  for (const child of step.children) {
    if (child.classList.contains('thinking-block') ||
        child.classList.contains('tool-block') ||
        child.classList.contains('msg-answer') ||
        child.classList.contains('working-indicator')) {
      continue;
    }
    if (child.textContent.trim()) return true;
  }
  return false;
}

// Hide steps that contain nothing but reasoning/tool calls, and move the step
// separator to the first visible step so collapsing does not leave stray lines.
function syncMessageSteps(msgEl) {
  if (!msgEl?.classList.contains('msg-assistant')) return;
  const collapsed = msgEl.classList.contains('details-collapsed');
  let firstVisible = true;
  msgEl.querySelectorAll('.msg-step').forEach((step) => {
    const detailsOnly = collapsed && !stepHasAnswer(step);
    step.classList.toggle('details-only-step', detailsOnly);
    step.classList.toggle('step-first-visible', !detailsOnly && firstVisible);
    if (!detailsOnly) firstVisible = false;
  });
}

function updateMessageDetailsButton(msgEl) {
  const btn = msgEl?.querySelector('.btn-msg-details');
  if (!btn) return;
  const count = msgEl.querySelectorAll('.thinking-block, .tool-block').length;
  btn.classList.toggle('hidden', count === 0);
  const collapsed = msgEl.classList.contains('details-collapsed');
  btn.setAttribute('aria-expanded', String(!collapsed));
  btn.title = collapsed ? t('details.showTitle') : t('details.hideTitle');
  const label = btn.querySelector('.btn-msg-details-label');
  if (label) {
    label.textContent = t(collapsed ? 'details.show' : 'details.hide', { count });
  }
}

function refreshMessageDetails(msgEl) {
  updateMessageDetailsButton(msgEl);
  syncMessageSteps(msgEl);
}

function setMessageDetailsCollapsed(msgEl, collapsed) {
  if (!msgEl?.classList.contains('msg-assistant')) return;
  msgEl.classList.toggle('details-collapsed', collapsed);

  // Expanding a reply shows its details immediately instead of making the
  // reader open every single block again.
  if (!collapsed) {
    msgEl.querySelectorAll('.thinking-block, .tool-block').forEach((block) => {
      block.querySelector('.thinking-header, .tool-header')?.classList.add('open');
      block.querySelector('.thinking-body, .tool-body')?.classList.add('open');
    });
  }

  refreshMessageDetails(msgEl);
  ruler?.markOffsetsDirty();
  if (stickToBottom) scrollToBottom();
}

function toggleMessageDetails(msgEl) {
  setMessageDetailsCollapsed(msgEl, !msgEl.classList.contains('details-collapsed'));
}

// ── Session management ────────────────────────────────────────────────────

async function loadSessionList() {
  try {
    const sessions = await apiJSON('GET', 'api/sessions');
    state.sessions = Array.isArray(sessions) ? sessions : [];
    // A refresh must not quietly drop the reader out of an active search: the
    // list is what the search replaced, so re-run the query instead.
    if (sidebarSearch.value.trim()) runSessionSearch();
    else renderSessionList(state.sessions);
    scheduleTitleRefresh();
  } catch {
    sessionList.innerHTML = `<div class="session-item" style="opacity:0.5">${escapeHtml(t('sessions.empty'))}</div>`;
  }
}

// A generated title is written a second or two after the list was loaded, so a
// brand-new conversation would sit on its first line until the next refresh.
// While the session on screen is still waiting for its title, look again a few
// times; the counter keeps an offline provider from polling forever.
let titleRefreshTimer = 0;
let titleRefreshTries = 0;
const TITLE_REFRESH_TRIES = 6;

function scheduleTitleRefresh() {
  clearTimeout(titleRefreshTimer);
  const waiting = (state.sessions || []).some(s => s.id === state.sessionId && s.titlePending && !s.label);
  if (!waiting || titleRefreshTries >= TITLE_REFRESH_TRIES) {
    if (!waiting) titleRefreshTries = 0;
    return;
  }
  titleRefreshTries += 1;
  titleRefreshTimer = setTimeout(() => {
    if (state.sessionId && state.isStreaming) return; // the turn end refreshes anyway
    loadSessionList();
  }, 3000);
}

/* ── Session search ──────────────────────────────────────────────────────
 * The sidebar list only knows each session's label and first message, so
 * "that thing we decided in March" is invisible to it. /api/sessions/search
 * greps the JSONL transcripts server-side (warm index, a few milliseconds) and
 * returns the matching sessions with a snippet per hit. While the box has a
 * query, results replace the list: one scrollable column, not two.
 */
const SEARCH_DEBOUNCE_MS = 250;
let sessionSearchTimer = 0;
let sessionSearchSeq = 0;

// Escaping happens per fragment so the highlights survive as HTML. Splitting on
// a capturing group alternates [text, match, text, match, …]; the odd indexes
// are the words the reader typed.
function highlightSearchWords(text, words) {
  const escaped = words
    .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .filter(Boolean);
  if (!escaped.length) return escapeHtml(text);
  const pattern = new RegExp(`(${escaped.join('|')})`, 'gi');
  return String(text).split(pattern)
    .map((part, index) => (index % 2 ? `<mark>${escapeHtml(part)}</mark>` : escapeHtml(part)))
    .join('');
}

function renderSessionSearchResults(results, query) {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (!results.length) {
    sessionList.innerHTML = `<div class="session-empty">${escapeHtml(t('sessions.searchEmpty', { query }))}</div>`;
    return;
  }
  sessionList.innerHTML = results.map((s) => {
    const labelText = s.label || s.firstMessage || String(s.id || '').slice(0, 12);
    const stamp = formatSessionStamp(s.updatedAt || s.created);
    const hits = (s.hits || [])
      .map(hit => `<div class="search-snippet">${highlightSearchWords(hit.snippet || '', words)}</div>`)
      .join('');
    return `<div class="session-item search-result" data-sid="${escapeAttr(String(s.id || ''))}">
      <div class="search-head">
        <span class="session-icon">💬</span>
        <span class="session-label" title="${escapeAttr(s.firstMessage || labelText)}">${escapeHtml(labelText)}</span>
        ${stamp ? `<span class="session-time">${escapeHtml(stamp)}</span>` : ''}
      </div>
      ${hits}
    </div>`;
  }).join('');
}

async function runSessionSearch() {
  const query = sidebarSearch.value.trim();
  const seq = ++sessionSearchSeq;
  if (!query) {
    renderSessionList(state.sessions || []);
    return;
  }
  sessionList.innerHTML = `<div class="session-empty">${escapeHtml(t('sessions.searching'))}</div>`;
  try {
    const results = await apiJSON('GET',
      `api/sessions/search?q=${encodeURIComponent(query)}&limit=40`);
    if (seq !== sessionSearchSeq) return; // a newer keystroke already won
    renderSessionSearchResults(Array.isArray(results) ? results : [], query);
  } catch (err) {
    if (seq !== sessionSearchSeq) return;
    sessionList.innerHTML = `<div class="session-empty">${escapeHtml(t('sessions.searchFailed', { message: err.message }))}</div>`;
  }
}

function scheduleSessionSearch() {
  clearTimeout(sessionSearchTimer);
  sessionSearchTimer = setTimeout(runSessionSearch, SEARCH_DEBOUNCE_MS);
}

// Opening a hit also drops the reader on the first match inside the transcript,
// using the in-conversation find bar. Selecting text that is already on screen
// should not make them search again by hand.
async function openSessionSearchResult(sid) {
  const word = sidebarSearch.value.trim().split(/\s+/)[0] || '';
  sidebarSearch.value = '';
  sessionSearchSeq += 1;
  // Restore the list here rather than relying on switchSession: opening the
  // session that is already active returns early and would leave the reader
  // looking at results for a query the box no longer contains.
  renderSessionList(state.sessions || []);
  await switchSession(sid);
  if (word.length >= 2) find.openWith(word);
}

sidebarSearch?.addEventListener('input', scheduleSessionSearch);
sidebarSearch?.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !sidebarSearch.value) return;
  event.stopPropagation();
  sidebarSearch.value = '';
  sessionSearchSeq += 1;
  renderSessionList(state.sessions || []);
});
sessionList.addEventListener('click', (event) => {
  const row = event.target.closest('.search-result[data-sid]');
  if (!row) return;
  openSessionSearchResult(row.dataset.sid);
});

// History is global: pi stores sessions per working directory, so every
// session carries the project it was started in. The sidebar groups by it, and
// the transcript notes it when it is not this server's directory.
function sessionProjectTag(session) {
  const cwd = session?.cwd || '';
  if (!cwd) return null;
  return {
    name: cwd.split('/').filter(Boolean).pop() || cwd,
    missing: session.cwdExists === false,
    cwd,
    current: cwd === (state.workspace?.cwd || ''),
  };
}

function sessionProjectTitle(tag) {
  if (!tag) return '';
  return tag.missing ? `${tag.cwd} (${t('sessions.cwdMissing')})` : tag.cwd;
}

// Sidebar-sized timestamp: the time for today, the date for anything older.
// Full value stays in the tooltip. Language-neutral (Intl only), so it needs
// no i18n strings.
function formatSessionStamp(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const locale = getLocale();
  const now = new Date();
  try {
    if (date.toDateString() === now.toDateString()) {
      return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
    }
    const sameYear = date.getFullYear() === now.getFullYear();
    return new Intl.DateTimeFormat(locale, {
      month: 'numeric',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    }).format(date);
  } catch {
    return date.toLocaleDateString();
  }
}

function renderSessionList(sessions) {
  if (!sessions || sessions.length === 0) {
    sessionList.innerHTML = `<div class="session-item" style="opacity:0.5">${escapeHtml(t('sessions.empty'))}</div>`;
    return;
  }
  // Time-ordered across every project, so instead of tagging each row with its
  // project (69 badges is noise) the list is broken by a small caption whenever
  // the project changes.
  let prevCwd = null;
  sessionList.innerHTML = sessions.map(s => {
    // label already carries the best available title: a name the user set,
    // otherwise the generated one. Falling back to the first message is what
    // every session did before titles existed.
    const labelText = s.label || (s.firstMessage || '').slice(0, 50) || String(s.id || '').slice(0, 8);
    const label = escapeHtml(labelText);
    const tooltip = [s.label, s.firstMessage].filter(Boolean).join('\n') || String(s.id || '');
    const active = s.id === state.sessionId ? ' active' : '';
    const stampSource = s.updatedAt || s.created;
    const stamp = formatSessionStamp(stampSource);
    const stampDate = stampSource ? new Date(stampSource) : null;
    const stampTitle = stampDate && !Number.isNaN(stampDate.getTime())
      ? ` title="${escapeAttr(stampDate.toLocaleString(getLocale()))}"`
      : '';
    const tag = sessionProjectTag(s);
    let group = '';
    if (tag && tag.cwd !== prevCwd) {
      prevCwd = tag.cwd;
      const classes = ['session-group'];
      if (tag.missing) classes.push('missing');
      if (tag.current) classes.push('current');
      group = `<div class="${classes.join(' ')}" title="${escapeAttr(sessionProjectTitle(tag))}">${escapeHtml(tag.name)}</div>`;
    } else if (!tag && prevCwd !== null) {
      prevCwd = null;
    }
    return `${group}
      <div class="session-item${active}" data-sid="${s.id}" onclick="switchSession('${s.id}')">
        <span class="session-icon">💬</span>
        <span class="session-label" title="${escapeAttr(tooltip)}">${label}</span>
        ${stamp ? `<span class="session-time"${stampTitle}>${escapeHtml(stamp)}</span>` : ''}
        <button class="session-rename" onclick="startRenameSession(event, '${s.id}')" title="${escapeAttr(t('sessions.rename'))}" aria-label="${escapeAttr(t('sessions.rename'))}">✎</button>
        <button class="session-delete" onclick="deleteSession(event, '${s.id}')" title="${escapeAttr(t('sessions.delete'))}">×</button>
      </div>`;
  }).join('');
}

// Renaming happens in place: the label becomes an input, Enter or blur saves,
// Escape cancels. The new name goes to the server as a pi `session_info` entry,
// so it also shows up in the TUI, and it outranks any generated title.
window.startRenameSession = function (event, sid) {
  event.stopPropagation();
  const item = event.target.closest('.session-item');
  const labelEl = item?.querySelector('.session-label');
  if (!labelEl) return;
  // A second click on the pencil while the input is already open must not
  // replace the half-typed value with a fresh input.
  if (item.querySelector('.session-rename-input')) return;
  const session = (state.sessions || []).find(x => x.id === sid);
  const current = session?.label || '';
  const input = document.createElement('input');
  input.className = 'session-rename-input';
  input.value = current;
  input.placeholder = t('sessions.renamePlaceholder');
  input.maxLength = 60;
  input.setAttribute('aria-label', t('sessions.rename'));
  labelEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const next = input.value.replace(/\s+/g, ' ').trim();
    if (!save || next === current) {
      await loadSessionList();
      return;
    }
    try {
      await apiJSON('PATCH', `api/sessions/${sid}/title`, { title: next });
    } catch (err) {
      showError(t('sessions.renameFailed', { message: err.message }));
    }
    await loadSessionList();
  };
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
};

/* ── Sidebar width ────────────────────────────────────────────────────────
 * Desktop only: drag the right edge, or focus the handle and use the arrow
 * keys. The width is remembered in localStorage; double-click resets it.
 * Below 900px the sidebar is an off-canvas drawer with a fixed width.
 */
const SIDEBAR_WIDTH_KEY = 'fidere-sidebar-width';
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 560;
const SIDEBAR_DEFAULT_WIDTH = 260;
const SIDEBAR_DRAWER_BREAKPOINT = 900;

function clampSidebarWidth(value) {
  const width = Math.round(Number(value));
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width));
}

function setSidebarWidth(value, { persist = false } = {}) {
  if (!sidebar) return;
  const width = clampSidebarWidth(value);
  sidebar.style.width = `${width}px`;
  if (persist) {
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width)); } catch {}
  }
  return width;
}

function restoreSidebarWidth() {
  let stored = null;
  try { stored = localStorage.getItem(SIDEBAR_WIDTH_KEY); } catch {}
  if (stored) setSidebarWidth(stored);
}

function initSidebarResizer() {
  const resizer = $('#sidebarResizer');
  if (!resizer || !sidebar) return;
  restoreSidebarWidth();

  let startX = 0;
  let startWidth = 0;
  let activePointer = null;

  const stop = () => {
    if (activePointer === null) return;
    activePointer = null;
    document.body.classList.remove('sidebar-resizing');
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(sidebar.getBoundingClientRect().width))); } catch {}
  };

  resizer.addEventListener('pointerdown', (event) => {
    if (window.innerWidth <= SIDEBAR_DRAWER_BREAKPOINT) return;
    if (event.button !== 0) return;
    event.preventDefault();
    activePointer = event.pointerId;
    startX = event.clientX;
    startWidth = sidebar.getBoundingClientRect().width;
    document.body.classList.add('sidebar-resizing');
    try { resizer.setPointerCapture(event.pointerId); } catch {}
  });

  resizer.addEventListener('pointermove', (event) => {
    if (activePointer === null || event.pointerId !== activePointer) return;
    setSidebarWidth(startWidth + (event.clientX - startX));
  });

  resizer.addEventListener('pointerup', stop);
  resizer.addEventListener('pointercancel', stop);
  resizer.addEventListener('lostpointercapture', stop);

  // Double-click returns to the default, like most editor splitters.
  resizer.addEventListener('dblclick', (event) => {
    event.preventDefault();
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH, { persist: true });
  });

  // Keyboard access: arrows nudge, Home resets.
  resizer.addEventListener('keydown', (event) => {
    const current = sidebar.getBoundingClientRect().width;
    const step = event.shiftKey ? 48 : 16;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setSidebarWidth(current - step, { persist: true });
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setSidebarWidth(current + step, { persist: true });
    } else if (event.key === 'Home') {
      event.preventDefault();
      setSidebarWidth(SIDEBAR_DEFAULT_WIDTH, { persist: true });
    }
  });

  // A stored width from a wide window must not overflow a narrow one.
  window.addEventListener('resize', () => {
    if (window.innerWidth <= SIDEBAR_DRAWER_BREAKPOINT) return;
    const max = Math.min(SIDEBAR_MAX_WIDTH, Math.round(window.innerWidth * 0.6));
    const current = sidebar.getBoundingClientRect().width;
    if (current > max) setSidebarWidth(max, { persist: true });
  });
}

// ── Session loading: cache first, then revalidate ─────────────────────────
// A switch used to cost three round trips (the transcript, a second full copy
// of the transcript inside loadModelInfo, and the whole session list) with no
// caching at all — on a remote server every click re-downloaded megabytes.
// Now a session opened once in this tab is repainted from memory immediately
// and revalidated in the background; the server answers an unchanged session
// with 304. The sidebar highlight moves at once and a first visit shows a
// loading row instead of an inch of nothing.
const SESSION_CACHE_LIMIT = 12;
const sessionCache = new Map();   // sid -> { data, at }
const commandsCache = new Map();  // sid -> slash commands
let switchSeq = 0;

function rememberSessionData(data) {
  if (!data?.sessionId) return;
  sessionCache.delete(data.sessionId);
  sessionCache.set(data.sessionId, { data, at: Date.now() });
  while (sessionCache.size > SESSION_CACHE_LIMIT) {
    sessionCache.delete(sessionCache.keys().next().value);
  }
}

function sameSessionSnapshot(a, b) {
  if (!a || !b) return false;
  if (Boolean(a.isStreaming) !== Boolean(b.isStreaming)) return false;
  const am = a.messages || [];
  const bm = b.messages || [];
  if (am.length !== bm.length) return false;
  const al = am[am.length - 1];
  const bl = bm[bm.length - 1];
  return (al?.id || '') === (bl?.id || '')
    && (al?.timestamp || '') === (bl?.timestamp || '')
    && String(al?.content || '').length === String(bl?.content || '').length
    && (a.model || '') === (b.model || '')
    && (a.cwd || '') === (b.cwd || '');
}

function markActiveSessionInSidebar(sid) {
  $$('.session-item', sessionList).forEach((el) => {
    el.classList.toggle('active', el.dataset.sid === sid);
  });
}

function renderSessionLoading() {
  $$('.msg', chatMessages).forEach((el) => el.remove());
  chatMessages.querySelector('.load-earlier')?.remove();
  chatMessages.querySelector('.welcome')?.remove();
  let el = chatMessages.querySelector('.session-loading');
  if (!el) {
    el = document.createElement('div');
    el.className = 'session-loading';
    el.setAttribute('role', 'status');
    el.innerHTML = '<span class="working-spinner" aria-hidden="true"></span><span class="session-loading-text"></span>';
    chatMessages.appendChild(el);
  }
  el.querySelector('.session-loading-text').textContent = t('chat.loadingSession');
}

function applyModelInfo(data) {
  const modelName = data.model || 'unknown';
  state.currentModel = data.currentModel || { provider: '', id: modelName, name: modelName };
  sidebarModel.textContent = t('sessions.modelLabel', { model: modelName });
  updateSessionNotice(data.modelFallbackMessage, data.cwd);
  renderAttachmentTray();
}

// Paint one session payload (fresh from the server or from the cache).
function applySessionData(data, { forceScroll = true } = {}) {
  const sid = data.sessionId;
  state.sessionId = sid;
  state.messages = data.messages || [];
  state.isStreaming = Boolean(data.isStreaming);
  rememberSessionData(data);
  chatMessages.querySelector('.session-loading')?.remove();
  renderAttachmentTray();
  updateSendState();
  renderAllMessages({ forceScroll });
  closeSlashMenu();
  applyModelInfo(data);
  setStreaming(state.isStreaming);
  if (state.isStreaming) {
    // Reattached to a turn that is still running: keep its details open so
    // the reasoning/tools stay followable, matching a live send.
    const lastMsg = state.messages[state.messages.length - 1];
    const groups = $$('.msg-assistant:not(.msg-working-placeholder)');
    const lastGroup = groups[groups.length - 1];
    if (lastMsg?.role === 'assistant' && lastGroup) {
      setMessageDetailsCollapsed(lastGroup, false);
    }
    showNotice(t('sessions.stillGenerating'));
    if (!chatMessages.querySelector('.msg-working-placeholder')) appendWorkingMessage();
    startSessionPoll(sid);
  } else {
    stopSessionPoll();
  }
}

function restoreSessionCommands(sid) {
  invalidateSessionCommands();
  const cached = commandsCache.get(sid);
  if (cached) {
    state.commands = cached;
    state.commandsSessionId = sid;
  }
  ensureCommands();
}

window.switchSession = async function (sid) {
  if (sid === state.sessionId) return;
  const seq = ++switchSeq;
  closeSidebar();
  state.editing = null;
  renderEditBanner();
  stopSessionPoll();
  state.sessionId = sid;            // highlight at once, before any network wait
  markActiveSessionInSidebar(sid);
  state.pendingAttachments = [];
  state.uploading = 0;
  renderAttachmentTray();
  closeSlashMenu();
  restoreSessionCommands(sid);

  const cached = sessionCache.get(sid);
  if (cached) {
    applySessionData(cached.data, { forceScroll: true });
  } else {
    state.messages = [];
    state.isStreaming = false;
    setStreaming(false);
    updateSendState();
    renderSessionLoading();
  }
  // A brand-new session's generated title arrives after this list was built.
  scheduleTitleRefresh();

  try {
    const data = await apiJSON('GET', `api/sessions/${sid}`);
    if (seq !== switchSeq || state.sessionId !== sid) return; // a later click won
    // The server answers 304 for an unchanged session and the browser hands
    // back the cached body: nothing to repaint when it matches what is shown.
    if (cached && sameSessionSnapshot(cached.data, data)) {
      rememberSessionData(data);
    } else {
      applySessionData(data);
    }
  } catch (err) {
    if (seq !== switchSeq || state.sessionId !== sid) return;
    console.error('Failed to switch session:', err);
    if (!cached) {
      chatMessages.querySelector('.session-loading')?.remove();
      showError(t('err.loadSession', { message: err.message }));
    }
  }
};

window.deleteSession = async function (e, sid) {
  e.stopPropagation();
  if (!confirm(t('sessions.confirmDelete'))) return;
  try {
    await api('DELETE', `api/sessions/${sid}`);
    sessionCache.delete(sid);
    commandsCache.delete(sid);
    if (sid === state.sessionId) {
      state.sessionId = null;
      state.messages = [];
      renderAllMessages();
      await createNewSession();
    }
    await loadSessionList();
  } catch (err) {
    console.error('Failed to delete session:', err);
  }
};

async function createNewSession() {
  closeSidebar();
  state.editing = null;
  renderEditBanner();
  try {
    const data = await apiJSON('POST', 'api/sessions');
    stopSessionPoll();
    setStreaming(false);
    state.pendingAttachments = [];
    state.uploading = 0;
    renderAttachmentTray();
    restoreSessionCommands(data.sessionId);
    applySessionData(data);
    await loadSessionList();
  } catch (err) {
    console.error('Failed to create session:', err);
    showError(t('err.createSession'));
  }
}

// ── Resume session picker ──────────────────────────────────────────────────

async function openSessionPicker() {
  state.sessionPickerSessions = [];
  sessionSearch.value = '';
  sessionPickerList.innerHTML = `<div class="modal-loading">${escapeHtml(t('sessions.loading'))}</div>`;
  sessionModal.classList.remove('hidden');
  sessionSearch.focus();

  try {
    const sessions = await apiJSON('GET', 'api/sessions');
    state.sessionPickerSessions = Array.isArray(sessions) ? sessions : [];
    renderSessionPicker();
  } catch (err) {
    sessionPickerList.innerHTML = `<div class="modal-error">${escapeHtml(t('sessions.loadFailed', { message: err.message }))}</div>`;
  }
}

function renderSessionPicker() {
  const query = sessionSearch.value.trim().toLowerCase();
  const sessions = (state.sessionPickerSessions || []).filter((s) => {
    if (!query) return true;
    return `${s.label || ''} ${s.firstMessage || ''} ${s.id || ''} ${s.cwd || ''}`.toLowerCase().includes(query);
  });

  if (!sessions.length) {
    sessionPickerList.innerHTML = `<div class="modal-empty">${escapeHtml(t('sessions.noMatch'))}</div>`;
    return;
  }

  sessionPickerList.innerHTML = sessions.map((s) => {
    const label = s.label || s.firstMessage || String(s.id || '').slice(0, 12);
    const date = s.updatedAt ? new Date(s.updatedAt) : null;
    const updated = date && !Number.isNaN(date.getTime()) ? date.toLocaleString(getLocale()) : '';
    const tag = sessionProjectTag(s);
    const project = tag ? ` · ${tag.name}${tag.missing ? ' (⚠)' : ''}` : '';
    const meta = `${t('sessions.count', { count: s.messageCount || 0 })}${project}${updated ? ' · ' + updated : ''}`;
    const active = s.id === state.sessionId ? ' active' : '';
    return `<button type="button" class="resume-item${active}" data-sid="${escapeHtml(s.id)}">
      <span class="resume-icon">💬</span>
      <span class="resume-main">
        <span class="resume-label">${escapeHtml(label)}</span>
        <span class="resume-meta">${escapeHtml(meta)}</span>
      </span>
    </button>`;
  }).join('');
}

function closeSessionPicker() {
  sessionModal.classList.add('hidden');
  promptInput.focus();
}

// Two things about a reopened session can surprise the reader, and both are
// stated above the transcript once per session per page load: it may run on a
// different model than the one recorded in its file (the old one was removed or
// lost its key, and the replacement can cost several times more per token), and
// it may run in a different project directory than this server.
function updateSessionNotice(message, sessionCwd) {
  const notes = [];
  const workspaceCwd = state.workspace?.cwd;
  if (sessionCwd && workspaceCwd && sessionCwd !== workspaceCwd) {
    notes.push(t('sessions.runsIn', { path: sessionCwd }));
  }
  if (message) notes.push(message);
  if (!notes.length) {
    sessionNotice.classList.add('hidden');
    sessionNoticeText.textContent = '';
    return;
  }
  if (state.noticeSessionId === state.sessionId) return;
  state.noticeSessionId = state.sessionId;
  sessionNoticeText.textContent = notes.join(' · ');
  sessionNotice.classList.remove('hidden');
}

// ── Message rendering ─────────────────────────────────────────────────────

function captureMessageOpenState() {
  const tools = new Map();
  const thinking = new Map();
  const groups = new Map();

  $$('.msg', chatMessages).forEach(msgEl => {
    const msgId = msgEl.dataset.id;
    if (!msgId) return;

    if (msgEl.classList.contains('msg-assistant')) {
      groups.set(msgId, msgEl.classList.contains('details-collapsed'));
    }

    msgEl.querySelectorAll('.tool-block').forEach(block => {
      const toolId = block.dataset.toolId;
      if (!toolId) return;
      tools.set(`tool:${msgId}:${toolId}`, !!block.querySelector('.tool-body')?.classList.contains('open'));
    });

    msgEl.querySelectorAll('.thinking-block').forEach((block, index) => {
      thinking.set(`thinking:${msgId}:${index}`, !!block.querySelector('.thinking-body')?.classList.contains('open'));
    });
  });

  return { tools, thinking, groups };
}

function restoreMessageOpenState(state) {
  if (!state) return;
  const { tools, thinking, groups } = state;

  $$('.msg', chatMessages).forEach(msgEl => {
    const msgId = msgEl.dataset.id;
    if (!msgId) return;

    if (groups?.has(msgId)) {
      msgEl.classList.toggle('details-collapsed', groups.get(msgId));
    }

    msgEl.querySelectorAll('.tool-block').forEach(block => {
      const toolId = block.dataset.toolId;
      const key = `tool:${msgId}:${toolId}`;
      if (!toolId || !tools.has(key)) return;
      const open = tools.get(key);
      block.querySelector('.tool-header')?.classList.toggle('open', open);
      block.querySelector('.tool-body')?.classList.toggle('open', open);
    });

    msgEl.querySelectorAll('.thinking-block').forEach((block, index) => {
      const key = `thinking:${msgId}:${index}`;
      if (!thinking.has(key)) return;
      const open = thinking.get(key);
      block.querySelector('.thinking-header')?.classList.toggle('open', open);
      block.querySelector('.thinking-body')?.classList.toggle('open', open);
    });
  });

  $$('.msg-assistant', chatMessages).forEach(msgEl => refreshMessageDetails(msgEl));
}

// A long session renders its tail first instead of every message at once.
// Building hundreds of bubbles (and pulling in every picture) is what made
// opening a big history slow. The reader almost always wants the end of the
// transcript; the button at the top pulls in the previous page when they
// scroll up. Searching (⌘F) expands everything first, because find.js walks
// the DOM and would otherwise skip the collapsed part of the history.
const RENDER_PAGE_SIZE = 40;
let renderedStart = 0;
// True while older messages are being prepended: appendMessage must not treat
// them as new output and light up the jump-to-latest button.
let loadingEarlier = false;

function updateLoadEarlierButton() {
  let el = chatMessages.querySelector('.load-earlier');
  if (renderedStart <= 0) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.className = 'load-earlier';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-load-earlier';
    btn.addEventListener('click', loadEarlierMessages);
    el.appendChild(btn);
  }
  chatMessages.prepend(el);
  el.querySelector('.btn-load-earlier').textContent = t('chat.loadEarlier', { count: renderedStart });
}

function loadEarlierMessages() {
  const oldStart = renderedStart;
  if (oldStart <= 0) return;
  const previousHeight = chatMessages.scrollHeight;
  const previousTop = chatMessages.scrollTop;
  chatMessages.querySelector('.load-earlier')?.remove();

  // Move the rendered nodes aside without destroying them: listeners, open
  // tool blocks and already decoded pictures stay as the reader left them.
  const existing = document.createDocumentFragment();
  while (chatMessages.firstChild) existing.appendChild(chatMessages.firstChild);

  let nextStart = Math.max(0, oldStart - RENDER_PAGE_SIZE);
  // Never cut through a turn: consecutive assistant steps merge into one
  // bubble, and starting in the middle of one leaves two avatars for one reply.
  while (nextStart > 0 && state.messages[nextStart].role === 'assistant') nextStart -= 1;

  loadingEarlier = true;
  try {
    for (let i = nextStart; i < oldStart; i += 1) appendMessage(state.messages[i]);
  } finally {
    loadingEarlier = false;
  }
  chatMessages.appendChild(existing);
  renderedStart = nextStart;
  updateLoadEarlierButton();

  if (stickToBottom) {
    scrollToBottom(true);
  } else {
    // Keep the reader's place: the transcript just got taller above them.
    chatMessages.scrollTop = previousTop + (chatMessages.scrollHeight - previousHeight);
    lastScrollTop = chatMessages.scrollTop;
    hasNewOutput = false;
    updateScrollBottomButton();
  }
  ruler?.markOffsetsDirty();
  ruler?.scheduleUpdate();
}

function renderAllMessages({ forceScroll = true, expandAll = false } = {}) {
  const previousScrollTop = chatMessages.scrollTop;
  const wasStick = stickToBottom;
  const openState = captureMessageOpenState();

  // Remove existing messages
  const existing = $$('.msg', chatMessages);
  existing.forEach(el => el.remove());
  chatMessages.querySelector('.load-earlier')?.remove();
  chatMessages.querySelector('.session-loading')?.remove();

  // Show the welcome screen for an empty session; remove it otherwise.
  const welcome = $('.welcome', chatMessages);
  if (state.messages.length > 0) {
    welcome?.remove();
  } else if (!welcome && welcomeTemplate) {
    chatMessages.appendChild(welcomeTemplate.cloneNode(true));
  }

  const total = state.messages.length;
  renderedStart = expandAll ? 0 : Math.max(0, total - RENDER_PAGE_SIZE);
  // Start the slice at the beginning of a turn (a user message or a summary),
  // for the same reason loadEarlierMessages never starts on an assistant step.
  while (renderedStart > 0 && state.messages[renderedStart].role === 'assistant') renderedStart -= 1;
  for (let i = renderedStart; i < total; i += 1) {
    appendMessage(state.messages[i]);
  }
  updateLoadEarlierButton();

  restoreMessageOpenState(openState);
  updateSidebarUsage();

  if (forceScroll || wasStick) {
    // A freshly rendered transcript should open at the latest message.
    scrollToBottom(true);
  } else {
    // A background refresh (e.g. stream finished while reading history) must
    // keep the reader where they were; scroll events will re-evaluate stick.
    chatMessages.scrollTop = previousScrollTop;
    markNewOutput();
  }
}

// Find (⌘F) walks the rendered DOM, so anything not rendered yet would be
// silently skipped. Render the full transcript once before searching.
function ensureAllMessagesRendered() {
  if (renderedStart <= 0) return;
  const previousTop = chatMessages.scrollTop;
  renderAllMessages({ forceScroll: false, expandAll: true });
  if (stickToBottom) {
    scrollToBottom(true);
  } else {
    chatMessages.scrollTop = previousTop;
    lastScrollTop = chatMessages.scrollTop;
  }
}

// ── Streaming ─────────────────────────────────────────────────────────────

// How long a prompt stream may go silent before we ask the server whether the
// turn is actually over. A long tool call is silent too, so this only checks
// the session; it never cancels a running turn.
const STREAM_STALL_MS = Number(window.__piStreamStallMs) > 0 ? Number(window.__piStreamStallMs) : 45000;
let liveStreamCheck = null;

document.addEventListener('visibilitychange', () => {
  // A background tab can stop draining a response for a long time. On return,
  // check at once instead of waiting out another stall window.
  if (document.visibilityState === 'visible') liveStreamCheck?.(true);
});

function setStreaming(streaming) {
  state.isStreaming = streaming;
  btnSend.classList.toggle('hidden', streaming);
  btnAbort.classList.toggle('hidden', !streaming);
  promptInput.disabled = streaming;
  updateSendState();
}

// When returning to a session whose backend is still generating, the original
// SSE connection is attached to DOM nodes that no longer exist. Poll until it
// finishes, then reload the completed messages.
let sessionPollTimer = null;
let sessionPollSid = null;

function stopSessionPoll() {
  if (sessionPollTimer) clearInterval(sessionPollTimer);
  sessionPollTimer = null;
  sessionPollSid = null;
}

function startSessionPoll(sid) {
  stopSessionPoll();
  sessionPollSid = sid;
  sessionPollTimer = setInterval(async () => {
    if (state.sessionId !== sid) {
      stopSessionPoll();
      return;
    }
    try {
      // One second apart, so poll the few-byte status and only pull the
      // transcript once the turn is over.
      const status = await sessionStatus(sid);
      if (state.sessionId !== sid) {
        stopSessionPoll();
        return;
      }
      if (status.isStreaming) return;
      stopSessionPoll();
      const data = await apiJSON('GET', `api/sessions/${sid}`);
      if (state.sessionId !== sid) return;
      state.messages = data.messages || [];
      rememberSessionData(data);
      renderAllMessages({ forceScroll: false });
      setStreaming(false);
      await loadSessionList();
    } catch (err) {
      // A deleted session will never finish: stop instead of polling forever.
      if (err.status === 404) {
        stopSessionPoll();
        setStreaming(false);
        await loadSessionList();
        return;
      }
      // Other transient failures should not freeze the UI; keep polling.
    }
  }, 1000);
}

async function sendPrompt(message, options = {}) {
  if (state.isStreaming || state.uploading > 0) return;
  const sid = state.sessionId;
  const retryAttachments = Array.isArray(options.attachments) ? options.attachments : null;
  const attachments = (retryAttachments || state.pendingAttachments).slice();
  if (!message.trim() && attachments.length === 0) return;

  if (state.editing && !options.skipEdit) {
    const edit = state.editing;
    try {
      const result = await apiJSON('POST', `api/sessions/${edit.sessionId}/branch`, {
        entryId: edit.entryId,
      });
      state.editing = null;
      renderEditBanner();
      await switchSession(result.sessionId);
      showNotice(t('notice.branch'));
      return sendPrompt(message, { ...options, skipEdit: true });
    } catch (err) {
      showError(t('err.branchFailed', { message: err.message }));
      return;
    }
  }

  chatMessages.querySelectorAll('.msg-error').forEach(el => el.remove());

  const images = attachments
    .filter((a) => attachmentIsImage(a) && a.data)
    .map((a) => ({ type: 'image', mimeType: a.inlineMime || a.mimeType, data: a.data }));
  const modelMessage = buildAttachmentMessage(message, attachments);

  // Remove welcome
  const welcome = $('.welcome', chatMessages);
  if (welcome) welcome.remove();

  // Add user message to UI and state. The content marker carries the attachment
  // metadata so the cards survive a session reload.
  const userMsg = {
    id: 'user_' + Date.now(),
    role: 'user',
    content: modelMessage,
    images: attachments
      .filter(attachmentIsImage)
      .map((a) => ({ mimeType: a.mimeType, dataUrl: a.url || (a.data ? `data:${a.mimeType};base64,${a.data}` : '') })),
    toolCalls: [],
    thinking: '',
    timestamp: new Date().toISOString(),
  };
  state.messages.push(userMsg);
  appendMessage(userMsg);
  // Sending a prompt is an explicit jump to the latest output.
  scrollToBottom(true);

  // Clear the composer for a normal send. A retry keeps whatever the user
  // has typed in the meantime.
  if (!retryAttachments) {
    promptInput.value = '';
    state.pendingAttachments = [];
    renderAttachmentTray();
    autoResize();
    updateSendState();
  }

  // Start streaming
  setStreaming(true);

  // Add placeholder assistant message
  const assistantMsg = {
    id: 'assistant_' + Date.now(),
    role: 'assistant',
    content: '',
    toolCalls: [],
    thinking: '',
    timestamp: new Date().toISOString(),
  };
  state.messages.push(assistantMsg);
  const assistantEl = appendMessage(assistantMsg);
  // A reply that is being generated stays expanded so thinking and tool calls
  // can be followed live. It collapses automatically when the turn ends.
  setMessageDetailsCollapsed(assistantEl, false);
  const msgContentEl = $('.msg-content', assistantEl);

  // Keep the streamed content in its own container so the Working indicator
  // can live below it and survive every innerHTML rebuild.
  const msgStepsEl = $('.msg-steps', assistantEl) || msgContentEl;
  const contentEl = document.createElement('div');
  contentEl.className = 'msg-stream';
  msgStepsEl.appendChild(contentEl);

  const workingEl = document.createElement('div');
  workingEl.className = 'working-indicator';
  workingEl.setAttribute('role', 'status');
  workingEl.setAttribute('aria-live', 'polite');
  workingEl.innerHTML = WORKING_INDICATOR_INNER;
  msgStepsEl.appendChild(workingEl);

  // Streaming state
  let currentText = '';
  let currentThinking = '';
  let activeThinkingText = '';
  let toolBlocks = []; // { id, name, input, result, isError, el }
  let thinkingBlockEl = null;
  let thinkingBodyEl = null;
  let activeToolBlock = null;
  let activeToolBody = null;

  scrollToBottom();

  // One controller per turn, so a stalled socket can be dropped from the
  // watchdog (and the abort button has something to fall back on).
  const controller = new AbortController();
  state.currentStream = controller;
  state.streamSid = sid;

  let streamCtx = null;
  let requestStarted = false;
  let responseStarted = false;
  let httpError = false;
  let recoverAfterDisconnect = false;
  let removeOptimistic = false;

  let streamSeenAt = Date.now();
  let settled = false;
  let watchdog = 0;

  // The turn is over. This is called from the `done` event as well as from the
  // end of the response, because a long turn can finish server-side while the
  // last bytes of this response never arrive: a background tab or a throttled
  // socket stops draining it, so waiting only for EOF left the composer
  // disabled forever even though the session was complete.
  function settleTurn() {
    if (settled) return;
    settled = true;
    clearInterval(watchdog);
    if (liveStreamCheck === checkStalled) liveStreamCheck = null;
    if (state.sessionId !== sid || recoverAfterDisconnect) return;

    if (assistantEl.isConnected) {
      if (streamCtx) flushAssistantContentRender(contentEl, streamCtx);

      // Finalize assistant message in state
      const lastMsg = state.messages[state.messages.length - 1];
      if (lastMsg && lastMsg.role === 'assistant') {
        lastMsg.content = currentText;
        lastMsg.thinking = currentThinking;
        lastMsg.toolCalls = toolBlocks.map(tb => ({
          id: tb.id,
          name: tb.name,
          input: tb.input || {},
          result: tb.result ?? null,
          isError: tb.isError || false,
        }));
      }

      // Remove streaming cursor / working indicator
      contentEl?.querySelector('.streaming-cursor')?.classList.remove('streaming-cursor');
      workingEl.remove();

      // The turn is over: fold the reasoning and tool output away so the
      // transcript reads as a plain question/answer log.
      setMessageDetailsCollapsed(assistantEl, true);
    }
    setStreaming(false);
  }

  // A long tool call is silent too, so this never cancels a turn: it asks the
  // server, and only recovers when the server says the turn is over.
  async function checkStalled(force = false) {
    if (settled || !responseStarted || recoverAfterDisconnect) return;
    if (state.sessionId !== sid) return;
    if (!force && Date.now() - streamSeenAt < STREAM_STALL_MS) return;
    // Cheap status first: the transcript below can be megabytes.
    const status = await sessionStatus(sid).catch(() => null);
    if (!status || settled) return;
    if (status.isStreaming) {
      streamSeenAt = Date.now();
      return;
    }
    const data = await apiJSON('GET', `api/sessions/${sid}`).catch(() => null);
    if (!data || settled) return;
    settled = true;
    clearInterval(watchdog);
    if (liveStreamCheck === checkStalled) liveStreamCheck = null;
    try { controller.abort(); } catch {}
    if (state.sessionId !== sid) return;
    // The server has the finished turn: show it instead of the half-streamed one.
    state.messages = data.messages || [];
    rememberSessionData(data);
    renderAllMessages({ forceScroll: false });
    setStreaming(false);
    await loadSessionList();
    showNotice(t('notice.recovered'));
  }

  try {
    requestStarted = true;
    const res = await fetch(`api/sessions/${sid}/prompt`, {
      method: 'POST',
      headers: requestHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ message: modelMessage, images }),
      signal: controller.signal,
    });

    if (res.status === 401) showLogin();

    if (!res.ok) {
      httpError = true;
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    responseStarted = true;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    streamSeenAt = Date.now();
    watchdog = setInterval(() => checkStalled(), Math.max(2000, Math.round(STREAM_STALL_MS / 3)));
    liveStreamCheck = checkStalled;

    streamCtx = {
      sessionId: sid,
      contentEl, assistantEl, assistantMsg, userMsg, workingEl,
      onDone: settleTurn,
      get currentText() { return currentText; },
      set currentText(v) { currentText = v; },
      get currentThinking() { return currentThinking; },
      set currentThinking(v) { currentThinking = v; },
      get activeThinkingText() { return activeThinkingText; },
      set activeThinkingText(v) { activeThinkingText = v; },
      toolBlocks,
      get thinkingBlockEl() { return thinkingBlockEl; },
      set thinkingBlockEl(v) { thinkingBlockEl = v; },
      get thinkingBodyEl() { return thinkingBodyEl; },
      set thinkingBodyEl(v) { thinkingBodyEl = v; },
      get activeToolBlock() { return activeToolBlock; },
      set activeToolBlock(v) { activeToolBlock = v; },
      get activeToolBody() { return activeToolBody; },
      set activeToolBody(v) { activeToolBody = v; },
    };
    const parser = createSSEParser((type, data) => {
      streamSeenAt = Date.now();
      handleSSEEvent(type, data, streamCtx);
    });

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      streamSeenAt = Date.now();
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.end();
    settleTurn();
  } catch (err) {
    if (err.name === 'AbortError') {
      // User aborted, or the watchdog dropped a stalled socket.
      contentEl?.querySelector('.streaming-cursor')?.classList.remove('streaming-cursor');
    } else if (responseStarted || (requestStarted && !httpError)) {
      // The response stream broke mid-task (sleep, Wi-Fi change, proxy), or
      // the network failed before headers arrived. The agent may still be
      // running server-side; keep the working UI and reconcile with the
      // session once it finishes.
      recoverAfterDisconnect = true;
      showNotice(t('notice.connectionLost', { message: err.message }));
      startSessionPoll(sid);
    } else {
      // The server rejected the request before any stream started, so the
      // optimistic user message was never persisted. Remove it instead of
      // leaving a ghost message that disappears on the next reload.
      removeOptimistic = true;
      showError(err.message, () => sendPrompt(message, { attachments }));
    }
  } finally {
    if (state.currentStream === controller) {
      state.currentStream = null;
      state.streamSid = null;
    }

    if (removeOptimistic && state.sessionId === sid) {
      const removedIds = new Set([userMsg.id, assistantMsg.id]);
      state.messages = state.messages.filter(msg => !removedIds.has(msg.id));
      renderAllMessages({ forceScroll: false });
      setStreaming(false);
    }

    // The user may have switched sessions while this stream was running. Only
    // touch shared UI/state if this stream still owns the visible session.
    settleTurn();
    // A re-render can replace the assistant element mid-turn (a session
    // reload); never leave the composer disabled because the node settleTurn()
    // wanted to touch is gone.
    if (state.sessionId === sid && !recoverAfterDisconnect && !removeOptimistic) {
      setStreaming(false);
    }

    await loadSessionList();
  }
}

function findLiveToolBlock(contentEl, tb) {
  const live = [...contentEl.querySelectorAll('.tool-block')]
    .find(el => el.dataset.toolId === String(tb.id));
  return live || tb.el;
}

function handleSSEEvent(type, data, ctx) {
  // Ignore events from a session that was switched away from (or whose DOM
  // was replaced). Otherwise a background stream can scroll the new session
  // or corrupt its messages.
  if (ctx.sessionId !== state.sessionId || !ctx.contentEl?.isConnected) return;

  if (!stickToBottom) markNewOutput();

  const { contentEl } = ctx;

  switch (type) {
    case 'text': {
      // Close any open thinking block
      if (ctx.thinkingBlockEl) {
        ctx.thinkingBlockEl.querySelector('.thinking-body')?.classList.remove('open');
        ctx.thinkingBlockEl = null;
        ctx.thinkingBodyEl = null;
      }
      ctx.currentText += data.delta;
      scheduleAssistantContentRender(contentEl, ctx);
      break;
    }

    case 'thinking_start': {
      // Create thinking block
      const block = document.createElement('div');
      block.className = 'thinking-block';
      block.innerHTML = `
        <div class="thinking-header" onclick="toggleToolBlock(this.parentElement.querySelector('.thinking-body'))">
          <span>💭 ${escapeHtml(t('msg.details'))}</span>
          <span class="tool-chevron">▶</span>
        </div>
        <div class="thinking-body open"></div>`;
      contentEl.appendChild(block);
      ctx.thinkingBlockEl = block;
      ctx.thinkingBodyEl = block.querySelector('.thinking-body');
      ctx.activeThinkingText = '';
      refreshMessageDetails(ctx.assistantEl);
      scrollToBottom();
      break;
    }

    case 'thinking': {
      ctx.currentThinking += data.delta;
      ctx.activeThinkingText = (ctx.activeThinkingText || '') + data.delta;
      if (ctx.thinkingBodyEl) {
        // Show only this block's text; currentThinking still accumulates the
        // full reasoning for the persisted assistant message.
        ctx.thinkingBodyEl.textContent = ctx.activeThinkingText;
        scrollToBottom();
      }
      break;
    }

    case 'tool_start': {
      // Close thinking block
      if (ctx.thinkingBlockEl) {
        ctx.thinkingBlockEl.querySelector('.thinking-body')?.classList.remove('open');
        ctx.thinkingBlockEl = null;
        ctx.thinkingBodyEl = null;
      }

      const block = document.createElement('div');
      block.className = 'tool-block';
      block.dataset.toolId = data.toolCallId || '';
      block.innerHTML = `
        <div class="tool-header open" onclick="toggleToolBlock(this)">
          <span class="tool-icon">🔧</span>
          <span class="tool-name">${escapeHtml(data.toolName || t('tools.tool'))}</span>
          <span class="tool-status running">${escapeHtml(t('tools.running'))}</span>
          <span class="tool-chevron">▶</span>
        </div>
        <div class="tool-body open">
          <pre><code>${escapeHtml(JSON.stringify(data.input || {}, null, 2))}</code></pre>
        </div>`;
      contentEl.appendChild(block);
      ctx.activeToolBlock = block;
      ctx.activeToolBody = block.querySelector('.tool-body');
      ctx.toolBlocks.push({
        id: data.toolCallId,
        name: data.toolName,
        input: data.input,
        result: null,
        isError: false,
        el: block,
      });
      refreshMessageDetails(ctx.assistantEl);
      scrollToBottom();
      break;
    }

    case 'tool_update': {
      const tb = ctx.toolBlocks.find(t => t.id === data.toolCallId);
      if (!tb) break;
      const liveEl = findLiveToolBlock(contentEl, tb);
      const body = liveEl?.querySelector('.tool-body');
      if (!body) break;
      tb.el = liveEl;
      const output = data.output || data.delta || '';
      tb.streamOutput = output;
      let pre = body.querySelector('pre[data-type="output"]');
      if (!pre) {
        pre = document.createElement('pre');
        pre.dataset.type = 'output';
        const code = document.createElement('code');
        pre.appendChild(code);
        body.appendChild(pre);
      }
      const code = pre.querySelector('code');
      if (code) {
        // Event output is cumulative, so replace instead of appending. Keep
        // only the tail of very large outputs to avoid multi-megabyte text
        // nodes and expensive re-layouts.
        const MAX_STREAM_OUTPUT = 12000;
        const display = output.length > MAX_STREAM_OUTPUT
          ? t('tools.hidden', { count: output.length - MAX_STREAM_OUTPUT }) + '\n' + output.slice(-MAX_STREAM_OUTPUT)
          : output;
        tb.streamOutput = display;
        code.textContent = display;
        scrollToBottom();
      }
      break;
    }

    case 'tool_end': {
      const tb = ctx.toolBlocks.find(t => t.id === data.toolCallId);
      if (tb) {
        const liveEl = findLiveToolBlock(contentEl, tb);
        tb.el = liveEl;
        const status = liveEl?.querySelector('.tool-status');
        if (status) {
          if (data.isError) {
            status.className = 'tool-status error';
            status.textContent = t('tools.error');
            tb.isError = true;
          } else {
            status.className = 'tool-status success';
            status.textContent = t('tools.done');
          }
        }
        tb.result = data.output || '';
        tb.streamOutput = '';
        tb.images = data.images || [];

        // Add/replace result in body, reusing the streaming output node if any.
        const body = liveEl?.querySelector('.tool-body');
        if (body && data.output !== undefined) {
          let resultPre = body.querySelector('pre[data-type="result"]')
            || body.querySelector('pre[data-type="output"]');
          if (!resultPre) {
            resultPre = document.createElement('pre');
            const code = document.createElement('code');
            resultPre.appendChild(code);
            body.appendChild(resultPre);
          }
          resultPre.dataset.type = 'result';
          const code = resultPre.querySelector('code');
          if (code) code.textContent = String(data.output).slice(0, 8000);
        }

        // A tool that returned a picture: the live path has to draw it too, or
        // the image only appears after a reload.
        if (body && Array.isArray(data.images) && data.images.length
            && !body.querySelector('.tool-images')) {
          body.insertAdjacentHTML('beforeend', renderToolImages(data.images));
        }

        // Auto-toggle tool body
        const header = liveEl?.querySelector('.tool-header');
        if (header) {
          header.classList.remove('open');
          body?.classList.remove('open');
        }
      }
      ctx.activeToolBlock = null;
      ctx.activeToolBody = null;
      // The model now has the tool result and is working on the next step.
      showWorking(ctx);
      scrollToBottom();
      break;
    }

    case 'agent_start':
      showWorking(ctx);
      break;

    case 'message_start':
      if (ctx.thinkingBlockEl) {
        ctx.thinkingBlockEl.querySelector('.thinking-body')?.classList.remove('open');
        ctx.thinkingBlockEl = null;
        ctx.thinkingBodyEl = null;
        ctx.activeThinkingText = '';
      }
      showWorking(ctx);
      break;

    case 'agent_end':
      hideWorking(ctx);
      break;

    case 'message_end': {
      const usage = normalizeUsage(data.usage);
      if (ctx.assistantMsg) {
        if (usage) ctx.assistantMsg.usage = mergeUsage(ctx.assistantMsg.usage, usage);
        if (data.timestamp) ctx.assistantMsg.timestamp = data.timestamp;
      }
      if (ctx.assistantEl) updateMessageMeta(ctx.assistantEl);
      updateSidebarUsage();
      break;
    }

    case 'turn_end':
    case 'turn_start':
      break;

    case 'done':
      hideWorking(ctx);
      ctx.onDone?.();
      if (data.userEntryId && ctx.userMsg) {
        ctx.userMsg.entryId = data.userEntryId;
        refreshMessageEditButton(ctx.userMsg);
      }
      break;

    case 'warning':
      showNotice(data.message);
      break;

    case 'error':
      showError(data.error);
      break;
  }
}

const WORKING_INDICATOR_INNER = `
    <span class="working-spinner" aria-hidden="true"></span>
    <span class="working-text">${escapeHtml(t('working'))}</span>
    <span class="working-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>`;

function renderWorkingIndicator() {
  return `<div class="working-indicator" role="status" aria-live="polite">${WORKING_INDICATOR_INNER}</div>`;
}

// Standalone assistant bubble used when attaching to a session that is still
// generating in the background (its original stream is no longer connected).
function appendWorkingMessage() {
  const div = document.createElement('div');
  div.className = 'msg msg-assistant msg-working-placeholder';
  div.innerHTML = `<div class="msg-avatar">F</div><div class="msg-content">${renderWorkingIndicator()}</div>`;
  chatMessages.appendChild(div);
  scrollToBottom();
}

function showWorking(ctx) {
  if (!ctx?.workingEl) return;
  ctx.workingEl.classList.remove('hidden');
  scrollToBottom();
}

function hideWorking(ctx) {
  ctx?.workingEl?.classList.add('hidden');
}

let pendingStreamRender = null;

// Coalesce text deltas to at most one render per frame. Rebuilding the whole
// streamed message for every token is both O(n^2) and very layout-heavy.
function scheduleAssistantContentRender(contentEl, ctx) {
  if (pendingStreamRender?.contentEl === contentEl) return;
  if (pendingStreamRender) cancelAnimationFrame(pendingStreamRender.raf);
  pendingStreamRender = {
    contentEl,
    ctx,
    raf: requestAnimationFrame(() => {
      const job = pendingStreamRender;
      pendingStreamRender = null;
      if (job?.contentEl?.isConnected) updateAssistantContent(job.contentEl, job.ctx);
    }),
  };
}

function flushAssistantContentRender(contentEl, ctx) {
  if (pendingStreamRender?.contentEl === contentEl) {
    cancelAnimationFrame(pendingStreamRender.raf);
    pendingStreamRender = null;
  }
  if (contentEl?.isConnected) updateAssistantContent(contentEl, ctx);
}

function updateAssistantContent(contentEl, ctx) {
  // Build HTML: thinking + tool blocks + text
  let html = '';

  if (ctx.currentThinking && !ctx.thinkingBlockEl) {
    html += renderThinking(ctx.currentThinking);
  }

  if (ctx.toolBlocks.length > 0) {
    for (const tb of ctx.toolBlocks) {
      html += renderToolCall({
        id: tb.id,
        name: tb.name,
        input: tb.input || {},
        result: tb.result,
        pendingOutput: tb.streamOutput,
        isError: tb.isError,
      }, ctx.toolBlocks.indexOf(tb));
    }
  }

  html += ctx.currentText
    ? `<div class="msg-answer">${renderMarkdown(ctx.currentText)}</div>`
    : '';
  html += '<span class="streaming-cursor"></span>';

  // Remember which tool bodies the user expanded/collapsed before the rebuild.
  const previousToolIds = new Set();
  const openToolIds = new Set();
  contentEl.querySelectorAll('.tool-block').forEach(block => {
    const id = block.dataset.toolId;
    if (!id) return;
    previousToolIds.add(id);
    if (block.querySelector('.tool-body')?.classList.contains('open')) {
      openToolIds.add(id);
    }
  });

  contentEl.innerHTML = html;
  if (ctx.assistantMsg) ctx.assistantMsg.content = ctx.currentText;
  const liveCopyBtn = contentEl.closest('.msg')?.querySelector('.msg-copy-btn');
  if (liveCopyBtn) liveCopyBtn.classList.toggle('hidden', !ctx.currentText);

  // Restore the user's toggle state; newly rendered tools keep their default
  // (running tools open, completed tools closed).
  contentEl.querySelectorAll('.tool-block').forEach(block => {
    const id = block.dataset.toolId;
    if (!id) return;
    const header = block.querySelector('.tool-header');
    const body = block.querySelector('.tool-body');
    const shouldOpen = previousToolIds.has(id)
      ? openToolIds.has(id)
      : !!body?.classList.contains('open');
    header?.classList.toggle('open', shouldOpen);
    body?.classList.toggle('open', shouldOpen);
  });

  // onclick attributes in renderToolCall/renderThinking already handle toggling.
  // No duplicate addEventListener needed — that would toggle twice per click.
  // Only attach copy button handlers (onclick in code blocks uses data-"code" attr).
  contentEl.querySelectorAll('.copy-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      copyButtonWithFeedback(btn);
    });
  });

  refreshMessageDetails(contentEl.closest('.msg'));
  scrollToBottom();
}

// ── Error display ─────────────────────────────────────────────────────────

function showError(message, retry) {
  chatMessages.querySelectorAll('.msg-error').forEach(el => el.remove());

  const div = document.createElement('div');
  div.className = 'msg-error';

  const text = document.createElement('span');
  text.className = 'msg-error-text';
  text.textContent = t('err.prefix', { message });
  div.appendChild(text);

  if (typeof retry === 'function') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'msg-error-retry';
    button.textContent = t('err.retry');
    button.addEventListener('click', () => {
      div.remove();
      retry();
    });
    div.appendChild(button);
  } else {
    setTimeout(() => div.remove(), 8000);
  }

  chatMessages.appendChild(div);
  scrollToBottom();
}

// ── Slash command palette ─────────────────────────────────────────────────

const FALLBACK_BUILTIN_LIST = [
  { name: 'model', description: t('cmd.model'), argumentProvider: 'models' },
  { name: 'skills', description: t('cmd.skills'), argumentProvider: 'skills' },
  { name: 'prompts', description: t('cmd.prompts'), argumentProvider: 'prompts' },
  { name: 'new', description: t('cmd.new') },
  { name: 'resume', description: t('cmd.resume') },
  { name: 'compact', description: t('cmd.compact') },
  { name: 'session', description: t('cmd.session') },
  { name: 'abort', description: t('cmd.abort') },
  { name: 'help', description: t('cmd.help') },
];

const FALLBACK_BUILTIN_COMMANDS = new Set(FALLBACK_BUILTIN_LIST.map(c => c.name));

const COMMAND_GROUP_LABELS = {
  builtin: t('slash.group.builtin'),
  prompt: t('slash.group.prompt'),
  extension: t('slash.group.extension'),
  skill: t('slash.group.skill'),
};

let commandsPromise = null;
let modelsPromise = null;

function invalidateSessionCommands() {
  state.commands = null;
  state.commandsSessionId = null;
  commandsPromise = null;
}

function ensureCommands(force = false) {
  if (!state.sessionId) return Promise.resolve([]);
  if (!force && state.commands && state.commandsSessionId === state.sessionId) {
    return Promise.resolve(state.commands);
  }
  if (commandsPromise) return commandsPromise;

  const sessionId = state.sessionId;
  commandsPromise = (async () => {
    let commands;
    try {
      const data = await apiJSON('GET', `api/commands?sessionId=${encodeURIComponent(sessionId)}`);
      commands = Array.isArray(data.commands) ? data.commands : [];
      // The UI can be newer than a running server process. Keep its own
      // built-ins available even if the server has not been restarted.
      const seen = new Set(commands.map(c => c.name));
      const missingBuiltins = FALLBACK_BUILTIN_LIST
        .filter(c => !seen.has(c.name))
        .map(c => ({ ...c, source: 'builtin' }));
      if (missingBuiltins.length) commands = [...missingBuiltins, ...commands];
    } catch {
      // Keep the palette usable even if the session endpoint is unavailable.
      commands = FALLBACK_BUILTIN_LIST.map(c => ({ ...c, source: 'builtin' }));
    } finally {
      commandsPromise = null;
    }
    commandsCache.set(sessionId, commands);
    if (state.sessionId === sessionId) {
      state.commands = commands;
      state.commandsSessionId = sessionId;
    }
    return commands;
  })();

  return commandsPromise;
}

function ensureModelsData() {
  if (state.modelsData) return Promise.resolve(state.modelsData);
  if (!modelsPromise) {
    modelsPromise = loadModels()
      .then((data) => {
        if (data) state.modelsData = data;
        return data;
      })
      .catch(() => {
        // Avoid retry loops in the palette; the model modal can still refresh.
        state.modelsData = { all: [], grouped: {} };
        return state.modelsData;
      })
      .finally(() => { modelsPromise = null; });
  }
  return modelsPromise;
}

function isBuiltinSlashCommand(name) {
  if (FALLBACK_BUILTIN_COMMANDS.has(name)) return true;
  return (state.commands || []).some(c => c.source === 'builtin' && c.name === name);
}

// Fuzzy match: returns -1 when there is no match, otherwise a score that is
// higher for prefix matches and consecutive characters.
function fuzzyScore(query, target) {
  if (!query) return 1;
  const q = query.toLowerCase();
  const t = String(target || '').toLowerCase();
  if (!t) return -1;
  if (t.startsWith(q)) return 1000 - q.length;
  const index = t.indexOf(q);
  if (index >= 0) return 500 - index;

  let qi = 0;
  let score = 0;
  let last = -2;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    score += last === ti - 1 ? 3 : 1;
    last = ti;
    qi += 1;
  }
  return qi === q.length ? score : -1;
}

function getSlashContext() {
  if (promptInput.disabled) return null;
  const value = promptInput.value;
  const caret = promptInput.selectionStart ?? value.length;
  const before = value.slice(0, caret);
  if (!before.startsWith('/') || before.includes('\n')) return null;

  const match = before.match(/^\/([^\s]*)(?:\s([\s\S]*))?$/);
  if (!match) return null;
  const hadSpace = match[2] !== undefined;
  return {
    command: match[1],
    args: hadSpace ? (match[2] || '') : null,
    hadSpace,
  };
}

function resolveSlashMode(ctx) {
  const command = ctx.command;
  if (ctx.hadSpace) {
    const query = (ctx.args || '').trimStart();
    if (command === 'model') return { mode: 'models', query };
    if (command === 'skills' || command === 'skill') return { mode: 'skills', query };
    if (command === 'prompts') return { mode: 'prompts', query };
    return null;
  }
  if (command === 'model') return { mode: 'models', query: '' };
  if (command === 'skills' || command === 'skill') return { mode: 'skills', query: '' };
  if (command.startsWith('skill:')) return { mode: 'skills', query: command.slice(6) };
  if (command === 'prompts') return { mode: 'prompts', query: '' };
  return { mode: 'commands', query: command };
}

function buildCommandItems(mode, query) {
  const sourceFilter = mode === 'skills' ? 'skill' : mode === 'prompts' ? 'prompt' : null;
  return (state.commands || [])
    .filter(c => !sourceFilter || c.source === sourceFilter)
    .map(c => ({
      kind: 'command',
      source: c.source || 'builtin',
      name: c.name,
      label: `/${c.name}`,
      description: c.description || '',
      argumentHint: c.argumentHint || '',
      argumentProvider: c.argumentProvider || '',
      group: COMMAND_GROUP_LABELS[c.source] || t('slash.group.builtin'),
      score: fuzzyScore(query, `${c.name} ${c.description || ''}`),
    }))
    .filter(item => item.score >= 0)
    .sort((a, b) => b.score - a.score);
}

function buildModelItems(query) {
  const all = state.modelsData && Array.isArray(state.modelsData.all) ? state.modelsData.all : [];
  return all
    .map(m => {
      const active = Boolean(state.currentModel &&
        state.currentModel.provider === m.provider && state.currentModel.id === m.id);
      return {
        kind: 'model',
        provider: m.provider,
        id: m.id,
        name: m.name || m.id,
        label: `${m.provider}/${m.id}`,
        description: m.name && m.name !== m.id ? m.name : '',
        input: Array.isArray(m.input) ? m.input : null,
        active,
        group: m.provider || 'Models',
        score: fuzzyScore(query, `${m.provider}/${m.id} ${m.name || ''}`),
      };
    })
    .filter(item => item.score >= 0)
    .sort((a, b) => b.score - a.score);
}

function updateSlashMenu() {
  const ctx = getSlashContext();
  if (!ctx) {
    closeSlashMenu();
    return;
  }

  const resolved = resolveSlashMode(ctx);
  if (!resolved) {
    closeSlashMenu();
    return;
  }

  const { mode, query } = resolved;
  const commandsReady = Boolean(state.commands && state.commandsSessionId === state.sessionId);
  const modelsReady = Boolean(state.modelsData);

  let items = [];
  let loading = false;

  if (mode === 'models') {
    if (!modelsReady) {
      loading = true;
      ensureModelsData().then(() => {
        if (state.slash.open && state.slash.mode === 'models' && getSlashContext()) updateSlashMenu();
      });
    } else {
      items = buildModelItems(query);
    }
  } else if (!commandsReady) {
    loading = true;
    ensureCommands().then(() => {
      if (state.slash.open && getSlashContext()) updateSlashMenu();
    });
  } else {
    items = buildCommandItems(mode, query);
  }

  renderSlashMenu(mode, query, items, loading);
}

function renderSlashMenu(mode, query, items, loading) {
  const key = `${mode}\u0000${query}`;
  const keepSelection = state.slash.open && state.slash.key === key;
  const selected = keepSelection
    ? Math.min(state.slash.selected, Math.max(0, items.length - 1))
    : 0;

  state.slash = { open: true, mode, query, key, items, selected, loading };
  slashMenu.classList.remove('hidden');

  if (loading) {
    slashMenu.innerHTML = `<div class="slash-loading">${escapeHtml(t('slash.loading'))}</div>`;
    return;
  }

  if (!items.length) {
    const noun = mode === 'models' ? t('slash.noun.models')
      : mode === 'skills' ? t('slash.noun.skills')
        : mode === 'prompts' ? t('slash.noun.prompts')
          : t('slash.noun.commands');
    slashMenu.innerHTML = `<div class="slash-empty">${escapeHtml(t('slash.empty', { noun }))}</div>`;
    return;
  }

  let html = '';
  let lastGroup = null;
  items.forEach((item, index) => {
    if (item.group !== lastGroup) {
      html += `<div class="slash-group-label">${escapeHtml(item.group)}</div>`;
      lastGroup = item.group;
    }

    let badge = '';
    if (item.kind === 'model') {
      if (item.active) {
        badge = `<span class="slash-item-badge active">${escapeHtml(t('slash.current'))}</span>`;
      } else if (item.input && item.input.includes('image')) {
        badge = `<span class="slash-item-badge vision">${escapeHtml(t('slash.vision'))}</span>`;
      }
    } else if (item.source === 'builtin') {
      badge = `<span class="slash-item-badge">${escapeHtml(t('slash.builtin'))}</span>`;
    } else {
      badge = `<span class="slash-item-badge">${escapeHtml(item.source)}</span>`;
    }

    const description = [item.description, item.argumentHint ? `<${item.argumentHint}>` : ''].filter(Boolean).join(' · ');
    html += `<button type="button" class="slash-item${index === selected ? ' selected' : ''}" data-slash-index="${index}" role="option" aria-selected="${index === selected}">
      <span class="slash-item-main">
        <span class="slash-item-name">${escapeHtml(item.label)}</span>
        ${description ? `<span class="slash-item-desc">${escapeHtml(description)}</span>` : ''}
      </span>
      ${badge}
    </button>`;
  });

  html += `<div class="slash-footer"><span>${escapeHtml(t('slash.nav'))}</span><span>${escapeHtml(t('slash.select'))}</span><span>${escapeHtml(t('slash.close'))}</span></div>`;
  slashMenu.innerHTML = html;
  scrollSelectedSlashItem();
}

function scrollSelectedSlashItem() {
  const selected = $('.slash-item.selected', slashMenu);
  if (selected) selected.scrollIntoView({ block: 'nearest' });
}

function moveSlashSelection(delta) {
  if (!state.slash.open || state.slash.loading || !state.slash.items.length) return;
  const count = state.slash.items.length;
  state.slash.selected = (state.slash.selected + delta + count) % count;
  $$('.slash-item', slashMenu).forEach((el, index) => {
    const isSelected = index === state.slash.selected;
    el.classList.toggle('selected', isSelected);
    el.setAttribute('aria-selected', isSelected ? 'true' : 'false');
  });
  scrollSelectedSlashItem();
}

function closeSlashMenu() {
  state.slash = {
    open: false, mode: 'commands', query: '', key: '', items: [], selected: 0, loading: false,
  };
  slashMenu.classList.add('hidden');
  slashMenu.innerHTML = '';
}

function setComposerValue(value) {
  promptInput.value = value;
  promptInput.focus();
  const end = value.length;
  promptInput.setSelectionRange(end, end);
  autoResize();
  updateSendState();
}

async function chooseModelFromPalette(item) {
  if (!state.sessionId) return;
  closeSlashMenu();
  setComposerValue('');
  await selectModel(item.provider, item.id);
}

async function compactSession() {
  if (!state.sessionId || state.isStreaming) return;
  showNotice(t('notice.compacting'));
  try {
    const data = await apiJSON('POST', `api/sessions/${state.sessionId}/compact`, {});
    showNotice(data.summary
      ? t('notice.compactedWith', { summary: data.summary })
      : t('notice.compacted'));
    const info = await apiJSON('GET', `api/sessions/${state.sessionId}`);
    state.messages = info.messages || [];
    rememberSessionData(info);
    renderAllMessages();
  } catch (err) {
    showError(t('err.compactFailed', { message: err.message }));
  }
}

function runBuiltinCommand(name) {
  switch (name) {
    case 'model':
      setComposerValue('/model ');
      updateSlashMenu();
      break;
    case 'skills':
      setComposerValue('/skills ');
      updateSlashMenu();
      break;
    case 'prompts':
      setComposerValue('/prompts ');
      updateSlashMenu();
      break;
    case 'help':
      setComposerValue('/');
      updateSlashMenu();
      break;
    case 'new':
      closeSlashMenu();
      setComposerValue('');
      startNewChat();
      break;
    case 'resume':
      closeSlashMenu();
      setComposerValue('');
      openSessionPicker();
      break;
    case 'compact':
      closeSlashMenu();
      setComposerValue('');
      compactSession();
      break;
    case 'session': {
      closeSlashMenu();
      setComposerValue('');
      const count = state.messages.length;
      const model = state.currentModel?.name || state.currentModel?.id || 'unknown';
      showNotice(t('sessions.info', { id: state.sessionId || '—', model, count }));
      break;
    }
    case 'abort':
      closeSlashMenu();
      setComposerValue('');
      btnAbort.click();
      break;
    default:
      setComposerValue(`/${name} `);
      closeSlashMenu();
  }
}

function acceptSlashSelection() {
  const { open, loading, items, selected } = state.slash;
  if (!open || loading) return false;
  const item = items[selected];
  if (!item) return false;

  if (item.kind === 'model') {
    chooseModelFromPalette(item);
    return true;
  }

  if (item.kind === 'command') {
    if (item.source === 'builtin') {
      if (item.argumentProvider === 'models') {
        setComposerValue('/model ');
        updateSlashMenu();
      } else if (item.argumentProvider === 'skills') {
        setComposerValue('/skills ');
        updateSlashMenu();
      } else if (item.argumentProvider === 'prompts') {
        setComposerValue('/prompts ');
        updateSlashMenu();
      } else {
        runBuiltinCommand(item.name);
      }
      return true;
    }

    // Prompt templates, extension commands and skills are inserted so the
    // user can add arguments (and verify) before sending.
    setComposerValue(`/${item.name} `);
    closeSlashMenu();
    return true;
  }

  return false;
}

function submitComposer() {
  const value = promptInput.value;
  const trimmed = value.trim();

  // Let the palette consume Enter/Tab when it has a selection.
  if (state.slash.open && !state.slash.loading && state.slash.items.length) {
    if (acceptSlashSelection()) return;
  }

  // Built-in commands also work if the palette has not loaded yet.
  const commandMatch = trimmed.match(/^\/([^\s]+)(?:\s[\s\S]*)?$/);
  if (commandMatch && isBuiltinSlashCommand(commandMatch[1])) {
    runBuiltinCommand(commandMatch[1]);
    return;
  }

  sendPrompt(value);
}

slashMenu.addEventListener('mousedown', (event) => event.preventDefault());
slashMenu.addEventListener('click', (event) => {
  const button = event.target.closest('[data-slash-index]');
  if (!button) return;
  const index = Number(button.dataset.slashIndex);
  if (!Number.isInteger(index) || !state.slash.items[index]) return;
  state.slash.selected = index;
  acceptSlashSelection();
});

// ── Input handling ────────────────────────────────────────────────────────

function autoResize() {
  promptInput.style.height = 'auto';
  promptInput.style.height = Math.min(promptInput.scrollHeight, 200) + 'px';
}

promptInput.addEventListener('input', () => {
  autoResize();
  updateSendState();
  updateSlashMenu();
});

promptInput.addEventListener('blur', () => {
  setTimeout(() => {
    if (document.activeElement !== promptInput) closeSlashMenu();
  }, 120);
});

document.addEventListener('selectionchange', () => {
  if (document.activeElement === promptInput) updateSlashMenu();
});

// IME (Chinese/Japanese/Korean) support: the Enter that confirms a candidate
// must not send the message. Chrome/Edge mark it with isComposing/keyCode 229;
// Safari may report a normal Enter just after compositionend, so also ignore
// Enter for a short moment after composition ends.
let isComposing = false;
let compositionEndedAt = 0;

promptInput.addEventListener('compositionstart', () => {
  isComposing = true;
});

promptInput.addEventListener('compositionend', () => {
  isComposing = false;
  compositionEndedAt = Date.now();
});

promptInput.addEventListener('keydown', (e) => {
  if (state.slash.open) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      moveSlashSelection(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSlashMenu();
      return;
    }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      if (e.isComposing || e.keyCode === 229 || isComposing) return;
      if (Date.now() - compositionEndedAt < 50) return;
      e.preventDefault();
      if (state.slash.loading || !state.slash.items.length || !acceptSlashSelection()) {
        submitComposer();
      }
      return;
    }
  }

  if (e.key !== 'Enter' || e.shiftKey) return;
  if (e.isComposing || e.keyCode === 229 || isComposing) return;
  if (Date.now() - compositionEndedAt < 50) return;
  e.preventDefault();
  submitComposer();
});

btnSend.addEventListener('click', () => {
  submitComposer();
});

// ── Attachment input ──────────────────────────────────────────────────────

btnAttach.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  addFiles(fileInput.files);
  fileInput.value = '';
});

attachmentTray.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-act]');
  if (!button) return;
  const item = state.pendingAttachments.find((a) => a.id === button.dataset.id);
  if (!item) return;
  if (button.dataset.act === 'ref') {
    insertAttachmentReference(item.name);
    return;
  }
  if (button.dataset.act === 'remove') {
    state.pendingAttachments = state.pendingAttachments.filter((a) => a.id !== item.id);
    if (item.preview && item.preview.startsWith('blob:')) URL.revokeObjectURL(item.preview);
    renderAttachmentTray();
    updateSendState();
  }
});

// Drag and drop anywhere over the chat, with a drop target in the composer.
let dragDepth = 0;
function hasFiles(event) {
  return Boolean(event.dataTransfer && [...event.dataTransfer.types].includes('Files'));
}
const chatArea = $('.chat');
chatArea.addEventListener('dragenter', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth += 1;
  chatInputContainer.classList.add('drag-over');
});
chatArea.addEventListener('dragover', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
chatArea.addEventListener('dragleave', (event) => {
  if (!hasFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) chatInputContainer.classList.remove('drag-over');
});
chatArea.addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  event.stopPropagation();
  dragDepth = 0;
  chatInputContainer.classList.remove('drag-over');
  addFiles(event.dataTransfer.files);
});
document.addEventListener('dragover', (event) => {
  if (hasFiles(event)) event.preventDefault();
});
document.addEventListener('drop', (event) => {
  if (hasFiles(event)) event.preventDefault();
});

// Paste screenshots or files directly into the composer.
document.addEventListener('paste', (event) => {
  const items = event.clipboardData && event.clipboardData.items;
  if (!items) return;
  const files = [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (files.length) {
    event.preventDefault();
    addFiles(files);
  }
});

btnAbort.addEventListener('click', async () => {
  if (!state.sessionId) return;
  try {
    await api('POST', `api/sessions/${state.sessionId}/abort`);
  } catch {}
});

$('#btnThemeToggle').addEventListener('click', toggleTheme);
bindLanguagePicker();
btnCancelEdit?.addEventListener('click', cancelEdit);
btnDismissNotice?.addEventListener('click', () => updateSessionNotice(null));
btnSidebarToggle?.addEventListener('click', openSidebar);
btnSidebarClose?.addEventListener('click', closeSidebar);
sidebarBackdrop?.addEventListener('click', closeSidebar);
window.addEventListener('resize', () => {
  if (window.innerWidth > 900) closeSidebar();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && sidebar.classList.contains('open')) closeSidebar();
});

// ── Language picker ───────────────────────────────────────────────────────
// Switching a language reloads the page (see setLocale): the session list,
// transcript and every cached HTML template are rebuilt in the new locale.
function renderLangMenu() {
  const menu = $('#langMenu');
  if (!menu) return;
  const current = getLocale();
  menu.innerHTML = LOCALES.map((locale) => `
    <button type="button" class="lang-item${locale.id === current ? ' active' : ''}"
            role="menuitemradio" aria-checked="${locale.id === current}"
            data-locale="${escapeAttr(locale.id)}">
      <span class="lang-item-label">${escapeHtml(locale.label)}</span>
      <span class="lang-item-check" aria-hidden="true">${locale.id === current ? '✓' : ''}</span>
    </button>`).join('');
}

function openLangMenu() {
  const menu = $('#langMenu');
  const button = $('#btnLangToggle');
  if (!menu || !button) return;
  renderLangMenu();
  menu.classList.remove('hidden');
  button.setAttribute('aria-expanded', 'true');
}

function closeLangMenu() {
  $('#langMenu')?.classList.add('hidden');
  $('#btnLangToggle')?.setAttribute('aria-expanded', 'false');
}

function bindLanguagePicker() {
  const button = $('#btnLangToggle');
  const menu = $('#langMenu');
  const short = $('#langShort');
  if (!button || !menu) return;

  if (short) short.textContent = getLocaleInfo().short;

  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (menu.classList.contains('hidden')) openLangMenu();
    else closeLangMenu();
  });

  menu.addEventListener('click', (event) => {
    const item = event.target.closest('[data-locale]');
    if (!item) return;
    event.stopPropagation();
    closeLangMenu();
    setLocale(item.dataset.locale);
  });

  document.addEventListener('click', (event) => {
    if (menu.classList.contains('hidden')) return;
    if (event.target.closest('#btnLangToggle, #langMenu')) return;
    closeLangMenu();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !menu.classList.contains('hidden')) {
      closeLangMenu();
      button.focus();
    }
  });
}

// Model selector
$('#btnModelSelector').addEventListener('click', openModelSelector);
$('#btnModalClose').addEventListener('click', closeModelSelector);
$('#modelModal').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeModelSelector();
});

// Resume session modal
$('#btnSessionModalClose').addEventListener('click', closeSessionPicker);
sessionModal.addEventListener('click', (e) => {
  if (e.target === sessionModal) closeSessionPicker();
});
sessionSearch.addEventListener('input', renderSessionPicker);
sessionPickerList.addEventListener('click', (e) => {
  const button = e.target.closest('[data-sid]');
  if (!button) return;
  const sid = button.dataset.sid;
  closeSessionPicker();
  switchSession(sid);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !sessionModal.classList.contains('hidden')) {
    e.preventDefault();
    closeSessionPicker();
  }
});

async function startNewChat() {
  // Do NOT abort the running turn here. Starting a new chat used to kill a
  // task that was still working, so its answer was cut off mid-sentence and
  // the truncated message (a tool call with empty arguments, no result) was
  // left behind with no explanation.
  //
  // Leaving it alone is safe: the turn keeps running server-side and keeps
  // streaming into its own session, whose DOM/state are already guarded by the
  // `ctx.sessionId !== state.sessionId` checks in handleSSEEvent/settleTurn, so
  // a background stream can never touch the new chat. Switching back to that
  // session re-attaches via switchSession() → startSessionPoll() and pulls the
  // finished transcript. The explicit Stop button (btnAbort) is still there
  // for when the user really does want to cancel.
  if (state.currentStream && state.streamSid && state.sessionId) {
    showNotice(t('notice.previousTurnRunning'));
  }
  state.messages = [];
  state.pendingAttachments = [];
  state.uploading = 0;
  renderAttachmentTray();
  updateSendState();
  await createNewSession();
}

btnNewChat.addEventListener('click', startNewChat);

// ── Model Selection ──────────────────────────────────────────────────────

async function loadModels() {
  try {
    const data = await apiJSON('GET', 'api/models');
    if (data) state.defaultModel = data.defaultModel || null;
    return data;
  } catch {
    return null;
  }
}

function renderModelList(data) {
  if (data) state.modelsData = data;
  const modelData = data || state.modelsData;
  const container = $('#modelList');
  if (!modelData || !modelData.grouped || Object.keys(modelData.grouped).length === 0) {
    container.innerHTML = `<div class="modal-error">${escapeHtml(t('models.empty'))}</div>`;
    return;
  }

  const defaultModel = modelData.defaultModel || state.defaultModel;
  const scrollTop = container.scrollTop;
  const collapsed = state.modelCollapsedProviders instanceof Set
    ? state.modelCollapsedProviders
    : new Set();

  let html = '';
  const providers = Object.keys(modelData.grouped).sort();

  providers.forEach((provider, index) => {
    const models = modelData.grouped[provider];
    const isCollapsed = collapsed.has(provider);
    const groupId = `model-provider-${index}`;
    html += `<div class="model-provider-group${isCollapsed ? ' collapsed' : ''}">`;
    html += `
      <button class="model-provider-header" type="button" onclick="toggleModelProvider('${escapeHtml(provider)}')" aria-expanded="${isCollapsed ? 'false' : 'true'}" aria-controls="${groupId}">
        <span class="model-provider-name">${escapeHtml(provider)}</span>
        <span class="model-provider-count">${models.length}</span>
        <span class="model-provider-chevron" aria-hidden="true">▾</span>
      </button>
      <div class="model-provider-models${isCollapsed ? ' hidden' : ''}" id="${groupId}">`;
    for (const m of models) {
      const isActive = (state.currentModel && state.currentModel.provider === provider && state.currentModel.id === m.id);
      const activeClass = isActive ? ' active' : '';
      const reasoningIcon = m.reasoning ? ' 💭' : '';
      const nameStr = m.name !== m.id ? `<span class="model-id-hint">${escapeHtml(m.id)}</span>` : '';
      const isDefault = Boolean(defaultModel &&
        defaultModel.provider === provider && defaultModel.id === m.id);
      const sourceHint = isDefault && defaultModel.source === 'recommended'
        ? t('models.recommended')
        : '';
      const defaultBadge = isDefault
        ? `<span class="model-default-badge" title="${escapeAttr(t('models.defaultTitle') + sourceHint)}">${escapeHtml(t('models.defaultBadge'))}</span>`
        : '';
      const defaultButton = isDefault
        ? ''
        : `<button class="model-default-btn" type="button" title="${escapeAttr(t('models.setDefaultTitle'))}" onclick="setDefaultModel('${escapeHtml(provider)}', '${escapeHtml(m.id)}', event)">${escapeHtml(t('models.setDefault'))}</button>`;
      html += `
        <div class="model-item${activeClass}" data-provider="${escapeHtml(provider)}" data-model-id="${escapeHtml(m.id)}" onclick="selectModel('${escapeHtml(provider)}', '${escapeHtml(m.id)}')">
          <span class="model-item-name">${escapeHtml(m.name)}${reasoningIcon}</span>
          ${nameStr}
          ${defaultBadge}
          ${defaultButton}
          ${isActive ? '<span class="model-active-badge">✓</span>' : ''}
        </div>`;
    }
    html += '</div></div>';
  });

  container.innerHTML = html;
  container.scrollTop = scrollTop;
}

window.toggleModelProvider = function (provider) {
  if (!(state.modelCollapsedProviders instanceof Set)) {
    state.modelCollapsedProviders = new Set();
  }
  if (state.modelCollapsedProviders.has(provider)) {
    state.modelCollapsedProviders.delete(provider);
  } else {
    state.modelCollapsedProviders.add(provider);
  }
  renderModelList();
};

async function openModelSelector() {
  const modal = $('#modelModal');
  const container = $('#modelList');
  container.innerHTML = `<div class="modal-loading">${escapeHtml(t('models.loading'))}</div>`;
  modal.classList.remove('hidden');

  const data = await loadModels();
  const providers = Object.keys(data?.grouped || {});
  const activeProvider = state.currentModel?.provider;
  if (activeProvider && providers.includes(activeProvider)) {
    state.modelCollapsedProviders = new Set(providers.filter(provider => provider !== activeProvider));
  } else {
    state.modelCollapsedProviders = new Set();
  }
  renderModelList(data);
}

function closeModelSelector() {
  $('#modelModal').classList.add('hidden');
}

// New sessions inherit this model. Without it the SDK would fall back to its
// own per-provider table (DeepSeek → the expensive, text-only v4-pro).
window.setDefaultModel = async function (provider, modelId, event) {
  if (event) event.stopPropagation();
  try {
    const data = await apiJSON('POST', 'api/models/default', { provider, modelId });
    if (data.ok && data.defaultModel) {
      state.defaultModel = data.defaultModel;
      renderModelList(await loadModels());
    }
  } catch (err) {
    showError(t('models.saveFailed', { message: err.message }));
  }
};

window.selectModel = async function (provider, modelId) {
  if (!state.sessionId) return null;
  try {
    const data = await apiJSON('POST', `api/sessions/${state.sessionId}/model`, { provider, modelId });
    if (data.success && data.model) {
      state.currentModel = data.model;
      sidebarModel.textContent = t('sessions.modelLabel', { model: data.model.name || data.model.id });
      renderAttachmentTray();
      renderModelList(await loadModels());
      closeModelSelector();
      return data;
    }
    return null;
  } catch (err) {
    console.error('Failed to switch model:', err);
    showError(t('models.switchFailed', { message: err.message }));
    return null;
  }
};

// Exposed for scripts/smoke.mjs and browser-console debugging.
window.__fidere = {
  state,
  appendMessage,
  renderAllMessages,
  sendPrompt,
  updateSidebarUsage,
  handleSSEEvent,
  scrollToBottom,
  renderWorkingIndicator,
  stopSessionPoll,
  createSSEParser,
  renderMarkdown,
  renderModelList,
  escapeHtml,
  get stickToBottom() { return stickToBottom; },
  ruler,
  get rulerTicks() { return ruler?.getTicks() ?? []; },
  get rulerCurrentIndex() { return ruler?.getCurrentIndex() ?? 0; },
  find,
};

// ── Init ──────────────────────────────────────────────────────────────────

// Apply theme immediately
applyTheme(getTheme());

async function init() {
  // A 401 here means the cookie is missing or expired. Show the gate instead of
  // letting every later request fail with a generic "could not connect".
  try {
    await apiJSON('GET', 'api/auth');
    hideLogin();
  } catch (err) {
    if (err.status === 401) {
      showLogin();
      return;
    }
    // Not an auth problem (server down, proxy misrouted): let the normal error
    // path below explain it instead of blocking on a login form.
    hideLogin();
  }

  try {
    // Which project this server runs in: the session list spans all of them.
    state.workspace = await apiJSON('GET', 'api/workspace').catch(() => null);
    // The footer version is cosmetic: never let it hold up the chat.
    renderSidebarVersion();
    // Try to get existing sessions. This one response also paints the sidebar:
    // switchSession no longer re-fetches the whole list on every click.
    const sessions = await apiJSON('GET', 'api/sessions');
    state.sessions = Array.isArray(sessions) ? sessions : [];
    if (state.sessions.length > 0) {
      renderSessionList(state.sessions);
      // The list covers every project (sorted most-recent-first by the server).
      // Resume the latest conversation from this directory when there is one,
      // so launching fidere somewhere new does not silently drop the user into
      // another project's session.
      const here = state.workspace?.cwd;
      const recentSession = state.sessions.find(s => here && s.cwd === here) || state.sessions[0];
      await switchSession(recentSession.id);
    } else {
      await createNewSession();
    }
  } catch (err) {
    console.error('Init error:', err);
    // Show welcome screen with error hint
    const welcome = $('.welcome', chatMessages);
    if (welcome) {
      welcome.innerHTML += `<p style="color:var(--danger);margin-top:12px">${escapeHtml(t('err.connect'))}</p>`;
    }
  }
}

bindLogin();
initSidebarResizer();
init();
updateSendState();

// ── Opening images ──────────────────────────────────────────────────────────
// A picture that came in through the gateway (Feishu/Telegram) is stored as a
// data: URL, and Chrome refuses to navigate a new tab to one — the click opened
// a blank window. Swap it for a blob: URL first, synchronously so the popup
// still counts as part of the click. /api/local images are unaffected.
function dataUrlToObjectUrl(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return '';
  const header = dataUrl.slice(0, comma);
  const body = dataUrl.slice(comma + 1);
  if (!/;base64$/i.test(header)) return '';
  const mime = /^data:([^;,]+)/i.exec(header)?.[1] || 'application/octet-stream';
  try {
    const binary = atob(body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: mime }));
  } catch {
    return '';
  }
}

document.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.shiftKey) return;
  const link = event.target.closest?.('a.md-image, a.msg-attachment.image');
  if (!link) return;
  const href = link.getAttribute('href') || '';
  if (!/^data:image\//i.test(href)) return;
  const objectUrl = dataUrlToObjectUrl(href);
  if (!objectUrl) return; // let the browser have its say
  event.preventDefault();
  const tab = window.open(objectUrl, '_blank', 'noopener');
  if (!tab) {
    // Popup blocked: fall back to downloading the picture.
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = link.querySelector('img')?.alt || 'image';
    anchor.click();
  }
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
});
