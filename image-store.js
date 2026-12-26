// Pictures on disk instead of pictures in the transcript.
//
// Every image in a conversation is resent on every later turn, so a picture the
// user sent once and nobody looked at again still costs bytes hundreds of turns
// later. Storing it under `.fidere/images/` and leaving a path in the message
// lets the model decide whether to spend the tokens at all.
//
// Content-addressed: the same screenshot sent twice is stored once, and the
// path stays stable across restarts.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const EXTENSIONS = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

/** Extension for a supported image type, or null. */
export function imageExtension(mimeType){
  return EXTENSIONS[String(mimeType || '').toLowerCase()] || null;
}

/**
 * Write an image to the store and return its absolute path.
 * @param {string} dir store directory
 * @param {Buffer} buffer decoded bytes
 * @param {string} mimeType
 * @returns {string|null} absolute path, or null when the type is unsupported
 */
export function storeImage(dir, buffer, mimeType){
  const ext = imageExtension(mimeType);
  if (!ext || !Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  const hash = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 20);
  const target = path.join(dir, `${hash}${ext}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(target)) fs.writeFileSync(target, buffer);
    return target;
  } catch {
    return null;
  }
}

/**
 * The message text that replaces an inlined picture.
 *
 * Two audiences in one string: the reader sees a normal markdown image (the
 * browser turns the absolute path into a served URL), and the model sees the
 * path plus an instruction not to answer from imagination.
 *
 * @param {Array<{file: string, width?: number, height?: number}>} images
 */
export function imageReferenceBlock(images){
  const list = (images || []).filter((entry) => entry && entry.file);
  if (list.length === 0) return '';

  const labels = list.map((entry, index) => {
    const size = entry.width && entry.height ? `${entry.width}×${entry.height}` : 'image';
    return `${index + 1}. ${entry.file} — ${size}`;
  });

  return [
    '<fidere-images>',
    'The user attached the picture(s) below. They are NOT in the conversation as pixels;',
    'only their paths are. Call view_image on a path (optionally with x/y/width/height to',
    'crop, which is how a tall screenshot stays readable) before you answer. Do not',
    'describe or guess at a picture you have not looked at.',
    ...labels,
    '</fidere-images>',
    ...list.map((entry, index) => {
      const size = entry.width && entry.height ? `${entry.width}×${entry.height}` : 'image';
      return `![附件 ${index + 1} · ${size}](${entry.file})`;
    }),
  ].join('\n');
}

/**
 * The URL a stored picture is served from. /api/local takes an absolute
 * filesystem path; pictures in the content-addressed store never change under
 * a given name, so the server may cache them forever.
 */
export function imageUrl(file){
  return `/api/local?path=${encodeURIComponent(file)}`;
}

/**
 * Turn an inline image block from a transcript (or a tool result) into the
 * small `{ mimeType, url }` the browser receives. Storing the bytes once and
 * handing out a URL instead of echoing base64 back matters: a 500-message
 * session was 16.7 MB of JSON, 15 MB of it duplicated base64 pictures.
 *
 * Returns null for a block without usable image data, so a malformed entry
 * drops out instead of breaking the whole transcript response.
 */
export function storedImage(block, dir){
  const data = typeof block?.data === 'string' ? block.data : block?.source?.data;
  const mimeType = block?.mimeType || block?.source?.mediaType || 'image/png';
  if (typeof data !== 'string' || !data) return null;
  let buffer;
  try { buffer = Buffer.from(data, 'base64'); } catch { return null; }
  if (!buffer.length) return null;
  const file = storeImage(dir, buffer, mimeType);
  if (!file) return null;
  return { mimeType, url: imageUrl(file) };
}
