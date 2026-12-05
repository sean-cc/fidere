import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  CONTEXT_IMAGE_BUDGET,
  IMAGE_BUDGET,
  pruneContextImages,
  projectContextImages,
  shrinkToolImages,
} from '../images.js';

// ── a PNG encoder, so the test does not need a fixture file ────────────────
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++){
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf){
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data){
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Noise-heavy PNG stored uncompressed, so its size scales with the pixels. */
function makePng(w, h){
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // truecolour
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++){
    for (let x = 0; x < w; x++){
      const o = y * stride + 1 + x * 3;
      raw[o] = (x * 37 + y * 17) & 0xff;
      raw[o + 1] = (x * 11 + y * 53) & 0xff;
      raw[o + 2] = ((x ^ y) * 29) & 0xff;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function toolResultHook(){
  const handlers = [];
  shrinkToolImages({ on: (name, fn) => name === 'tool_result' && handlers.push(fn) });
  assert.equal(handlers.length, 1, 'the extension registers exactly one tool_result handler');
  return handlers[0];
}

const imageBlock = (png) => ({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });

// ── the behaviour that keeps the request body small ────────────────────────
test('a large screenshot is re-encoded inside the byte budget', async () => {
  const png = makePng(1200, 800);
  const before = imageBlock(png);
  assert.ok(before.data.length > 1_000_000, 'fixture is big enough to matter');

  const patch = await toolResultHook()({
    toolName: 'read',
    content: [{ type: 'text', text: 'Read image file [image/png]' }, before],
  }, {});

  assert.ok(patch, 'the result is patched');
  const images = patch.content.filter((b) => b.type === 'image');
  assert.equal(images.length, 1);
  const after = images[0];

  const afterBytes = Math.floor(after.data.length * 3 / 4);
  assert.ok(
    afterBytes <= IMAGE_BUDGET.MAX_BYTES * 1.1,
    `encoded image is ${afterBytes} bytes, budget is ${IMAGE_BUDGET.MAX_BYTES}`,
  );
  assert.ok(after.data.length < before.data.length * 0.5, 'it is much smaller than the original');
  assert.ok(['image/jpeg', 'image/png'].includes(after.mimeType));
});

test('the model is told the pixels no longer match the file on disk', async () => {
  const patch = await toolResultHook()({ content: [imageBlock(makePng(1200, 800))] }, {});
  const note = patch.content.find((b) => b.type === 'text');
  assert.ok(note, 'a dimension note is inserted');
  assert.match(note.text, /\d/);
});

test('an image that is already cheap is left byte-for-byte alone', async () => {
  const small = imageBlock(makePng(40, 30));
  const patch = await toolResultHook()({ content: [small] }, {});
  assert.equal(patch, undefined, 'nothing is rewritten');
});

test('text-only results are not touched', async () => {
  const content = [{ type: 'text', text: 'ok' }, { type: 'text', text: 'x'.repeat(500_000) }];
  const patch = await toolResultHook()({ content }, {});
  assert.equal(patch, undefined);
});

test('every image in a result is handled, not just the first', async () => {
  const patch = await toolResultHook()({
    content: [imageBlock(makePng(1200, 800)), imageBlock(makePng(1200, 800))],
  }, {});
  const images = patch.content.filter((b) => b.type === 'image');
  assert.equal(images.length, 2);
  for (const img of images){
    assert.ok(Math.floor(img.data.length * 3 / 4) <= IMAGE_BUDGET.MAX_BYTES * 1.1);
  }
});

// ── the wiring the server depends on ───────────────────────────────────────
test('the SDK loader accepts the factory alongside normal discovery', async () => {
  const { DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const root = mkdtempSync(join(tmpdir(), 'fidere-images-'));
  try {
    const loader = new DefaultResourceLoader({
      cwd: root,
      agentDir: root,
      extensionFactories: [{ name: 'fidere-images', factory: shrinkToolImages }],
    });
    await loader.reload();
    const loaded = loader.getExtensions();
    assert.deepEqual(loaded.errors, [], 'no extension failed to load');
    const names = loaded.extensions.map((e) => e.name || e.path || '');
    assert.ok(
      names.some((n) => String(n).includes('fidere-images')),
      `inline extension is registered: ${JSON.stringify(names)}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── request-time picture budget ─────────────────────────────────────────────
// Every image in the transcript is resent on every turn. This projection keeps
// only the newest ones inline; the session file itself is never rewritten.

/** A base64 payload whose decoded size is about `kb` kilobytes. */
function fakeImage(kb){
  return { type: 'image', mimeType: 'image/png', data: 'A'.repeat(Math.round(kb * 1024 * 4 / 3)) };
}

const imageMessage = (kb) => ({ role: 'user', content: [fakeImage(kb)] });
const hasImage = (message) => message.content.some((b) => b.type === 'image');

test('a request already inside the budget is returned as-is', () => {
  const messages = Array.from({ length: 8 }, () => imageMessage(10));
  assert.equal(projectContextImages(messages), messages, 'same array, nothing copied');
});

test('only the newest pictures survive', () => {
  const messages = Array.from({ length: 12 }, () => imageMessage(10));
  const out = projectContextImages(messages, { MAX_IMAGES: 8, MAX_BYTES: 8 * 1024 * 1024 });
  assert.equal(out.filter(hasImage).length, 8);
  for (let i = 0; i < 4; i += 1){
    assert.equal(hasImage(out[i]), false, `message ${i} was pruned`);
    assert.match(out[i].content[0].text, /image omitted/, 'it says why');
    assert.match(out[i].content[0].text, /10 KB/, 'it says what was dropped');
  }
  for (let i = 4; i < 12; i += 1) assert.equal(hasImage(out[i]), true);
});

test('the byte ceiling can bind before the count does', () => {
  const messages = Array.from({ length: 6 }, () => imageMessage(100)); // 100 KB each
  const out = projectContextImages(messages, { MAX_IMAGES: 8, MAX_BYTES: 250 * 1024 });
  assert.equal(out.filter(hasImage).length, 2, '200 KB fits, 300 KB does not');
  assert.equal(hasImage(out[5]), true, 'the newest picture always stays');
});

test('text next to a pruned picture is left alone', () => {
  const messages = Array.from({ length: 9 }, () => ({
    role: 'user',
    content: [{ type: 'text', text: 'look at this' }, fakeImage(10)],
  }));
  const out = projectContextImages(messages, { MAX_IMAGES: 8, MAX_BYTES: 8 * 1024 * 1024 });
  assert.equal(out[0].content[1].type, 'text', 'the picture became a note');
  assert.equal(out[0].content[0].text, 'look at this', 'the words are untouched');
});

test('the input array is never mutated', () => {
  const messages = Array.from({ length: 10 }, () => imageMessage(10));
  const snapshot = JSON.stringify(messages);
  projectContextImages(messages, { MAX_IMAGES: 8, MAX_BYTES: 8 * 1024 * 1024 });
  assert.equal(JSON.stringify(messages), snapshot);
});

test('messages without pictures pass straight through', () => {
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }];
  assert.equal(projectContextImages(messages), messages);
});

test('the context handler only reports a change when there is one', async () => {
  const handlers = new Map();
  const pi = { on: (name, fn) => handlers.set(name, fn) };
  pruneContextImages(pi);
  const handler = handlers.get('context');
  assert.ok(handler, 'registers on the context event');

  const small = { messages: [imageMessage(10)] };
  assert.equal(await handler(small), undefined, 'no change, no patch');

  const many = { messages: Array.from({ length: 10 }, () => imageMessage(10)) };
  const patch = await handler(many);
  assert.equal(patch.messages.filter(hasImage).length, CONTEXT_IMAGE_BUDGET.MAX_IMAGES);
});

test('the loader accepts both image factories', async () => {
  const { DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const root = mkdtempSync(join(tmpdir(), 'fidere-context-images-'));
  try {
    const loader = new DefaultResourceLoader({
      cwd: root,
      agentDir: root,
      extensionFactories: [
        { name: 'fidere-images', factory: shrinkToolImages },
        { name: 'fidere-context-images', factory: pruneContextImages },
      ],
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const names = loader.getExtensions().extensions.map((e) => String(e.name || e.path || ''));
    assert.ok(names.some((n) => n.includes('fidere-context-images')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
