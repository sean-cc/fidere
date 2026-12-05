// `view_image` — look at a picture on disk, optionally one region of it.
//
// This is the other half of image-store.js. A picture lives at a path; the
// model decides what part of it is worth spending tokens on. For a tall
// screenshot that is the difference between a 13k-pixel page squashed into an
// unreadable ribbon and eight crisp tiles it can ask for one at a time.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Type } from 'typebox';
import { resizeImage } from '@earendil-works/pi-coding-agent';
import { imageSize } from './ocr.js';

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/** A tile this size is readable and still cheap (~1.8k tokens). */
const DEFAULT_MAX_EDGE = 1400;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const JPEG_QUALITY = 85;

let photonPromise;

/**
 * Load the wasm image library that ships with pi.
 *
 * It is not a direct dependency of fidere, so plain resolution can fail; the
 * second attempt resolves through pi's own package. Returns null when neither
 * works, and the caller falls back to scaling without cropping.
 */
/** Locate pi's copy of the wasm image library without depending on a hoist. */
function findPhotonEntry(){
  try {
    let dir = path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
    for (let depth = 0; depth < 6; depth += 1) {
      const entry = path.join(dir, 'node_modules', '@silvia-odwyer', 'photon-node', 'photon_rs.js');
      if (fs.existsSync(entry)) return entry;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch { /* pi not resolvable from here */ }
  return null;
}

async function loadPhoton(){
  if (photonPromise) return photonPromise;
  photonPromise = (async () => {
    try {
      return await import('@silvia-odwyer/photon-node');
    } catch { /* not hoisted to the top level */ }
    const entry = findPhotonEntry();
    if (!entry) return null;
    try {
      const loaded = await import(pathToFileURL(entry).href);
      return loaded?.crop ? loaded : (loaded?.default ?? null);
    } catch {
      return null;
    }
  })();
  return photonPromise;
}

function clamp(value, low, high){
  return Math.min(Math.max(value, low), high);
}

/** Crop then scale, using photon. Returns null when it cannot be done. */
async function cropAndScale(buffer, mimeType, region, maxWidth, maxHeight){
  const photon = await loadPhoton();
  if (!photon) return null;

  let source;
  let working;
  try {
    source = photon.PhotonImage.new_from_byteslice(new Uint8Array(buffer));
    working = source;

    if (region) {
      const width = source.get_width();
      const height = source.get_height();
      const x = clamp(Math.round(region.x), 0, Math.max(0, width - 1));
      const y = clamp(Math.round(region.y), 0, Math.max(0, height - 1));
      const w = clamp(Math.round(region.width || width), 1, width - x);
      const h = clamp(Math.round(region.height || height), 1, height - y);
      // photon takes the far corner, not a width and a height.
      working = photon.crop(source, x, y, x + w, y + h);
    }

    const sourceWidth = working.get_width();
    const sourceHeight = working.get_height();
    let targetWidth = sourceWidth;
    let targetHeight = sourceHeight;
    if (targetWidth > maxWidth) {
      targetHeight = Math.round((targetHeight * maxWidth) / targetWidth);
      targetWidth = maxWidth;
    }
    if (targetHeight > maxHeight) {
      targetWidth = Math.round((targetWidth * maxHeight) / targetHeight);
      targetHeight = maxHeight;
    }

    const scaled = targetWidth === sourceWidth && targetHeight === sourceHeight
      ? null
      : photon.resize(working, targetWidth, targetHeight, photon.SamplingFilter.Lanczos3);

    const output = scaled || working;
    const bytes = output.get_bytes_jpeg(JPEG_QUALITY);
    const size = { width: output.get_width(), height: output.get_height() };

    if (scaled) scaled.free();
    if (working !== source) working.free();
    source.free();

    return { bytes: Buffer.from(bytes), mimeType: 'image/jpeg', size };
  } catch {
    try { source?.free(); } catch { /* already freed */ }
    return null;
  }
}

/** Fallback when photon is missing: scale the whole picture, no crop. */
async function scaleOnly(buffer, mimeType, maxWidth, maxHeight){
  const resized = await resizeImage(buffer, mimeType, {
    maxWidth,
    maxHeight,
    maxBytes: 4 * 1024 * 1024,
    jpegQuality: JPEG_QUALITY,
  });
  if (!resized?.data) return null;
  return {
    bytes: Buffer.from(resized.data, 'base64'),
    mimeType: resized.mimeType,
    size: { width: resized.width, height: resized.height },
  };
}

/**
 * Register the view_image tool.
 * @param {import('@earendil-works/pi-coding-agent').ExtensionAPI} pi
 */
export function viewImageTool(pi){
  pi.registerTool({
    name: 'view_image',
    label: 'View image',
    description: [
      'Look at an image file on disk. The picture becomes visible to you only now,',
      'as the result of this call, so call it before describing an attachment.',
      'For a tall screenshot, pass a crop (x, y, width, height in pixels, origin',
      'top-left) to read one part at full resolution instead of the whole page shrunk',
      'to nothing. Widths above ~1400 px are scaled down to keep the cost sane.',
    ].join(' '),
    parameters: Type.Object({
      path: Type.String({ description: 'Absolute path to an image file' }),
      x: Type.Optional(Type.Number({ description: 'Crop left edge in pixels (default 0)' })),
      y: Type.Optional(Type.Number({ description: 'Crop top edge in pixels (default 0)' })),
      width: Type.Optional(Type.Number({ description: 'Crop width in pixels (default: to the right edge)' })),
      height: Type.Optional(Type.Number({ description: 'Crop height in pixels (default: to the bottom edge)' })),
      maxWidth: Type.Optional(Type.Number({ description: `Output width cap (default ${DEFAULT_MAX_EDGE})` })),
      maxHeight: Type.Optional(Type.Number({ description: `Output height cap (default ${DEFAULT_MAX_EDGE})` })),
    }),
    async execute(_toolCallId, params){
      const file = String(params?.path || '');
      if (!file || !path.isAbsolute(file) || file.includes('\0') || file.includes('..')) {
        return { content: [{ type: 'text', text: 'view_image needs an absolute path.' }], details: {}, isError: true };
      }
      const mimeType = MIME_BY_EXT[path.extname(file).toLowerCase()];
      if (!mimeType) {
        return { content: [{ type: 'text', text: `Not an image file: ${file}` }], details: {}, isError: true };
      }

      let buffer;
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) throw new Error('not a file');
        if (stat.size > MAX_FILE_BYTES) {
          return {
            content: [{ type: 'text', text: `${path.basename(file)} is ${Math.round(stat.size / 1048576)} MB, too large to view.` }],
            details: {},
            isError: true,
          };
        }
        buffer = fs.readFileSync(file);
      } catch (err) {
        return { content: [{ type: 'text', text: `Cannot read ${file}: ${err.message}` }], details: {}, isError: true };
      }

      const maxWidth = Math.max(200, Math.round(params?.maxWidth || DEFAULT_MAX_EDGE));
      const maxHeight = Math.max(200, Math.round(params?.maxHeight || DEFAULT_MAX_EDGE));
      const region = params?.x !== undefined || params?.y !== undefined
        || params?.width !== undefined || params?.height !== undefined
        ? { x: params?.x ?? 0, y: params?.y ?? 0, width: params?.width, height: params?.height }
        : null;

      const original = imageSize(buffer);
      const viewed = await cropAndScale(buffer, mimeType, region, maxWidth, maxHeight)
        || await scaleOnly(buffer, mimeType, maxWidth, maxHeight);

      if (!viewed) {
        return { content: [{ type: 'text', text: `Could not decode ${path.basename(file)}.` }], details: {}, isError: true };
      }

      const parts = [
        `${path.basename(file)}`
        + (original ? ` · original ${original.width}×${original.height}` : '')
        + (region ? ` · cropped at ${Math.round(region.x)},${Math.round(region.y)}` : '')
        + ` · shown at ${viewed.size.width}×${viewed.size.height}`,
      ];

      return {
        content: [
          { type: 'text', text: parts.join('') },
          { type: 'image', data: viewed.bytes.toString('base64'), mimeType: viewed.mimeType },
        ],
        details: { file, ...viewed.size },
      };
    },
  });
}
