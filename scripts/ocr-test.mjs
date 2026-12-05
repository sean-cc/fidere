import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import {
  imageSize,
  isTallScreenshot,
  ocrAvailable,
  ocrImage,
  ocrTallImages,
  readableRatio,
  tesseractLanguageArgs,
  TALL_ASPECT,
} from '../ocr.js';

// ── fixtures ────────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1){
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf){
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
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

/** A solid-colour PNG. Small on disk, real enough for a header and for Vision. */
function makePng(w, h){
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y += 1) raw[y * stride] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('PNG dimensions come off the IHDR chunk', () => {
  assert.deepEqual(imageSize(makePng(1080, 13516)), { width: 1080, height: 13516 });
});

test('JPEG dimensions come off the frame header', () => {
  // Minimal container: SOI, one APP0 segment, then SOF0 with 300x200.
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xc8, 0x01, 0x2c, 0x03,
    0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00]);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
  assert.deepEqual(imageSize(jpeg), { width: 300, height: 200 });
});

test('WebP dimensions come off the VP8X chunk', () => {
  const header = Buffer.alloc(30);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(22, 4);
  header.write('WEBP', 8, 'ascii');
  header.write('VP8X', 12, 'ascii');
  header.writeUInt32LE(10, 16);
  // canvas width-1 and height-1, 24-bit little endian each
  const w = 1080 - 1;
  const h = 2000 - 1;
  header.writeUIntLE(w, 24, 3);
  header.writeUIntLE(h, 27, 3);
  assert.deepEqual(imageSize(header), { width: 1080, height: 2000 });
});

test('an unrecognised container has no dimensions', () => {
  assert.equal(imageSize(Buffer.from('not an image at all, really')), null);
  assert.equal(imageSize(null), null);
});

test('a chat screenshot counts as tall, a normal screenshot does not', () => {
  assert.equal(TALL_ASPECT, 2.2);
  assert.equal(isTallScreenshot(makePng(1080, 13516)), true);
  assert.equal(isTallScreenshot(makePng(1180, 664)), false);
  assert.equal(isTallScreenshot(makePng(1080, 1900)), false, 'a portrait page is not a column');
});

test('no OCR engine still answers "unavailable" instead of throwing', async () => {
  const available = await ocrAvailable();
  assert.equal(typeof available, 'boolean');
});

// ── real OCR, only where the platform can do it ─────────────────────────────
test('a text screenshot is recognised when a local engine exists', async (t) => {
  if (!(await ocrAvailable())) return t.skip('no local OCR engine on this machine');

  const { execFileSync } = await import('node:child_process');
  let fixture;
  try {
    // The Vision helper is macOS-only; elsewhere tesseract needs a real file.
    if (process.platform === 'darwin') {
      fixture = fs.readFileSync(new URL('../docs/screenshot-chat.jpg', import.meta.url));
    } else {
      return t.skip('no fixture for this platform');
    }
  } catch {
    return t.skip('fixture image missing');
  }

  const text = await ocrImage(fixture);
  assert.equal(typeof text, 'string');
  assert.ok(text.length > 0, 'recognised something');
});

test('a batch with no tall pictures adds nothing', async () => {
  const block = { data: makePng(1180, 664).toString('base64'), mimeType: 'image/png' };
  assert.equal(await ocrTallImages([block]), '');
});

test('a batch is skipped entirely when OCR is unavailable', async () => {
  if (await ocrAvailable()) return;
  const block = { data: makePng(1080, 6000).toString('base64'), mimeType: 'image/png' };
  assert.equal(await ocrTallImages([block]), '');
});

// ── engine discovery is deliberately permissive ─────────────────────────────
// A working engine on disk must be used even if it is not the one this project
// was developed against. Only entries that cannot recognise text at all are
// excluded, and they are excluded because `-l osd` does not read words.

test('every installed language is passed to tesseract, in preference order', () => {
  assert.equal(tesseractLanguageArgs(new Set(['eng'])), 'eng');
  assert.equal(tesseractLanguageArgs(new Set(['eng', 'chi_sim'])), 'chi_sim+eng');
  assert.equal(tesseractLanguageArgs(new Set(['eng', 'chi_sim', 'jpn'])), 'chi_sim+eng+jpn');
  assert.equal(
    tesseractLanguageArgs(new Set(['xyz_custom', 'chi_tra'])),
    'chi_tra+xyz_custom',
    'an unknown language still gets used',
  );
});

test('a result made of noise is not counted as text', () => {
  assert.ok(readableRatio('你好世界，这是测试。OpenClaw 机器人 10:34') > 0.9);
  assert.ok(readableRatio('▮▮□□◆◆ ┓┏ ╔╗ ░▒▓') < 0.5);
  assert.equal(readableRatio(''), 0);
});

test('a batch of noise is dropped instead of spending context on it', async (t) => {
  if (!(await ocrAvailable())) return t.skip('no local OCR engine');
  // A solid-colour tall PNG has no text in it; whatever an engine returns for
  // it must not be forwarded.
  const solid = { data: makePng(1080, 6000).toString('base64'), mimeType: 'image/png' };
  const block = await ocrTallImages([solid]);
  if (block) {
    assert.doesNotMatch(block, /▮|░░/);
    assert.match(block, /Text recognised locally/);
  }
});
