#!/usr/bin/env node
/*
 * Minimal UI smoke test for Fidere.
 *
 * It starts a temporary static/API stub server, launches headless Chrome and
 * exercises the parts that are easy to regress: SSE chunk parsing, safe
 * markdown, streaming scroll-follow, tool blocks, and the conversation ruler.
 *
 * Usage: npm run smoke
 * Requirements: Node 22+ (global WebSocket), Chrome/Chromium installed.
 */
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const chromePath = CHROME_CANDIDATES.find(candidate => existsSync(candidate));
if (!chromePath) {
  console.error('Chrome/Chromium not found. Set CHROME_PATH or install Chrome.');
  process.exit(1);
}
if (typeof WebSocket === 'undefined') {
  console.error('This smoke test requires Node 22+ (global WebSocket).');
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const smokeSession = {
  sessionId: 'smoke',
  messages: [],
  isStreaming: false,
  model: 'smoke-model',
  currentModel: { provider: 'smoke', id: 'smoke-model', name: 'Smoke Model' },
};

function sendJson(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');

  if (url.pathname === '/api/sessions' && req.method === 'GET') {
    return sendJson(res, [{
      id: 'smoke',
      messageCount: 0,
      isStreaming: false,
      firstMessage: 'Smoke test',
      label: 'Smoke test',
      // The sidebar prints the time for today and the date for anything older.
      updatedAt: new Date().toISOString(),
      created: new Date().toISOString(),
    }, {
      id: 'smoke-old',
      messageCount: 12,
      isStreaming: false,
      firstMessage: 'Older smoke test',
      label: 'Older smoke test',
      updatedAt: '2020-03-04T05:06:07.000Z',
      created: '2020-03-04T05:06:07.000Z',
    }]);
  }
  if (url.pathname === '/api/sessions' && req.method === 'POST') {
    return sendJson(res, { sessionId: 'smoke', messages: [] });
  }
  if (url.pathname === '/api/sessions/smoke' && req.method === 'GET') {
    return sendJson(res, smokeSession);
  }
  if (url.pathname === '/api/sessions/search' && req.method === 'GET') {
    const query = (url.searchParams.get('q') || '').toLowerCase();
    if (!query.includes('needle')) return sendJson(res, []);
    const stamp = '2026-01-02T03:04:05.000Z';
    return sendJson(res, [{
      id: 'smoke',
      label: 'Smoke test',
      firstMessage: 'Needle hunt',
      cwd: '/tmp/smoke',
      cwdExists: true,
      messageCount: 2,
      created: stamp,
      updatedAt: stamp,
      score: 4,
      hits: [
        { role: 'user', snippet: 'where is the needle?' },
        { role: 'assistant', snippet: 'the needle is in the drawer' },
      ],
    }, {
      id: 'smoke-old',
      label: 'Older smoke test',
      firstMessage: 'Another needle',
      cwd: '/tmp/smoke',
      cwdExists: true,
      messageCount: 12,
      created: '2020-03-04T05:06:07.000Z',
      updatedAt: '2020-03-04T05:06:07.000Z',
      score: 1,
      hits: [{ role: 'assistant', snippet: 'one more needle for good measure' }],
    }]);
  }
  if (url.pathname === '/api/sessions/smoke/status') {
    return sendJson(res, { sessionId: 'smoke', isStreaming: false });
  }
  if (url.pathname === '/api/commands') {
    return sendJson(res, { commands: [] });
  }
  if (url.pathname === '/api/models') {
    return sendJson(res, {
      models: 3,
      grouped: {
        smoke: [{ id: 'smoke-model', name: 'Smoke Model', reasoning: false, input: ['text'] }],
        other: [{ id: 'other-model', name: 'Other Model', reasoning: true, input: ['text'] }],
        third: [{ id: 'third-model', name: 'Third Model', reasoning: false, input: ['text'] }],
      },
    });
  }
  if (url.pathname === '/api/tasks' && req.method === 'GET') {
    return sendJson(res, {
      running: null,
      enabled: true,
      workflows: [
        {
          name: 'alpha-task',
          description: 'First scheduled task',
          schedule: 'daily 08:00',
          budgetUsd: 0.4,
          lastRun: '2026-11-13T00:00:00.000Z',
          lastOk: true,
          nextRunAt: '2026-11-14T00:00:00.000Z',
        },
        {
          name: 'beta-task',
          description: 'Manual only',
          schedule: null,
          budgetUsd: 0.05,
          lastRun: null,
          lastOk: null,
          nextRunAt: null,
        },
      ],
      today: { day: '2026-11-13', runs: 3, ok: 2, failed: 1, costUsd: 0.0123 },
    });
  }
  if (/^\/api\/tasks\/[^/]+\/run$/.test(url.pathname) && req.method === 'POST') {
    return sendJson(res, { started: 'alpha-task' }, 202);
  }
  if (url.pathname.startsWith('/api/')) {
    return sendJson(res, { error: 'not found' }, 404);
  }

  const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
  const fullPath = path.join(PUBLIC_DIR, rel);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const body = await readFile(fullPath);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(fullPath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const appPort = server.address().port;
const debugPort = 9400 + Math.floor(Math.random() * 300);
const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'fidere-smoke-'));
const chrome = spawn(chromePath, [
  '--headless=new',
  `--remote-debugging-port=${debugPort}`,
  `--user-data-dir=${userDataDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--no-sandbox',
  'about:blank',
], { stdio: 'ignore' });

let ws;
const pageErrors = [];

async function waitForTarget() {
  for (let i = 0; i < 80; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const page = targets.find(target => target.type === 'page');
      if (page?.webSocketDebuggerUrl) return page;
    } catch {}
    await sleep(150);
  }
  throw new Error('Chrome did not expose a page target');
}

try {
  const page = await waitForTarget();
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let messageId = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') {
      pageErrors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text);
    }
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });

  function send(method, params = {}) {
    const id = ++messageId;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise(resolve => pending.set(id, resolve));
  }

  async function evaluate(expression, awaitPromise = false) {
    const response = await send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (response.result?.exceptionDetails) {
      throw new Error(JSON.stringify(response.result.exceptionDetails));
    }
    return response.result?.result?.value;
  }

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
  });
  // The assertions below are written against the English copy. Pin the locale
  // so a machine whose browser prefers another language still passes.
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('fidere-locale', 'en'); } catch {}`,
  });
  await send('Page.navigate', { url: `http://127.0.0.1:${appPort}/` });

  // Wait for the app to finish its initial session switch.
  let ready = false;
  for (let i = 0; i < 60; i++) {
    ready = await evaluate(`(() => {
      try { return Boolean(window.__fidere) && window.__fidere.state.sessionId === 'smoke'; }
      catch { return false; }
    })()`).catch(() => false);
    if (ready) break;
    await sleep(150);
  }
  if (!ready) throw new Error('App did not initialize');

  const results = await evaluate(`(${browserTests.toString()})()`, true);
  const failures = results.filter(result => !result.ok);

  for (const result of results) {
    console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.detail ? '  — ' + result.detail : ''}`);
  }
  if (pageErrors.length) {
    console.log('\nPage exceptions:');
    for (const error of pageErrors) console.log('  ' + error);
  }

  if (failures.length || pageErrors.length) {
    console.error(`\n${failures.length} failed check(s).`);
    process.exitCode = 1;
  } else {
    console.log(`\n${results.length} checks passed.`);
  }
} catch (error) {
  console.error(error.stack || error);
  process.exitCode = 1;
} finally {
  try { ws?.close(); } catch {}
  chrome.kill('SIGKILL');
  await Promise.race([new Promise((resolve) => chrome.once('exit', resolve)), sleep(5000)]);
  server.close();
  await removeProfile(userDataDir);
}

// Chrome's renderers keep writing into the profile for a moment after SIGKILL.
// On a Linux runner that loses the race and rmdir fails with ENOTEMPTY, which
// turned a run of 77 passing checks into a failed job. The directory is only a
// temp profile, so a final failure is not worth failing the test over.
async function removeProfile(dir, attempts = 10) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (!['ENOTEMPTY', 'EBUSY', 'EPERM', 'ENOENT'].includes(err.code) || attempt === attempts - 1) return;
      await sleep(200);
    }
  }
}

/*
 * Runs inside the browser. Keep this self-contained: it is serialized with
 * Function.prototype.toString() and evaluated in the page.
 */
async function browserTests() {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 300) });
  };
  const chat = document.querySelector('#chatMessages');
  const distanceToBottom = () => Math.round(chat.scrollHeight - chat.scrollTop - chat.clientHeight);

  const api = window.__fidere;
  if (!api) throw new Error('window.__fidere is missing');
  const {
    state, appendMessage, handleSSEEvent, scrollToBottom,
    renderWorkingIndicator, createSSEParser, renderMarkdown,
  } = api;
  const stopSessionPoll = api.stopSessionPoll;

  stopSessionPoll();
  document.querySelectorAll('#chatMessages > *').forEach(element => element.remove());
  state.messages = [];
  state.pendingAttachments = [];
  state.uploading = 0;
  state.isStreaming = false;

  // ── SSE parser: chunks split inside event/data lines ────────────────────
  const sseEvents = [];
  const parser = createSSEParser((type, data) => sseEvents.push({ type, data }));
  const wire = 'event: text\ndata: {"delta":"a"}\n\nevent: thinking\ndata: {"delta":"b"}\n\n';
  const cuts = [3, 11, 18, 27, 39, wire.length];
  let cursor = 0;
  for (const cut of cuts) {
    parser.push(wire.slice(cursor, cut));
    cursor = cut;
  }
  parser.end();
  check(
    'SSE parser handles split chunks',
    sseEvents.length === 2 && sseEvents[0].type === 'text' && sseEvents[1].data.delta === 'b',
    JSON.stringify(sseEvents),
  );

  // ── Markdown safety and lists ────────────────────────────────────────────
  const safeHtml = renderMarkdown('hello <img src=x onerror="alert(1)">');
  check(
    'markdown escapes raw HTML',
    !safeHtml.includes('<img') && safeHtml.includes('&lt;img'),
    safeHtml,
  );
  const listHtml = renderMarkdown('- one\n- two');
  check(
    'markdown renders a single list',
    (listHtml.match(/<li>/g) || []).length === 2 && listHtml.includes('<ul>') && !listHtml.includes('<ol>'),
    listHtml,
  );
  const linkHtml = renderMarkdown('[example](https://example.com)');
  check(
    'markdown renders safe links',
    linkHtml.includes('<a href="https://example.com"') && linkHtml.includes('rel="noopener noreferrer"'),
    linkHtml,
  );
  const badLinkHtml = renderMarkdown('[bad](javascript:alert(1))');
  check('markdown rejects javascript URLs', !badLinkHtml.includes('<a '), badLinkHtml);

  // ── Streaming transcript setup ───────────────────────────────────────────
  const baseline = Array.from({ length: 8 }, (_, i) => 'Baseline paragraph ' + i + '. ' + 'Earlier conversation text. '.repeat(12)).join('\n\n');
  for (let i = 0; i < 14; i++) {
    appendMessage({
      id: 'base_' + i,
      role: i % 2 ? 'assistant' : 'user',
      content: baseline,
      toolCalls: [],
      thinking: '',
      timestamp: new Date().toISOString(),
    });
  }

  const assistant = { id: 'smoke_assistant', role: 'assistant', content: '', toolCalls: [], thinking: '', timestamp: new Date().toISOString() };
  state.messages.push(assistant);
  const assistantEl = appendMessage(assistant);
  // sendPrompt expands a live reply right after appending it.
  assistantEl.querySelector('.btn-msg-details')?.click();
  const contentEl = document.createElement('div');
  contentEl.className = 'msg-stream';
  assistantEl.querySelector('.msg-steps').appendChild(contentEl);
  const workingEl = document.createElement('div');
  workingEl.className = 'working-indicator';
  workingEl.innerHTML = renderWorkingIndicator();
  assistantEl.querySelector('.msg-steps').appendChild(workingEl);
  const ctx = {
    sessionId: state.sessionId,
    contentEl,
    assistantEl,
    assistantMsg: assistant,
    currentText: '',
    currentThinking: '',
    activeThinkingText: '',
    thinkingBlockEl: null,
    thinkingBodyEl: null,
    toolBlocks: [],
    workingEl,
  };
  scrollToBottom(true);
  await wait(80);

  // ── Thinking and tool output keep following the bottom ───────────────────
  handleSSEEvent('message_start', {}, ctx);
  handleSSEEvent('thinking_start', {}, ctx);
  for (let i = 0; i < 24; i++) {
    handleSSEEvent('thinking', { delta: 'thinking line ' + i + '\n' }, ctx);
  }
  await wait(120);
  check('thinking stream follows the bottom', api.stickToBottom && distanceToBottom() <= 2, `dist=${distanceToBottom()} stick=${api.stickToBottom}`);

  handleSSEEvent('tool_start', { toolCallId: 'tool_smoke', toolName: 'bash', input: { command: 'echo test' } }, ctx);
  handleSSEEvent('tool_update', { toolCallId: 'tool_smoke', output: 'streamed tool output' }, ctx);
  handleSSEEvent('tool_end', { toolCallId: 'tool_smoke', isError: false, output: 'tool finished' }, ctx);
  for (let i = 0; i < 8; i++) {
    handleSSEEvent('text', { delta: 'answer chunk ' + i + ' ' }, ctx);
  }
  await wait(150);
  const toolBlock = contentEl.querySelector('.tool-block[data-tool-id="tool_smoke"]');
  check(
    'tool block survives a text rebuild',
    Boolean(toolBlock) && toolBlock.querySelector('.tool-status')?.textContent === 'Done',
    toolBlock?.textContent?.replace(/\s+/g, ' ').slice(0, 80),
  );
  const toolHeader = toolBlock?.querySelector('.tool-header');
  toolHeader?.click();
  check(
    'inline tool toggle still works',
    Boolean(toolHeader?.classList.contains('open')) && Boolean(toolBlock?.querySelector('.tool-body')?.classList.contains('open')),
    toolHeader?.className,
  );
  toolHeader?.click();

  handleSSEEvent('message_start', {}, ctx);
  handleSSEEvent('thinking_start', {}, ctx);
  handleSSEEvent('thinking', { delta: 'second thought' }, ctx);
  await wait(50);
  const thinkingBlocks = contentEl.querySelectorAll('.thinking-block');
  const lastThinkingText = thinkingBlocks[thinkingBlocks.length - 1]?.querySelector('.thinking-body')?.textContent;
  check('new thinking block keeps its own text', lastThinkingText === 'second thought', lastThinkingText);
  check('text stream follows the bottom', api.stickToBottom && distanceToBottom() <= 2, `dist=${distanceToBottom()}`);

  // ── Per-reply details toggle: hide this reply's reasoning and tools ────
  const detailsBtn = assistantEl.querySelector('.btn-msg-details');
  const liveThinkingEl = thinkingBlocks[thinkingBlocks.length - 1];
  const liveToolEl = contentEl.querySelector('.tool-block[data-tool-id="tool_smoke"]');
  const visible = element => element && getComputedStyle(element).display !== 'none';
  check(
    'reply details button is shown while streaming',
    Boolean(detailsBtn) &&
      !detailsBtn.classList.contains('hidden') &&
      detailsBtn.getAttribute('aria-expanded') === 'true' &&
      detailsBtn.textContent.includes('3 steps'),
    detailsBtn?.textContent,
  );
  detailsBtn.click();
  await wait(60);
  check(
    'reply details button hides thinking and tool blocks',
    assistantEl.classList.contains('details-collapsed') &&
      !visible(liveThinkingEl) &&
      !visible(liveToolEl) &&
      detailsBtn.getAttribute('aria-expanded') === 'false' &&
      detailsBtn.textContent.includes('Show thinking'),
    `${detailsBtn.className} aria=${detailsBtn.getAttribute('aria-expanded')}`,
  );
  check(
    'collapsed reply keeps its answer text',
    visible(contentEl.querySelector('.msg-answer p')),
    contentEl.querySelector('.msg-answer p')?.textContent?.slice(0, 40),
  );
  const detailsOnlySteps = [...assistantEl.querySelectorAll('.msg-step.details-only-step')];
  check(
    'collapsed reply hides details-only steps',
    detailsOnlySteps.every(step => getComputedStyle(step).display === 'none'),
    [...assistantEl.querySelectorAll('.msg-step')]
      .map(step => `${step.className}=${getComputedStyle(step).display}`)
      .join(' || '),
  );
  detailsBtn.click();
  await wait(60);
  check(
    'reply details button restores thinking and tool blocks',
    !assistantEl.classList.contains('details-collapsed') &&
      visible(liveThinkingEl) &&
      visible(liveToolEl) &&
      detailsBtn.getAttribute('aria-expanded') === 'true',
    `${detailsBtn.className} aria=${detailsBtn.getAttribute('aria-expanded')}`,
  );

  handleSSEEvent('message_end', {
    usage: { input: 120, output: 30, cacheRead: 1000, cacheWrite: 0, totalTokens: 1150, cost: { total: 0.0012 } },
    timestamp: '2026-01-02T03:04:05.000Z',
  }, ctx);
  await wait(50);
  const liveTime = assistantEl.querySelector('.msg-time')?.textContent || '';
  const liveUsage = assistantEl.querySelector('.msg-usage')?.textContent || '';
  check(
    'live message has a timestamp',
    /\d{1,2}:\d{2}/.test(liveTime),
    liveTime,
  );
  check(
    'live message shows token usage',
    liveUsage.includes('↑120') && liveUsage.includes('↓30'),
    liveUsage,
  );
  const todayStamp = document.querySelector('.session-item[data-sid="smoke"] .session-time')?.textContent?.trim() || '';
  const oldStamp = document.querySelector('.session-item[data-sid="smoke-old"] .session-time')?.textContent?.trim() || '';
  const oldStampTitle = document.querySelector('.session-item[data-sid="smoke-old"] .session-time')?.getAttribute('title') || '';
  check(
    'sidebar session shows a time for today',
    /\d{1,2}:\d{2}/.test(todayStamp),
    todayStamp,
  );
  check(
    'sidebar session shows a date when older',
    oldStamp && !/\d{1,2}:\d{2}/.test(oldStamp) && /\d/.test(oldStamp) && /2020/.test(oldStampTitle),
    `stamp=${oldStamp} title=${oldStampTitle}`,
  );
  check(
    'sidebar shows session token usage',
    !document.querySelector('#sidebarUsage')?.classList.contains('hidden') &&
      document.querySelector('#sidebarUsage')?.textContent.includes('↑120'),
    document.querySelector('#sidebarUsage')?.textContent,
  );

  // ── Reading history must not move while output continues ────────────────
  chat.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  chat.scrollTop -= 900;
  await wait(120);
  const readingTop = chat.scrollTop;
  for (let i = 0; i < 12; i++) {
    handleSSEEvent('thinking', { delta: 'more while reading ' + i + '\n' }, ctx);
  }
  await wait(120);
  check(
    'reading stays frozen during stream',
    Math.abs(chat.scrollTop - readingTop) <= 1 && !api.stickToBottom,
    `moved=${Math.round(chat.scrollTop - readingTop)}px stick=${api.stickToBottom}`,
  );
  const jumpButton = document.querySelector('#btnScrollBottom');
  check(
    'jump button marks new output',
    !jumpButton.classList.contains('hidden') && jumpButton.classList.contains('has-new'),
    jumpButton.className,
  );

  jumpButton.click();
  for (let i = 0; i < 8; i++) {
    handleSSEEvent('text', { delta: 'after jump ' + i + ' ' }, ctx);
  }
  await wait(150);
  check('jump-to-latest resumes following', api.stickToBottom && distanceToBottom() <= 2, `dist=${distanceToBottom()}`);
  check(
    'jump button clears the new-output marker',
    jumpButton.classList.contains('hidden') && !jumpButton.classList.contains('has-new'),
    jumpButton.className,
  );

  // ── Full re-render preserves expanded blocks ─────────────────────────────
  state.messages = [
    {
      id: 'persist',
      role: 'assistant',
      content: '',
      thinking: 'some reasoning',
      toolCalls: [{ id: 'persist-tool', name: 'bash', input: { command: 'x' }, result: 'ok', isError: false }],
      timestamp: new Date().toISOString(),
    },
    {
      id: 'persist_tail',
      role: 'assistant',
      content: 'done',
      thinking: '',
      toolCalls: [],
      timestamp: new Date().toISOString(),
    },
  ];
  document.querySelectorAll('#chatMessages > *').forEach(element => element.remove());
  api.renderAllMessages();
  await wait(80);
  const persistMsg = document.querySelector('.msg[data-id="persist"]');
  const persistTool = persistMsg?.querySelector('.tool-block');
  const persistThinking = persistMsg?.querySelector('.thinking-block');
  const persistSteps = [...(persistMsg?.querySelectorAll('.msg-step') || [])];
  check(
    'collapsed multi-step reply hides details-only steps',
    persistSteps.length === 2 &&
      persistSteps[0].classList.contains('details-only-step') &&
      getComputedStyle(persistSteps[0]).display === 'none' &&
      getComputedStyle(persistSteps[1]).display !== 'none' &&
      getComputedStyle(persistSteps[1]).borderTopWidth === '0px',
    `steps=${persistSteps.length} border=${persistSteps[1] ? getComputedStyle(persistSteps[1]).borderTopWidth : 'n/a'}`,
  );
  toggleToolBlock(persistTool.querySelector('.tool-header'));
  toggleToolBlock(persistThinking.querySelector('.thinking-body'));
  api.renderAllMessages({ forceScroll: false });
  await wait(80);
  const reRendered = document.querySelector('.msg[data-id="persist"]');
  check(
    'full re-render preserves expanded blocks',
    Boolean(reRendered?.querySelector('.tool-block .tool-body.open')) && Boolean(reRendered?.querySelector('.thinking-block .thinking-body.open')),
    reRendered ? 'ok' : 'message missing',
  );

  // ── Ruler: all prompts retained, min gap, click and keyboard ────────────
  document.querySelectorAll('#chatMessages > *').forEach(element => element.remove());
  for (let i = 0; i < 90; i++) {
    appendMessage({ id: 'ru' + i, role: 'user', content: 'prompt ' + i, toolCalls: [], thinking: '', timestamp: new Date().toISOString() });
    appendMessage({ id: 'ra' + i, role: 'assistant', content: 'reply ' + i, toolCalls: [], thinking: '', timestamp: new Date().toISOString() });
  }
  await wait(300);

  const track = document.querySelector('#rulerTrack');
  const ticks = [...document.querySelectorAll('.ruler-tick')];
  check('ruler keeps every prompt', ticks.length === 90, `ticks=${ticks.length}`);

  const visibleTicks = ticks.filter(tick => {
    const y = parseFloat(tick.style.top);
    return y >= -6 && y <= track.clientHeight + 6;
  });
  const ys = visibleTicks.map(tick => parseFloat(tick.style.top)).sort((a, b) => a - b);
  const gaps = ys.slice(1).map((y, i) => y - ys[i]);
  check('ruler enforces minimum gap', gaps.length > 0 && Math.min(...gaps) >= 8.9, `min=${Math.min(...gaps).toFixed(2)}px`);

  const targetTick = visibleTicks[Math.floor(visibleTicks.length / 2)];
  const tickRect = targetTick.getBoundingClientRect();
  const trackRect = track.getBoundingClientRect();
  const beforeClick = chat.scrollTop;
  track.dispatchEvent(new PointerEvent('pointerdown', {
    clientX: trackRect.right - 5, clientY: tickRect.top + tickRect.height / 2,
    bubbles: true, button: 0, pointerId: 1,
  }));
  track.dispatchEvent(new PointerEvent('pointerup', {
    clientX: trackRect.right - 5, clientY: tickRect.top + tickRect.height / 2,
    bubbles: true, button: 0, pointerId: 1,
  }));
  await wait(150);
  check('ruler click jumps', Math.abs(chat.scrollTop - beforeClick) > 10, `delta=${Math.round(chat.scrollTop - beforeClick)}px`);

  track.focus();
  track.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  await wait(120);
  check('ruler Home goes to the first prompt', chat.scrollTop <= 2, `top=${Math.round(chat.scrollTop)}`);
  track.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  await wait(120);
  check(
    'ruler End goes to the last prompt',
    chat.scrollTop >= chat.scrollHeight - chat.clientHeight - 2,
    `top=${Math.round(chat.scrollTop)} max=${Math.round(chat.scrollHeight - chat.clientHeight)}`,
  );

  // ── Short conversation keeps the fixed pitch and is centred ─────────────
  // Three prompts used to be stretched across the whole rail; they must now
  // stay 9px apart and sit as one centred block.
  document.querySelectorAll('#chatMessages > *').forEach(element => element.remove());
  state.messages = [];
  for (let i = 0; i < 3; i++) {
    const userMessage = {
      id: 'few_user_' + i, role: 'user', content: 'short prompt ' + i,
      toolCalls: [], thinking: '', timestamp: new Date().toISOString(),
    };
    const replyMessage = {
      id: 'few_reply_' + i, role: 'assistant',
      content: ('filler paragraph ' + i + '\n\n').repeat(120),
      toolCalls: [], thinking: '', timestamp: new Date().toISOString(),
    };
    state.messages.push(userMessage, replyMessage);
    appendMessage(userMessage);
    appendMessage(replyMessage);
  }
  scrollToBottom(true);
  await wait(300);

  const fewTicks = [...document.querySelectorAll('.ruler-tick')]
    .map(tick => parseFloat(tick.style.top))
    .sort((a, b) => a - b);
  const fewGaps = fewTicks.slice(1).map((y, i) => y - fewTicks[i]);
  const fewCentre = fewTicks.length ? (fewTicks[0] + fewTicks[fewTicks.length - 1]) / 2 : -1;
  // ── Short conversation keeps a comfortable pitch, centred ───────────────
  // Three prompts used to be stretched across the whole rail; they must now
  // keep the 18px comfortable pitch and sit as one centred block.
  check(
    'short ruler keeps a comfortable pitch',
    fewTicks.length === 3 && fewGaps.every(gap => Math.abs(gap - 18) < 0.2),
    `ticks=${fewTicks.length} gaps=${fewGaps.map(gap => gap.toFixed(2)).join(',')}`,
  );
  check(
    'short ruler is centred on the rail',
    Math.abs(fewCentre - track.clientHeight / 2) <= 1,
    `centre=${fewCentre.toFixed(1)} railMid=${(track.clientHeight / 2).toFixed(1)}`,
  );

  // ── Find in conversation ─────────────────────────────────────────────────
  // ⌘/Ctrl+F must search the transcript only, count every hit, and release the
  // painted ranges when it closes. The ranges are live DOM objects: a leak
  // would keep stale highlights alive across a session switch.
  document.querySelectorAll('#chatMessages > *').forEach(element => element.remove());
  state.messages = [];
  const findUserMessage = {
    id: 'find_user', role: 'user', content: 'alpha needle beta',
    toolCalls: [], thinking: '', timestamp: new Date().toISOString(),
  };
  const findReplyMessage = {
    id: 'find_reply', role: 'assistant', content: 'gamma needle delta\n\nneedle again',
    toolCalls: [], thinking: '', timestamp: new Date().toISOString(),
  };
  state.messages.push(findUserMessage, findReplyMessage);
  appendMessage(findUserMessage);
  appendMessage(findReplyMessage);
  await wait(200);

  const findBar = document.querySelector('#findBar');
  const findInput = document.querySelector('#findInput');
  const findCount = document.querySelector('#findCount');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true }));
  check('find bar opens with ⌘F', !findBar.classList.contains('hidden'), `hidden=${findBar.classList.contains('hidden')}`);
  check('find bar focuses its input', document.activeElement === findInput, `active=${document.activeElement?.id}`);

  findInput.value = 'needle';
  findInput.dispatchEvent(new Event('input', { bubbles: true }));
  await wait(200);
  check('find counts every match', findCount.textContent.trim() === '1/3', findCount.textContent.trim());
  const painted = CSS.highlights?.get('fidere-find')?.size ?? -1;
  check('find paints all matches', painted === 3, `painted=${painted}`);

  document.querySelector('#btnFindNext').click();
  await wait(150);
  check('find next advances', findCount.textContent.trim() === '2/3', findCount.textContent.trim());

  findInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await wait(150);
  check('Enter advances to the next match', findCount.textContent.trim() === '3/3', findCount.textContent.trim());

  findInput.value = 'nothing-here';
  findInput.dispatchEvent(new Event('input', { bubbles: true }));
  await wait(200);
  check('find reports no results', findCount.textContent.trim() === 'No results', findCount.textContent.trim());

  findInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(150);
  const cleared = !CSS.highlights?.has('fidere-find') && !CSS.highlights?.has('fidere-find-active');
  check('Escape closes find and clears highlights', findBar.classList.contains('hidden') && cleared,
    `hidden=${findBar.classList.contains('hidden')} cleared=${cleared}`);

  // ── Consecutive assistant steps group under one avatar ───────────────────
  document.querySelectorAll('#chatMessages > *').forEach(element => element.remove());
  api.state.messages = [];

  let copiedText = null;
  try {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { copiedText = text; } },
    });
  } catch {}

  const groupOne = {
    id: 'group_one', role: 'assistant', content: 'copy **me**',
    toolCalls: [], thinking: '', timestamp: '2026-01-02T03:04:05.000Z',
    usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: 0.001 },
  };
  const groupTwo = {
    id: 'group_two', role: 'assistant', content: '', thinking: 'step two reasoning',
    toolCalls: [{ id: 'group_tool', name: 'bash', input: {}, result: 'ok', isError: false }],
    timestamp: new Date().toISOString(),
  };
  const groupThree = {
    id: 'group_three', role: 'assistant', content: 'final text',
    toolCalls: [], thinking: '', timestamp: '2026-01-02T03:05:05.000Z',
    usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 55, cost: 0.0005 },
  };
  api.state.messages.push(groupOne, groupTwo, groupThree);
  const groupEl = api.appendMessage(groupOne);
  api.appendMessage(groupTwo);
  api.appendMessage(groupThree);

  const groupEls = [...document.querySelectorAll('#chatMessages .msg-assistant')];
  const groupCopyBtn = groupEl.querySelector('.msg-copy-btn');
  groupCopyBtn?.click();
  await wait(80);
  check(
    'consecutive assistant steps share one avatar',
    groupEls.length === 1 &&
      groupEl.querySelectorAll('.msg-step').length === 3 &&
      groupEl.querySelectorAll('.msg-avatar').length === 1,
    `groups=${groupEls.length} steps=${groupEl.querySelectorAll('.msg-step').length}`,
  );
  check(
    'grouped copy joins assistant text and ignores thinking/tools',
    copiedText === 'copy **me**\n\nfinal text' && !groupCopyBtn?.classList.contains('hidden'),
    `copied=${copiedText}`,
  );
  check(
    'grouped reply has one copy button',
    groupEl.querySelectorAll('.msg-copy-btn').length === 1,
    `buttons=${groupEl.querySelectorAll('.msg-copy-btn').length}`,
  );
  check(
    'grouped reply sums token usage',
    (groupEl.querySelector('.msg-usage')?.textContent || '').includes('↑150') &&
      (groupEl.querySelector('.msg-usage')?.textContent || '').includes('↓15') &&
      (groupEl.querySelector('.msg-usage')?.textContent || '').includes('$0.0015'),
    groupEl.querySelector('.msg-usage')?.textContent,
  );
  check(
    'grouped reply has one timestamp',
    /\d{1,2}:\d{2}/.test(groupEl.querySelector('.msg-time')?.textContent || ''),
    groupEl.querySelector('.msg-time')?.textContent,
  );

  const cnyMsg = {
    id: 'cny_usage', role: 'assistant', content: 'priced in CNY',
    usage: { input: 1000, output: 1000, cost: 2.5, currency: 'CNY' },
    timestamp: new Date().toISOString(),
  };
  const cnyEl = api.appendMessage(cnyMsg);
  await wait(20);
  check(
    'usage keeps the vendor currency',
    (cnyEl.querySelector('.msg-usage')?.textContent || '').includes('¥2.50'),
    cnyEl.querySelector('.msg-usage')?.textContent,
  );
  cnyEl.remove();

  api.state.messages = [];
  document.querySelectorAll('#chatMessages > *').forEach(element => element.remove());

  const emptyCopyMsg = {
    id: 'copy_empty', role: 'assistant', content: '', thinking: 'reasoning only',
    toolCalls: [{ id: 'copy_empty_tool', name: 'bash', input: {}, result: 'ok', isError: false }],
    timestamp: new Date().toISOString(),
  };
  api.state.messages.push(emptyCopyMsg);
  const emptyCopyEl = api.appendMessage(emptyCopyMsg);
  const emptyCopyBtn = emptyCopyEl.querySelector('.msg-copy-btn');
  check(
    'copy button is hidden for thinking/tool-only messages',
    emptyCopyBtn?.classList.contains('hidden'),
    emptyCopyBtn?.className,
  );
  api.state.messages = [];
  document.querySelectorAll('#chatMessages > *').forEach(element => element.remove());

  // ── Model picker collapses non-current providers ─────────────────────────
  document.querySelector('#btnModelSelector')?.click();
  await wait(150);
  const providerGroups = [...document.querySelectorAll('#modelList .model-provider-group')];
  const smokeGroup = providerGroups.find(group => group.querySelector('.model-provider-name')?.textContent === 'smoke');
  const otherGroup = providerGroups.find(group => group.querySelector('.model-provider-name')?.textContent === 'other');
  const thirdGroup = providerGroups.find(group => group.querySelector('.model-provider-name')?.textContent === 'third');
  check(
    'model picker expands only the current provider',
    Boolean(smokeGroup) &&
      !smokeGroup.classList.contains('collapsed') &&
      otherGroup?.classList.contains('collapsed') &&
      thirdGroup?.classList.contains('collapsed') &&
      otherGroup?.querySelector('.model-provider-models')?.classList.contains('hidden'),
    providerGroups.map(group => group.querySelector('.model-provider-name')?.textContent + ':' + group.classList.contains('collapsed')).join(','),
  );
  otherGroup?.querySelector('.model-provider-header')?.click();
  await wait(30);
  const otherGroupAfter = [...document.querySelectorAll('#modelList .model-provider-group')]
    .find(group => group.querySelector('.model-provider-name')?.textContent === 'other');
  check(
    'model picker provider can be expanded',
    !otherGroupAfter?.classList.contains('collapsed') &&
      !otherGroupAfter?.querySelector('.model-provider-models')?.classList.contains('hidden') &&
      otherGroupAfter?.querySelectorAll('.model-item').length === 1,
    otherGroupAfter?.className,
  );
  document.querySelector('#btnModalClose')?.click();

  // ── Edit and resend a historical user message ────────────────────────────
  const editMsg = {
    id: 'edit_test', entryId: 'entry_edit', role: 'user', content: 'editable text',
    toolCalls: [], thinking: '', timestamp: new Date().toISOString(),
  };
  api.state.messages.push(editMsg);
  const editEl = api.appendMessage(editMsg);
  const editBtn = editEl.querySelector('.msg-edit-btn');
  check(
    'edit button appears for historical user messages',
    Boolean(editBtn) && !editBtn.classList.contains('hidden'),
    editBtn?.className,
  );
  editBtn?.click();
  await wait(30);
  check(
    'edit loads the message into the composer',
    !document.querySelector('#editBanner')?.classList.contains('hidden') &&
      document.querySelector('#promptInput')?.value === 'editable text' &&
      api.state.editing?.entryId === 'entry_edit',
    document.querySelector('#promptInput')?.value,
  );
  document.querySelector('#btnCancelEdit')?.click();
  await wait(30);
  check(
    'cancel edit closes the banner and restores the composer',
    document.querySelector('#editBanner')?.classList.contains('hidden') &&
      document.querySelector('#promptInput')?.value === '' &&
      !api.state.editing,
    document.querySelector('#promptInput')?.value,
  );
  api.state.messages.pop();
  editEl.remove();

  // ── Edit resend branches, switches and sends ─────────────────────────────
  const branchMsg = {
    id: 'edit_branch', entryId: 'entry_branch', role: 'user', content: 'branch text',
    toolCalls: [], thinking: '', timestamp: new Date().toISOString(),
  };
  api.state.messages.push(branchMsg);
  const branchEl = api.appendMessage(branchMsg);
  branchEl.querySelector('.msg-edit-btn')?.click();
  await wait(20);

  const realBranchFetch = window.fetch;
  const branchCalls = [];
  window.fetch = async (url, opts) => {
    const target = String(url);
    if (target.includes('/branch')) {
      branchCalls.push(JSON.parse(opts?.body || '{}'));
      return new Response(JSON.stringify({ sessionId: 'smoke-branch' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (target.includes('api/sessions/smoke-branch') && (!opts?.method || opts.method === 'GET')) {
      return new Response(JSON.stringify({
        sessionId: 'smoke-branch', messages: [], isStreaming: false, model: 'Smoke',
        currentModel: { provider: 'smoke', id: 'smoke', name: 'Smoke' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (target.includes('/prompt')) {
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: text\ndata: {"delta":"edited reply"}\n\nevent: done\ndata: {}\n\n'));
          controller.close();
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return realBranchFetch(url, opts);
  };

  try {
    await api.sendPrompt('edited text');
  } finally {
    window.fetch = realBranchFetch;
  }
  check(
    'edit resend branches, switches and sends',
    api.state.sessionId === 'smoke-branch' &&
      branchCalls[0]?.entryId === 'entry_branch' &&
      api.state.messages.at(-1)?.content === 'edited reply' &&
      document.querySelector('#editBanner')?.classList.contains('hidden'),
    `session=${api.state.sessionId} branch=${JSON.stringify(branchCalls[0])} last=${api.state.messages.at(-1)?.content}`,
  );
  await window.switchSession('smoke');

  // ── HTTP rejection removes optimistic messages ────────────────────────────
  const httpErrorFetch = window.fetch;
  window.fetch = async (url, opts) => {
    if (String(url).includes('/prompt')) {
      return new Response(JSON.stringify({ error: 'simulated rejection' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return httpErrorFetch(url, opts);
  };
  api.state.isStreaming = false;
  api.state.pendingAttachments = [];
  api.state.uploading = 0;
  const beforeRejected = api.state.messages.length;
  await api.sendPrompt('http rejection test');
  window.fetch = httpErrorFetch;
  await wait(100);
  check(
    'HTTP rejection removes the optimistic message',
    api.state.isStreaming === false &&
      api.state.messages.length === beforeRejected &&
      !api.state.messages.some(message => message.content === 'http rejection test') &&
      !document.querySelector('#chatMessages .msg-content')?.textContent.includes('http rejection test'),
    `messages=${api.state.messages.length} streaming=${api.state.isStreaming}`,
  );
  check(
    'HTTP rejection shows an error',
    Boolean(document.querySelector('.msg-error')?.textContent.includes('simulated rejection')),
    document.querySelector('.msg-error')?.textContent,
  );
  const retryButton = document.querySelector('.msg-error-retry');
  check('HTTP rejection offers retry', Boolean(retryButton), retryButton?.className);

  const retryFetch = window.fetch;
  window.fetch = async (url, opts) => {
    if (String(url).includes('/prompt')) {
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: text\ndata: {"delta":"retried"}\n\nevent: done\ndata: {}\n\n'));
          controller.close();
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return retryFetch(url, opts);
  };
  retryButton?.click();

  let retried = false;
  for (let i = 0; i < 30; i++) {
    await wait(100);
    if (!api.state.isStreaming && api.state.messages.some(message => message.content === 'retried')) {
      retried = true;
      break;
    }
  }
  window.fetch = retryFetch;
  check(
    'retry re-sends the rejected message',
    retried && !document.querySelector('.msg-error'),
    `streaming=${api.state.isStreaming} messages=${api.state.messages.length}`,
  );

  api.state.messages = [];
  document.querySelectorAll('#chatMessages > *').forEach(element => element.remove());

  // ── Finished replies collapse their details automatically ────────────────
  const collapseFetch = window.fetch;
  window.fetch = async (url, opts) => {
    if (String(url).includes('/prompt')) {
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode([
            'event: thinking_start', 'data: {}', '',
            'event: thinking', 'data: {"delta":"pondering"}', '',
            'event: tool_start', 'data: {"toolCallId":"auto_tool","toolName":"bash","input":{"command":"ls"}}', '',
            'event: tool_end', 'data: {"toolCallId":"auto_tool","isError":false,"output":"ok"}', '',
            'event: text', 'data: {"delta":"auto answer"}', '',
            'event: done', 'data: {}', '',
          ].join('\n') + '\n'));
          controller.close();
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return collapseFetch(url, opts);
  };
  api.state.isStreaming = false;
  api.state.pendingAttachments = [];
  api.state.uploading = 0;
  await api.sendPrompt('auto collapse test');
  await wait(150);
  window.fetch = collapseFetch;
  const autoReply = [...document.querySelectorAll('.msg-assistant')].at(-1);
  const autoBtn = autoReply?.querySelector('.btn-msg-details');
  check(
    'finished replies collapse their details automatically',
    Boolean(autoReply?.classList.contains('details-collapsed')) &&
      autoBtn?.getAttribute('aria-expanded') === 'false' &&
      Boolean(autoReply.querySelector('.tool-block')) &&
      !visible(autoReply.querySelector('.tool-block')) &&
      autoReply.querySelector('.msg-answer')?.textContent.includes('auto answer'),
    autoReply?.className,
  );

  // ── Mid-stream disconnect recovery ───────────────────────────────────────
  const realFetch = window.fetch;
  let promptFetched = false;
  window.fetch = async (url, opts) => {
    if (String(url).includes('/prompt')) {
      promptFetched = true;
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: thinking_start\ndata: {}\n\nevent: thinking\ndata: {"delta":"partial"}\n\n'));
          setTimeout(() => controller.error(new Error('simulated network loss')), 30);
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return realFetch(url, opts);
  };

  api.state.isStreaming = false;
  api.state.pendingAttachments = [];
  api.state.uploading = 0;
  await api.sendPrompt('recovery test');
  window.fetch = realFetch;

  let recovered = false;
  for (let i = 0; i < 40; i++) {
    await wait(100);
    if (!api.state.isStreaming) { recovered = true; break; }
  }
  check('mid-stream disconnect recovers', promptFetched && recovered, `streaming=${api.state.isStreaming}`);
  check(
    'empty session restores the welcome screen',
    Boolean(document.querySelector('#chatMessages .welcome')),
    `session=${api.state.sessionId} messages=${api.state.messages.length} children=${document.querySelector('#chatMessages')?.children.length} html=${(document.querySelector('#chatMessages')?.innerHTML || '').slice(0, 80)}`,
  );

  // ── Sidebar session search ──────────────────────────────────────────────
  // The list only knows labels and first messages; "where is the needle" is
  // inside the transcript and must come back from /api/sessions/search with a
  // highlighted snippet, then open the conversation on the hit.
  const sidebarSearch = document.querySelector('#sidebarSearch');
  sidebarSearch.value = 'needle';
  sidebarSearch.dispatchEvent(new Event('input', { bubbles: true }));
  let searchRows = [];
  for (let i = 0; i < 40; i++) {
    await wait(100);
    searchRows = [...document.querySelectorAll('#sessionList .search-result')];
    if (searchRows.length) break;
  }
  check('sidebar search renders transcript hits', searchRows.length === 2, `rows=${searchRows.length}`);

  const marks = [...document.querySelectorAll('#sessionList .search-snippet mark')];
  check(
    'sidebar search highlights the query in snippets',
    marks.length === 3 && marks.every(mark => mark.textContent.toLowerCase() === 'needle'),
    `marks=${marks.length} first=${marks[0]?.textContent}`,
  );

  const firstSnippet = document.querySelector('#sessionList .search-snippet')?.textContent || '';
  check('sidebar search shows the matched sentence', firstSnippet.includes('needle'), firstSnippet);

  // Opening a hit must also land on the first match inside the transcript,
  // which is the in-conversation find bar rather than a second manual search.
  searchRows[0].click();
  await wait(700);
  const hitFindBar = document.querySelector('#findBar');
  const hitFindInput = document.querySelector('#findInput');
  check('sidebar search result opens the session', api.state.sessionId === 'smoke', `session=${api.state.sessionId}`);
  check(
    'opening a hit fills the transcript find bar',
    !hitFindBar.classList.contains('hidden') && hitFindInput.value === 'needle',
    `hidden=${hitFindBar.classList.contains('hidden')} value=${hitFindInput.value}`,
  );
  api.find.close();
  await wait(200);

  check(
    'sidebar search restores the list after opening a hit',
    document.querySelectorAll('#sessionList .search-result').length === 0
      && document.querySelectorAll('#sessionList .session-item').length >= 2,
    `rows=${document.querySelectorAll('#sessionList .session-item').length} results=${document.querySelectorAll('#sessionList .search-result').length}`,
  );

  // ── Localization ─────────────────────────────────────────────────────────
  const i18n = await import('/i18n.js');
  const localeIds = (i18n.LOCALES || []).map((locale) => locale.id).join(',');
  check(
    'locale catalogue covers seven languages',
    localeIds === 'en,zh-CN,zh-TW,zh-HK,ja,ko,ru',
    localeIds,
  );

  const langButton = document.getElementById('btnLangToggle');
  check(
    'language toggle shows the active locale',
    Boolean(langButton) && document.getElementById('langShort')?.textContent === 'EN',
    `${langButton?.className} short=${document.getElementById('langShort')?.textContent}`,
  );

  langButton?.click();
  await wait(30);
  const langMenu = document.getElementById('langMenu');
  const langItems = langMenu?.querySelectorAll('[data-locale]') || [];
  check(
    'language menu lists every locale',
    langItems.length === 7 && !langMenu.classList.contains('hidden') &&
      langButton.getAttribute('aria-expanded') === 'true',
    `items=${langItems.length} hidden=${langMenu?.classList.contains('hidden')}`,
  );
  check(
    'active locale is marked in the menu',
    langMenu?.querySelector('.lang-item.active')?.dataset.locale === 'en',
    langMenu?.querySelector('.lang-item.active')?.dataset.locale,
  );

  document.body.click();
  await wait(30);
  check(
    'language menu closes on an outside click',
    langMenu?.classList.contains('hidden') && langButton.getAttribute('aria-expanded') === 'false',
    `hidden=${langMenu?.classList.contains('hidden')}`,
  );

  document.getElementById('btnTasks')?.click();
  await wait(150);
  const taskList = document.getElementById('taskList');
  const taskRows = taskList?.querySelectorAll('.task-row') || [];
  check(
    'tasks panel lists workflows',
    taskRows.length === 2,
    `rows=${taskRows.length}`,
  );
  check(
    'tasks panel shows the day summary',
    Boolean(taskList?.querySelector('.task-summary')?.textContent.includes('3')),
    taskList?.querySelector('.task-summary')?.textContent,
  );
  check(
    'a workflow can be started from the panel',
    await (async () => {
      const button = taskList?.querySelector('[data-run]');
      if (!button) return false;
      button.click();
      await wait(200);
      return button.disabled === true;
    })(),
    'run button disabled while starting',
  );
  document.getElementById('btnTaskModalClose')?.click();
  await wait(50);
  check(
    'tasks panel closes',
    document.getElementById('taskModal')?.classList.contains('hidden'),
    `hidden=${document.getElementById('taskModal')?.classList.contains('hidden')}`,
  );

  check(
    'static HTML copy is translated',
    document.querySelector('.chat-disclaimer')?.textContent.startsWith('Built on pi agent') &&
      document.getElementById('promptInput')?.placeholder.startsWith('Message Fidere...'),
    document.querySelector('.chat-disclaimer')?.textContent?.slice(0, 32),
  );

  return results;
}
