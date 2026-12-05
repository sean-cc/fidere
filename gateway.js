// The bridge between a chat app and Fidere.
//
// A gateway is not a second Fidere. It is a *client* — the same thing a phone
// browser would be — that happens to speak Telegram instead of HTML. That is
// the whole design constraint: it talks to the HTTP API in server.js and never
// touches activeSessions, the daemon or the session files directly. Two
// processes writing one session file would corrupt it; one process (the server)
// owning every session and everyone else using HTTP is what keeps that
// impossible.
//
// Transport isolation: `Telegram` below is the only Telegram-specific code in
// this file. A Feishu/Slack/webhook transport implements the same four calls
// (`start`, `send`, `edit`, `stop`) and nothing else changes. Adapting an IM
// must never leak `if (platform === ...)` into the bridge.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clamp, log } from './transports/shared.js';

const CONFIG_FILE = process.env.FIDERE_GATEWAY_CONFIG
  || path.join(os.homedir(), '.pi', 'agent', 'gateway.json');
const TOKEN_FILE = path.join(os.homedir(), '.pi', 'agent', 'fidere-token');
// Beside the token, not in the workspace: the mapping must not change because
// the gateway was started from a different directory than Fidere.
const STATE_FILE = path.join(os.homedir(), '.pi', 'agent', 'gateway-state.json');

const EDIT_INTERVAL_MS = 1200;   // Telegram tolerates roughly one edit per second per chat.
// An edit costs one API call against a per-message cap (Feishu: 230072 at
// roughly thirty). A five-minute answer at a fixed 1.2 s is 250 edits, so the
// window widens as the edit count grows and stops growing at this ceiling.
const MAX_EDIT_INTERVAL_MS = 8000;
// Characters that must accumulate before another edit is worth spending. Time
// alone would still burn a patch on three new tokens.
const MIN_EDITABLE_GROWTH = 40;
const POLL_TIMEOUT_S = 50;

// ── Configuration ──────────────────────────────────────────────────────────

const TRANSPORTS = ['telegram', 'feishu'];

function loadRawConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`${CONFIG_FILE}: ${err.message}`);
    throw new Error(
      `No gateway config at ${CONFIG_FILE}.\n`
      + 'Telegram:\n'
      + '{ "transport": "telegram",\n'
      + '  "telegram": { "token": "<from @BotFather>", "allow": [] },\n'
      + '  "fidere": { "baseUrl": "http://127.0.0.1:3000" } }\n\n'
      + 'Feishu:\n'
      + '{ "transport": "feishu",\n'
      + '  "feishu": { "appId": "<cli_...>", "appSecret": "<...>", "allow": [] },\n'
      + '  "fidere": { "baseUrl": "http://127.0.0.1:3000" } }\n\n'
      + 'An empty `allow` is fine for the first run: the bot answers with the id\n'
      + 'it saw and refuses everything else, so there is nothing to guess.',
    );
  }
}

function loadConfig() {
  const raw = loadRawConfig();

  // The transport is either named or inferred from which block is filled in.
  const name = String(raw.transport || '').trim()
    || TRANSPORTS.find((candidate) => raw[candidate] && (raw[candidate].token || raw[candidate].appId))
    || '';
  if (!name) throw new Error(`${CONFIG_FILE}: set "transport" to one of: ${TRANSPORTS.join(', ')}`);
  if (!TRANSPORTS.includes(name)) throw new Error(`${CONFIG_FILE}: unknown transport "${name}"`);
  const settings = raw[name] || {};

  // An empty allowlist is *not* "everyone" and it is not a startup error
  // either. Refusing to start would make the first run impossible — you cannot
  // learn your own chat id if the process will not run. So it starts, answers
  // with the id it saw, and forwards nothing. Fail closed, but bootstrappable.
  const allow = new Set(
    (Array.isArray(settings.allow) ? settings.allow : []).map(String).map((v) => v.trim()).filter(Boolean),
  );

  let fidereToken = process.env.FIDERE_TOKEN || '';
  if (!fidereToken) {
    try { fidereToken = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { /* reported below */ }
  }
  if (!fidereToken) throw new Error(`No Fidere token: set FIDERE_TOKEN or create ${TOKEN_FILE}`);

  // Streaming edits: patch the placeholder over and over as the answer grows.
  // Feishu marks every edited message "已编辑" but shows no useful partial text,
  // so a dozen patches look like a message stuck on "…" — and each one spends
  // one of the ~30 edits Feishu allows per message. It is off there: one
  // placeholder at the start, one edit with the finished answer. Telegram shows
  // the growing text, so it keeps streaming. `"stream": true|false` overrides.
  const stream = typeof settings.stream === 'boolean' ? settings.stream : name !== 'feishu';

  return {
    name,
    settings: { ...settings, allow },
    allow,
    stream,
    fidere: {
      baseUrl: (raw.fidere?.baseUrl || process.env.FIDERE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
      token: fidereToken,
    },
  };
}

// A transport is loaded on demand so that the optional one cannot break the
// built-in one: an unused Feishu dependency must never stop Telegram starting.
async function loadTransport(name, settings) {
  if (name === 'telegram') {
    const { createTelegram } = await import('./transports/telegram.js');
    return createTelegram(settings);
  }
  if (name === 'feishu') {
    try {
      const { createFeishu } = await import('./transports/feishu.js');
      return await createFeishu(settings);
    } catch (err) {
      if (err.code === 'ERR_MODULE_NOT_FOUND') {
        throw new Error('the feishu transport needs its SDK. Install it first:\n  npm i @larksuiteoapi/node-sdk');
      }
      throw err;
    }
  }
  throw new Error(`unknown transport "${name}"`);
}

// ── Chat ↔ session mapping ─────────────────────────────────────────────────
//
// The map lives on disk because a gateway restart must not silently move a
// conversation to a fresh session — from the phone that would look like the
// agent forgetting everything, with no visible cause.

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { chats: {} };
  }
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// ── Fidere HTTP client ─────────────────────────────────────────────────────

function createFidere({ baseUrl, token }) {
  const headers = { Authorization: `Bearer ${token}` };

  async function call(method, apiPath, body) {
    const res = await fetch(baseUrl + apiPath, {
      method,
      headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      let detail = '';
      try { detail = String((await res.json()).error || ''); } catch { /* not JSON */ }
      const err = new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  // A session id only resolves while the server holds it in memory; after a
  // server restart the id is perfectly valid but unknown. This one GET loads it
  // back from disk, so the gateway does not have to know the difference.
  async function ensureSession(sessionId) {
    const res = await call('GET', `/api/sessions/${encodeURIComponent(sessionId)}`);
    return res.json();
  }

  return {
    baseUrl,
    async open(sessionId) {
      if (sessionId) {
        try {
          return await ensureSession(sessionId);
        } catch (err) {
          if (err.status !== 404) throw err;
          log(`session ${sessionId} is gone; starting a new one`);
        }
      }
      const res = await call('POST', '/api/sessions');
      const data = await res.json();
      return { sessionId: data.sessionId, messages: data.messages || [] };
    },
    async list() {
      const res = await call('GET', '/api/sessions');
      const data = await res.json();
      return Array.isArray(data) ? data : (data.sessions || []);
    },
    async abort(sessionId) {
      try {
        await call('POST', `/api/sessions/${encodeURIComponent(sessionId)}/abort`, {});
        return true;
      } catch {
        return false;
      }
    },
    /** Send a prompt and stream the events out through `onEvent`. */
    async prompt(sessionId, message, onEvent, signal, images) {
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/prompt`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        // Images are part of the message, not a second request: a separate
        // upload would race the prompt and land in the wrong turn.
        body: JSON.stringify(Array.isArray(images) && images.length ? { message, images } : { message }),
        signal,
      });
      if (!res.ok) {
        let detail = '';
        try { detail = String((await res.json()).error || ''); } catch { /* not JSON */ }
        const err = new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
        err.status = res.status;
        throw err;
      }
      await readSSE(res, onEvent);
    },
  };
}

// The server writes `event: name\ndata: {json}\n\n` frames. Parsing them by
// hand avoids a dependency for what is thirty lines of spec.
async function readSSE(res, onEvent) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, end);
      buf = buf.slice(end + 2);
      let event = 'message';
      const data = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7).trim();
        else if (line.startsWith('data: ')) data.push(line.slice(6));
      }
      if (data.length === 0) continue;
      try {
        onEvent(event, JSON.parse(data.join('\n')));
      } catch { /* a malformed frame must not kill the stream */ }
    }
  }
}

// ── Bridge ─────────────────────────────────────────────────────────────────

function createBridge({ fidere, transport, state, stream = true }) {
  const chats = state.chats || (state.chats = {});
  // One in-flight turn per chat. Telegram delivers messages faster than a turn
  // completes, and two streams editing one message would fight over the text.
  const busy = new Set();
  // Messages that arrive mid-turn. Refusing them is technically correct and
  // practically awful: typing three lines in a row is normal, and "Still
  // working" three times reads as a broken bot. Collect them instead and hand
  // the batch over as one turn, which is also what the person meant.
  const pending = new Map();
  // Kept out of `chats` on purpose: that object is persisted as JSON, and an
  // AbortController has no business in a state file.
  const running = new Map();

  function record(chatId) {
    if (!chats[chatId]) chats[chatId] = { sessionId: null, title: null };
    return chats[chatId];
  }

  async function session(chatId) {
    const entry = record(chatId);
    const info = await fidere.open(entry.sessionId);
    if (info.sessionId !== entry.sessionId) {
      entry.sessionId = info.sessionId;
      saveState(state);
    }
    return info;
  }

  async function handle({ chatId, text, images }) {
    // Every inbound message is logged with its size and the first line, because
    // "the bot ignored me" is unanswerable without knowing whether anything
    // arrived at all — and a dropped event looks exactly like a slow model.
    const pictures = Array.isArray(images) ? images : [];
    const preview = text.split('\n')[0].slice(0, 60);
    log(`${chatId}: "${preview}${text.length > preview.length ? '…' : ''}" (${text.length} chars`
      + `${pictures.length ? `, ${pictures.length} image(s)` : ''})`);

    if (text.startsWith('/')) return command(chatId, text);

    if (busy.has(chatId)) {
      const queue = pending.get(chatId) || [];
      queue.push({ text, images: pictures });
      pending.set(chatId, queue);
      log(`${chatId}: queued (${queue.length} waiting, a turn is running)`);
      // One notice, not one per message: an acknowledgement for every line
      // would bury the answer it is waiting for.
      if (queue.length === 1) {
        await transport.send(chatId, '收到，这条跑完就接着处理。/stop 可以中断。');
      }
      return;
    }

    const startedAt = Date.now();
    busy.add(chatId);
    const controller = new AbortController();
    running.set(chatId, controller);
    // Declared outside `try` so a failed or aborted turn can clear the
    // placeholder instead of leaving "处理中…" on screen forever.
    let messageId = null;
    try {
      const info = await session(chatId);
      const sessionId = info.sessionId;

      // The parent message is created as a placeholder and then edited into the
      // answer. Sending one matters: without it there is silence for however
      // long the turn takes, which reads as failure. With streaming off this is
      // the first of exactly two writes; the second is the finished answer.
      messageId = await transport.send(chatId, stream ? '…' : '⏳ 处理中…');
      let answer = '';
      let status = '';
      let lastEdit = 0;
      let edits = 0;
      let lastLength = 0;
      // Set when the transport says this message can never be edited again.
      // The answer is then delivered as a fresh message at the end; patching a
      // dead message only produces rejected API calls and a stuck "…".
      let frozen = false;
      let editing = false;
      let dirty = false;
      let toolName = '';

      // The tool line goes last: it is the only part that changes while the
      // model is thinking rather than writing, and a reader watching the
      // message wants to know *why* the text stopped growing.
      const render = () => {
        const head = status ? `${status}\n\n` : '';
        const trailer = toolName ? `\n\n⚙ ${toolName}` : '';
        return `${head}${answer}${trailer}`.trim() || '…';
      };

      const flush = async (force = false) => {
        // Streaming off: nothing is patched mid-turn. The one edit after the
        // turn ends is the whole point (see `stream` in loadConfig).
        if (!stream) return;
        if (editing) { dirty = true; return; }
        if (frozen) return;
        const now = Date.now();
        const text = render();
        if (!force) {
          const wait = Math.min(EDIT_INTERVAL_MS * 1.7 ** edits, MAX_EDIT_INTERVAL_MS);
          if (now - lastEdit < wait) return;
          if (text.length - lastLength < MIN_EDITABLE_GROWTH) return;
        }
        editing = true;
        dirty = false;
        lastEdit = now;
        lastLength = text.length;
        try {
          messageId = await transport.edit(chatId, messageId, text);
          edits += 1;
        } catch (err) {
          if (err && err.notEditable) {
            frozen = true;
            log(`${chatId}: message is no longer editable; the answer goes out as a new message`);
          }
          // A dropped patch is invisible; an error bubble mid-answer is not.
        } finally {
          editing = false;
          if (dirty && !frozen) setTimeout(() => { void flush(); }, EDIT_INTERVAL_MS);
        }
      };

      await fidere.prompt(sessionId, text, (event, data) => {
        switch (event) {
          case 'text':
            answer += data.delta || '';
            toolName = '';
            void flush();
            break;
          case 'tool_start':
            toolName = data.toolName || 'tool';
            void flush(true);
            break;
          case 'tool_end':
            toolName = '';
            void flush();
            break;
          case 'turn_end':
            status = '';
            break;
          case 'warning':
            status = `⚠️ ${data.message || ''}`;
            void flush(true);
            break;
          case 'done':
          case 'error':
            break;
          default:
            break;
        }
      }, controller.signal, pictures);

      // Let an in-flight patch land before replacing the text one last time;
      // two edits racing on one message means the older text can win.
      while (editing) await new Promise((resolve) => setTimeout(resolve, 50));

      toolName = '';
      const finalText = (answer || status) ? render() : '(no output)';
      let replaced = false;
      if (!frozen) {
        try {
          await transport.edit(chatId, messageId, finalText);
          replaced = true;
        } catch (err) {
          if (!err?.notEditable) throw err;
          log(`${chatId}: message is no longer editable; the answer goes out as a new message`);
        }
      }
      if (!replaced) {
        // The placeholder on screen cannot change any more, so the only way the
        // answer reaches the person is a second message.
        await transport.send(chatId, finalText);
      }
      log(`${chatId}: replied, ${answer.length} chars, ${Math.round((Date.now() - startedAt) / 100) / 10}s`);
    } catch (err) {
      if (err.name === 'AbortError') {
        // The user asked for this; no apology needed. Without streaming the
        // placeholder never got filled, so say what happened.
        log(`${chatId}: stopped by request`);
        if (messageId && !stream) {
          await transport.edit(chatId, messageId, '(stopped)').catch(() => {});
        }
      } else if (err.status === 409) {
        await transport.send(chatId, 'The session is still generating. /stop to cancel.');
      } else {
        const notice = `⚠️ ${err.message}`;
        let shown = false;
        if (messageId && !stream) {
          try { await transport.edit(chatId, messageId, notice); shown = true; } catch { /* send instead */ }
        }
        if (!shown) await transport.send(chatId, notice);
      }
    } finally {
      busy.delete(chatId);
      running.delete(chatId);
      const queued = pending.get(chatId);
      if (queued?.length) {
        pending.delete(chatId);
        log(`${chatId}: draining ${queued.length} queued message(s) as one turn`);
        void handle({
          chatId,
          text: queued.map((q) => q.text).filter(Boolean).join('\n\n'),
          images: queued.flatMap((q) => q.images || []).slice(0, 4),
        });
      }
    }
  }

  async function command(chatId, line) {
    const [raw, ...rest] = line.split(/\s+/);
    const cmd = raw.toLowerCase();
    const arg = rest.join(' ');

    switch (cmd) {
      case '/start':
      case '/help':
        await transport.send(chatId,
          'Fidere gateway.\n\n'
          + 'Any plain message goes to the current session.\n\n'
          + '/new [prompt] — start a fresh session\n'
          + '/sessions — recent sessions\n'
          + '/use <n|id> — switch to one\n'
          + '/where — which session am I in\n'
          + '/stop — interrupt the running turn');
        return;

      case '/new': {
        const entry = record(chatId);
        entry.sessionId = null;
        const info = await fidere.open(null);
        entry.sessionId = info.sessionId;
        saveState(state);
        await transport.send(chatId, `New session ${entry.sessionId.slice(0, 8)}.`);
        if (arg) await handle({ chatId, text: arg });
        return;
      }

      case '/sessions': {
        const list = await fidere.list();
        if (list.length === 0) { await transport.send(chatId, 'No sessions yet.'); return; }
        const current = record(chatId).sessionId;
        // The API returns `label` (a name you gave it) and `firstMessage` — a
        // bare id is unrecognisable on a phone, so it is the last resort.
        const lines = list.slice(0, 8).map((s, i) => {
          const id = s.id || s.sessionId;
          const mark = id === current ? '▸ ' : `${i + 1}. `;
          const title = String(s.label || s.firstMessage || s.name || id).replace(/\s+/g, ' ').slice(0, 48);
          return `${mark}${title || id.slice(0, 8)}`;
        });
        await transport.send(chatId, lines.join('\n') + '\n\n/use <n> to switch');
        return;
      }

      case '/use': {
        if (!arg) { await transport.send(chatId, 'Usage: /use <n|id>'); return; }
        const list = await fidere.list();
        let target = list.find((s) => (s.id || s.sessionId) === arg);
        if (!target) {
          const n = Number(arg);
          if (Number.isInteger(n) && n >= 1 && n <= list.length) target = list[n - 1];
        }
        if (!target) {
          const prefix = list.find((s) => String(s.id || s.sessionId).startsWith(arg));
          target = prefix;
        }
        if (!target) { await transport.send(chatId, `No session matches "${arg}".`); return; }
        const entry = record(chatId);
        entry.sessionId = target.id || target.sessionId;
        saveState(state);
        await transport.send(chatId, `Switched to ${entry.sessionId.slice(0, 8)}.`);
        return;
      }

      case '/where': {
        const entry = record(chatId);
        if (!entry.sessionId) { await transport.send(chatId, 'No session yet; the next message starts one.'); return; }
        const info = await fidere.open(entry.sessionId).catch(() => null);
        const model = info?.model ? `\nmodel: ${info.model}` : '';
        const cwd = info?.cwd ? `\ncwd: ${info.cwd}` : '';
        await transport.send(chatId, `session ${entry.sessionId.slice(0, 8)}${model}${cwd}`);
        return;
      }

      case '/stop': {
        const entry = record(chatId);
        if (!entry.sessionId) { await transport.send(chatId, 'Nothing is running.'); return; }
        running.get(chatId)?.abort();
        const ok = await fidere.abort(entry.sessionId);
        await transport.send(chatId, ok ? 'Stopped.' : 'Could not stop the session.');
        return;
      }

      default:
        await transport.send(chatId, `Unknown command ${cmd}. /help`);
    }
  }

  return { handle };
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const config = loadConfig();
  const state = loadState();
  const fidere = createFidere(config.fidere);
  const transport = await loadTransport(config.name, config.settings);
  const bridge = createBridge({ fidere, transport, state, stream: config.stream });

  log(`fidere ${config.fidere.baseUrl} · transport ${transport.name}`);
  if (config.allow.size === 0) {
    log('allow list is empty: every chat will be refused, its id reported back');
  } else {
    log(`${config.allow.size} allowed chat(s)`);
  }

  try {
    const health = await fidere.list();
    log(`fidere reachable, ${health.length} session(s) on disk`);
  } catch (err) {
    throw new Error(`Cannot reach Fidere at ${config.fidere.baseUrl}: ${err.message}`);
  }

  process.on('SIGINT', () => { log('stopping'); process.exit(0); });
  process.on('SIGTERM', () => { log('stopping'); process.exit(0); });

  await transport.start((message) => bridge.handle(message));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`[gateway] ${err.message}`);
    process.exit(1);
  });
}

export { clamp, createBridge, createFidere, loadConfig, loadTransport, readSSE };
