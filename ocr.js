// Reading a tall screenshot as pixels is the expensive way to read text.
//
// A 1080x13516 chat screenshot costs ~20k tokens as an image, arrives
// unreadable because the provider shrinks it to fit, and is resent on every
// later turn. The same picture is ~3k characters as text — 100x cheaper and
// actually searchable. This module turns a picture into text when, and only
// when, the platform can do it locally.
//
// Nothing here is a hard dependency: on a machine without Vision or tesseract
// every function returns null/'' and the caller falls back to the image.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);

/** Compiled once, reused across sessions and projects. */
const OCR_DIR = path.join(os.homedir(), '.fidere', 'ocr');
const VISION_BIN = path.join(OCR_DIR, 'vision-ocr');
const VISION_SRC = fileURLToPath(new URL('./scripts/vision-ocr.swift', import.meta.url));

/** A picture narrower than this ratio of its height is a text column, not a photo. */
export const TALL_ASPECT = 2.2;

/** Vision on a tile this size is fast and accurate; the whole 13k-pixel page is not. */
const OCR_TIMEOUT_MS = 90_000;

let visionBinary;
let tesseractLangs;

/**
 * Compile the Swift helper once. Returns its path, or null when this machine
 * cannot build or run it.
 */
async function visionBinaryPath(){
  if (visionBinary !== undefined) return visionBinary;
  visionBinary = (async () => {
    if (process.platform !== 'darwin') return null;
    if (!fs.existsSync(VISION_SRC)) return null;
    try {
      await fs.promises.mkdir(OCR_DIR, { recursive: true });
      const source = fs.statSync(VISION_SRC);
      if (fs.existsSync(VISION_BIN) && fs.statSync(VISION_BIN).mtimeMs >= source.mtimeMs) {
        return VISION_BIN;
      }
      await exec('swiftc', ['-O', VISION_SRC, '-o', VISION_BIN], { timeout: 120_000 });
      return fs.existsSync(VISION_BIN) ? VISION_BIN : null;
    } catch {
      return null;
    }
  })();
  return visionBinary;
}

/** tesseract is the fallback on Linux, but only if it can read Chinese. */
async function tesseractLanguages(){
  if (tesseractLangs !== undefined) return tesseractLangs;
  try {
    const { stdout } = await exec('tesseract', ['--list-langs'], { timeout: 10_000 });
    const listed = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    // The listing also carries `osd` (orientation detection) and `snum`
    // (serial numbers). Those are models, not languages: passing them to `-l`
    // does not recognise text, so they cannot make OCR "available".
    tesseractLangs = new Set(listed.filter((name) => !KNOWN_NON_LANGUAGE_MODELS.has(name)));
  } catch {
    tesseractLangs = null;
  }
  return tesseractLangs;
}

/** tesseract entries that are models rather than recognition languages. */
const KNOWN_NON_LANGUAGE_MODELS = new Set(['osd', 'snum', 'equ', 'eng.traineddata.ok']);

/**
 * Languages to hand to `-l`, in preference order.
 *
 * Whatever the machine has is used; nothing is required. Chinese first because
 * screenshots in this project are usually Chinese, but an English-only install
 * still recognises English screenshots instead of doing nothing.
 */
export function tesseractLanguageArgs(languages){
  const preferred = ['chi_sim', 'chi_tra', 'eng', 'jpn', 'kor', 'rus', 'deu', 'fra', 'spa'];
  const chosen = preferred.filter((name) => languages.has(name));
  for (const name of languages) {
    if (!chosen.includes(name)) chosen.push(name);
  }
  return chosen.join('+');
}

/** Characters that indicate recognition produced words rather than noise. */
export function readableRatio(text){
  const body = String(text || '').replace(/\s+/g, '');
  if (!body) return 0;
  const readable = body.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}A-Za-z0-9，。！？、：；“”‘’（）《》【】,.!?:;'"()\-+*/%#@&_=<>[\]{}|~$^]/gu);
  return (readable ? readable.length : 0) / body.length;
}

/** Is any OCR backend usable right now? */
export async function ocrAvailable(){
  if (await visionBinaryPath()) return true;
  const langs = await tesseractLanguages();
  // Any installed language counts: an English-only tesseract is still useful
  // for an English screenshot, and telling the user "not available" while a
  // working engine sits on disk would be wrong.
  return Boolean(langs && langs.size > 0);
}

/**
 * Width and height without decoding the pixels.
 * PNG, JPEG and WebP cover everything a chat app forwards.
 */
export function imageSize(buffer){
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // PNG: IHDR is always the first chunk.
  if (buffer.readUInt32BE(0) === 0x89504e47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }

  // JPEG: walk the segment chain until a start-of-frame marker.
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset += 1; continue; }
      const marker = buffer[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const length = buffer.readUInt16BE(offset + 2);
      const isFrame = marker >= 0xc0 && marker <= 0xcf
        && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) {
        return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
      }
      if (length < 2) break;
      offset += 2 + length;
    }
    return null;
  }

  // WebP: VP8X carries canvas size; VP8/VP8L carry frame size.
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buffer.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
    }
    if (chunk === 'VP8L') {
      const bits = buffer.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    if (chunk === 'VP8 ') {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    }
  }

  return null;
}

/** True when the picture looks like a column of text rather than a scene. */
export function isTallScreenshot(buffer){
  const size = imageSize(buffer);
  if (!size || !size.width || !size.height) return false;
  return size.height / size.width >= TALL_ASPECT;
}

/**
 * Recognise the text in one image.
 * @param {Buffer} buffer
 * @returns {Promise<string>} recognised lines, or '' when nothing is available
 */
export async function ocrImage(buffer){
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return '';

  const binary = await visionBinaryPath();
  const tempPath = path.join(os.tmpdir(), `fidere-ocr-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.img`);

  try {
    await fs.promises.writeFile(tempPath, buffer);

    if (binary) {
      try {
        const { stdout } = await exec(binary, [tempPath], {
          timeout: OCR_TIMEOUT_MS,
          maxBuffer: 32 * 1024 * 1024,
        });
        return stdout.trim();
      } catch {
        // fall through to tesseract
      }
    }

    const langs = await tesseractLanguages();
    if (langs && langs.size > 0) {
      try {
        const { stdout } = await exec('tesseract', [tempPath, 'stdout', '-l', tesseractLanguageArgs(langs)], {
          timeout: OCR_TIMEOUT_MS,
          maxBuffer: 32 * 1024 * 1024,
        });
        return stdout.trim();
      } catch {
        return '';
      }
    }

    return '';
  } finally {
    fs.promises.unlink(tempPath).catch(() => {});
  }
}

/**
 * OCR every tall screenshot in a batch of images, and render the result as one
 * block of text ready to append to the prompt.
 *
 * @param {Array<{data: string, mimeType: string}>} images base64 images
 * @param {{maxChars?: number, maxImages?: number}} [options]
 * @returns {Promise<string>} '' when there is nothing to add
 */
export async function ocrTallImages(images, options = {}){
  const maxChars = options.maxChars ?? 8000;
  const maxImages = options.maxImages ?? 3;
  if (!Array.isArray(images) || images.length === 0) return '';
  if (!(await ocrAvailable())) return '';

  const parts = [];
  let budget = maxChars;
  let done = 0;

  for (const image of images) {
    if (done >= maxImages || budget <= 0) break;
    const buffer = Buffer.from(String(image?.data || ''), 'base64');
    if (!isTallScreenshot(buffer)) continue;

    const startedAt = Date.now();
    const text = await ocrImage(buffer);
    if (!text) continue;
    // A Chinese screenshot read by an English-only model comes back as noise.
    // Paying 8000 characters of context for noise is worse than paying none,
    // so an unrecognisable result is treated as "no OCR available".
    if (readableRatio(text) < 0.5) continue;
    const size = imageSize(buffer);
    process.stderr.write(
      `[ocr] ${size ? `${size.width}x${size.height}` : 'image'} -> ${text.length} chars `
      + `in ${Date.now() - startedAt} ms\n`,
    );

    const clipped = text.length > budget ? `${text.slice(0, budget)}\n[… truncated]` : text;
    budget -= clipped.length;
    done += 1;
    parts.push(clipped);
  }

  if (parts.length === 0) return '';
  return [
    '[Text recognised locally from the attached screenshot. The image itself is still',
    'attached above; this is a cheaper, searchable copy — verify against the pixels when',
    'wording matters.]',
    ...parts,
    '[End recognised text.]',
  ].join('\n');
}
