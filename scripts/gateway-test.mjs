import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clamp, createBridge, readSSE } from '../gateway.js';
import { isAllowed, imageKeysOf, textOf } from '../transports/feishu.js';
import { MAX_IMAGE_BYTES, prepareImage, sniffImageMime } from '../transports/shared.js';

/** Feed a fake fetch body to readSSE one chunk at a time. */
function bodyOf(chunks) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield new TextEncoder().encode(chunk);
    },
  };
}

test('readSSE splits frames and survives boundaries', async () => {
  const events = [];
  // The interesting case is a frame split across two chunks: a naive
  // `split('\n\n')` per chunk drops it.
  await readSSE({ body: bodyOf([
    'event: text\ndata: {"delta":"he',
    'llo"}\n\nevent: tool_start\ndata: {"toolName":"bash"}\n\n',
  ]) }, (event, data) => events.push([event, data]));

  assert.deepEqual(events, [
    ['text', { delta: 'hello' }],
    ['tool_start', { toolName: 'bash' }],
  ]);
});

test('readSSE ignores malformed frames instead of dying', async () => {
  const events = [];
  await readSSE({ body: bodyOf(['event: text\ndata: {oops}\n\nevent: text\ndata: {"delta":"ok"}\n\n']) },
    (event, data) => events.push([event, data]));
  assert.deepEqual(events, [['text', { delta: 'ok' }]]);
});

test('clamp keeps messages inside the transport limit', () => {
  assert.equal(clamp('short'), 'short');
  const long = clamp('x'.repeat(9000));
  assert.equal(long.length, 4000);
  assert.ok(long.endsWith('…'));
});

function harness() {
  const sent = [];
  const transport = {
    name: 'mock',
    async send(chatId, text) { sent.push(text); return sent.length; },
    async edit() { return 1; },
  };
  const opened = [];
  const fidere = {
    async open(sessionId) {
      opened.push(sessionId);
      return { sessionId: sessionId || 'sess-1', model: 'm', cwd: '/tmp' };
    },
    async list() {
      return [
        { id: 'sess-1', label: '', firstMessage: 'first thing I asked' },
        { id: 'sess-2', label: 'named', firstMessage: 'second thing' },
      ];
    },
    async abort() { return true; },
    async prompt() { throw new Error('should not be called'); },
  };
  const state = { chats: {} };
  return { sent, transport, fidere, state, opened, bridge: createBridge({ fidere, transport, state }) };
}

test('/new drops the current session and makes a fresh one', async () => {
  const h = harness();
  await h.bridge.handle({ chatId: 'c1', text: '/new' });
  assert.equal(h.state.chats.c1.sessionId, 'sess-1');
  assert.match(h.sent.at(-1), /New session/);
  // A second /new must not keep reusing what the first one produced.
  await h.bridge.handle({ chatId: 'c1', text: '/new' });
  assert.equal(h.opened.at(-1), null);
});

test('/use switches by index and by name', async () => {
  const h = harness();
  await h.bridge.handle({ chatId: 'c1', text: '/use 2' });
  assert.equal(h.state.chats.c1.sessionId, 'sess-2');

  await h.bridge.handle({ chatId: 'c1', text: '/use sess-1' });
  assert.equal(h.state.chats.c1.sessionId, 'sess-1');

  await h.bridge.handle({ chatId: 'c1', text: '/use nope' });
  assert.match(h.sent.at(-1), /No session matches/);
});

test('/sessions shows what a person can recognise, not ids', async () => {
  const h = harness();
  h.state.chats.c1 = { sessionId: 'sess-2', title: null };
  await h.bridge.handle({ chatId: 'c1', text: '/sessions' });
  const out = h.sent.at(-1);
  assert.match(out, /first thing I asked/);
  assert.match(out, /named/);          // an explicit label wins over the first message
  assert.doesNotMatch(out, /sess-1/);  // the raw id is not what is on screen
  assert.match(out, /▸ named/);        // the current session is marked
});

test('/where reports the mapped session, not a new one', async () => {
  const h = harness();
  h.state.chats.c1 = { sessionId: 'sess-9', title: null };
  await h.bridge.handle({ chatId: 'c1', text: '/where' });
  assert.match(h.sent.at(-1), /sess-9/);
});

test('/stop without a session is harmless', async () => {
  const h = harness();
  await h.bridge.handle({ chatId: 'c1', text: '/stop' });
  assert.match(h.sent.at(-1), /Nothing is running/);
});

test('unknown commands answer instead of going to the model', async () => {
  const h = harness();
  await h.bridge.handle({ chatId: 'c1', text: '/nonsense' });
  assert.match(h.sent.at(-1), /Unknown command/);
});

// ── Feishu ────────────────────────────────────────────────────────────────

test('feishu text is unwrapped from its JSON envelope', () => {
  assert.equal(
    textOf({ message_type: 'text', content: '{"text":"hello there"}' }),
    'hello there',
  );
});

test('feishu @-mention placeholders are stripped', () => {
  // Feishu rewrites a mention into `@_user_1`; sending that to the model is
  // noise, and echoing it back to the reader is worse.
  assert.equal(
    textOf({ message_type: 'text', content: '{"text":"@_user_1 fix the build"}' }),
    'fix the build',
  );
});

test('feishu non-text messages produce nothing, not garbage', () => {
  assert.equal(textOf({ message_type: 'image', content: '{"image_key":"img_x"}' }), '');
  assert.equal(textOf({ message_type: 'text', content: 'not json' }), '');
  assert.equal(textOf(undefined), '');
});

test('feishu transport refuses to start without credentials', async () => {
  const { createFeishu } = await import('../transports/feishu.js');
  await assert.rejects(() => createFeishu({ allow: new Set() }), /appId and feishu\.appSecret/);
});

// ── images ───────────────────────────────────────────────────────────

test('a feishu image message yields its key, not its text', () => {
  // The bug this replaces: `textOf` returned '' for an image, the dispatcher
  // logged "no text", and the picture vanished with no trace at all.
  assert.deepEqual(
    imageKeysOf({ message_type: 'image', content: '{"image_key":"img_v2_a"}' }),
    ['img_v2_a'],
  );
  assert.equal(textOf({ message_type: 'image', content: '{"image_key":"img_v2_a"}' }), '');
});

test('images embedded in a feishu post are found in reading order', () => {
  const post = {
    message_type: 'post',
    content: JSON.stringify({
      title: 'look',
      content: [[
        { tag: 'text', text: 'before' },
        { tag: 'img', image_key: 'img_1' },
      ], [
        { tag: 'img', image_key: 'img_2' },
      ]],
    }),
  };
  assert.deepEqual(imageKeysOf(post), ['img_1', 'img_2']);
  // The words still come through; the pictures are no longer off the record.
  assert.equal(textOf(post), 'look\nbefore');
});

test('image type is sniffed from bytes, not from a name a client chose', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(12)]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
  assert.equal(sniffImageMime(png), 'image/png');
  assert.equal(sniffImageMime(jpeg), 'image/jpeg');
  assert.equal(sniffImageMime(webp), 'image/webp');
  assert.equal(sniffImageMime(Buffer.from('hello world, not a picture')), '');
});

test('a picture that is not one is refused in words, not silently', async () => {
  // Silence is the failure mode being fixed: the sender has to learn why the
  // picture did not arrive.
  const { error } = await prepareImage(Buffer.from('definitely not an image'));
  assert.match(error, /不支持的图片格式/);
});

test('a small image passes through byte-for-byte', async () => {
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64, 7),
  ]);
  assert.ok(png.length < MAX_IMAGE_BYTES);
  const { image } = await prepareImage(png);
  assert.equal(image.mimeType, 'image/png');
  assert.equal(Buffer.from(image.data, 'base64').length, png.length);
});

test('an empty allow list allows nobody', () => {
  // Regression: this once read `allow.size > 0 && !allow.has(id)`, which made
  // an empty list mean "everyone" — the exact opposite of failing closed.
  assert.equal(isAllowed(new Set(), 'oc_1'), false);
  assert.equal(isAllowed(new Set(), 'oc_1', 'ou_1'), false);
});

test('either the chat id or the open id may be listed', () => {
  const byChat = new Set(['oc_1']);
  assert.equal(isAllowed(byChat, 'oc_1', 'ou_9'), true);
  assert.equal(isAllowed(byChat, 'oc_2', 'ou_9'), false);

  const byUser = new Set(['ou_9']);
  assert.equal(isAllowed(byUser, 'oc_1', 'ou_9'), true);
  assert.equal(isAllowed(byUser, 'oc_1', 'ou_8'), false);

  assert.equal(isAllowed(new Set(['oc_1']), undefined, null), false);
});

// ── A message that cannot be edited any more ───────────────────────────────

test('an answer still arrives when the transport refuses further edits', async () => {
  // Feishu caps edits per message (230072). A long turn used to exhaust the cap
  // and then swallow every later patch, leaving the "…" placeholder on screen
  // and the finished answer thrown away.
  const sent = [];
  const transport = {
    name: 'mock',
    async send(chatId, text) { sent.push(text); return sent.length; },
    async edit() {
      const refused = new Error('feishu refuses further edits to this message');
      refused.notEditable = true;
      throw refused;
    },
  };
  const fidere = {
    async open() { return { sessionId: 'sess-1', model: 'm', cwd: '/tmp' }; },
    async prompt(sessionId, message, onEvent) {
      onEvent('text', { delta: 'the answer ' });
      onEvent('text', { delta: 'that must be seen' });
      onEvent('done', {});
    },
  };
  const bridge = createBridge({ fidere, transport, state: { chats: {} } });
  await bridge.handle({ chatId: 'c1', text: 'hi' });

  assert.ok(
    sent.some((text) => text.includes('the answer that must be seen')),
    `expected the full answer, got ${JSON.stringify(sent)}`,
  );
});

test('a transport that keeps accepting edits is not double-sent', async () => {
  const sent = [];
  const edits = [];
  const transport = {
    name: 'mock',
    async send(chatId, text) { sent.push(text); return sent.length; },
    async edit(chatId, messageId, text) { edits.push(text); return messageId; },
  };
  const fidere = {
    async open() { return { sessionId: 'sess-1', model: 'm', cwd: '/tmp' }; },
    async prompt(sessionId, message, onEvent) {
      onEvent('text', { delta: 'x'.repeat(80) });
      onEvent('done', {});
    },
  };
  const bridge = createBridge({ fidere, transport, state: { chats: {} } });
  await bridge.handle({ chatId: 'c1', text: 'hi' });

  assert.equal(sent.length, 1, 'only the placeholder is sent');
  assert.match(edits.at(-1), /x{80}/, 'the answer lands in the edited message');
});

test('streaming off means two writes: the placeholder, then the answer', async () => {
  // Feishu shows "已编辑" on every patch but no useful partial text, so a turn
  // full of patches reads as a message stuck on "…" — and each patch spends one
  // of the ~30 edits Feishu allows. With streaming off the message is written
  // exactly twice: placeholder first, finished answer last.
  const sent = [];
  const edits = [];
  const transport = {
    name: 'mock',
    async send(chatId, text) { sent.push(text); return sent.length; },
    async edit(chatId, messageId, text) { edits.push(text); return messageId; },
  };
  let tick = 0;
  const fidere = {
    async open() { return { sessionId: 'sess-1', model: 'm', cwd: '/tmp' }; },
    async prompt(sessionId, message, onEvent) {
      // Well past the streaming throttle, so a streaming bridge would patch here.
      for (tick = 0; tick < 6; tick += 1) {
        onEvent('text', { delta: `part${tick} `.repeat(20) });
        onEvent('tool_start', { toolName: 'bash' });
        onEvent('tool_end', {});
      }
      onEvent('done', {});
    },
  };
  const bridge = createBridge({ fidere, transport, state: { chats: {} }, stream: false });
  await bridge.handle({ chatId: 'c1', text: 'hi' });

  assert.equal(sent.length, 1, 'one placeholder is sent');
  assert.match(sent[0], /处理中/);
  assert.equal(edits.length, 1, `exactly one edit, got ${edits.length}`);
  assert.match(edits[0], /part5/);
  assert.match(edits[0], /part0/);
});
