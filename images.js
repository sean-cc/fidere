// An image an agent reads lands in the transcript exactly as it is on disk, and
// every later turn resends it. A 1180x664 screenshot is ~750 KB of PNG — about
// 1 MB once base64'd — so a day of UI debugging is enough to push the request
// body past what a provider will accept. That is not hypothetical: it is how a
// session reached 486k tokens and 65 MB of images, then failed with
// `413 length limit exceeded` and repeated `NGHTTP2_INTERNAL_ERROR` stream
// resets until it stopped dead.
//
// Shrinking is deterministic, so it belongs to a script rather than a model
// call: 0 tokens, and the agent does not have to remember to do it. Everything
// is kept below a byte budget instead of a pixel size, because bytes are what
// the request is actually limited by.
//
// Shrinking alone does not stop the growth: 84 pictures at 110 KB each is still
// 9 MB, and that session had 84 of them because every one of them stayed in the
// transcript. So there are two hooks here:
//   tool_result  — cap one image  (how big a picture may be)
//   context      — cap how many survive into the request (how many pictures
//                  ride along). Old pixels are the cheapest thing to drop:
//                  whatever mattered about them was already turned into text
//                  by the answer they were used for.

import { formatDimensionNote, resizeImage } from '@earendil-works/pi-coding-agent';

/** Longest edge after shrinking. Enough to read a 3D scene or a dialog. */
const MAX_EDGE = 1100;
/** Budget for one encoded image. 76 of these still fit comfortably in a body. */
const MAX_BYTES = 110 * 1024;
const JPEG_QUALITY = 80;
/** Images already smaller than this are left byte-for-byte alone. */
const KEEP_BELOW_BYTES = 140 * 1024;

/**
 * Re-encode the images in any tool result that came back too large.
 *
 * Hooked to `tool_result` rather than `tool_call`: `read` has already decoded
 * the file by then, and this is the last point before the image becomes part of
 * the conversation. Non-image blocks, small images, and results the resizer
 * cannot handle are passed through untouched.
 *
 * @param {import('@earendil-works/pi-coding-agent').ExtensionAPI} pi
 */
export function shrinkToolImages(pi) {
  pi.on('tool_result', async (event) => {
    if (!Array.isArray(event.content)) return;
    // `view_image` already chose the crop and the output size; shrinking it
    // again would throw away exactly the detail the call was made to see.
    if (event.toolName === 'view_image') return;

    const content = [];
    let changed = false;

    for (const block of event.content){
      if (block?.type !== 'image' || typeof block.data !== 'string'){
        content.push(block);
        continue;
      }

      const bytes = Math.floor(block.data.length * 3 / 4);
      if (bytes <= KEEP_BELOW_BYTES){
        content.push(block);
        continue;
      }

      let resized = null;
      try {
        resized = await resizeImage(Buffer.from(block.data, 'base64'), block.mimeType || 'image/png', {
          maxWidth: MAX_EDGE,
          maxHeight: MAX_EDGE,
          maxBytes: MAX_BYTES,
          jpegQuality: JPEG_QUALITY,
        });
      } catch (err){
        // A resize failure must never lose the image: keep the original and
        // let the turn proceed.
        resized = null;
      }

      if (!resized?.data){
        content.push(block);
        continue;
      }

      changed = true;
      // The model is told the pixels it is looking at no longer match the file
      // on disk, so `read` coordinates and screenshots stay interpretable.
      const note = formatDimensionNote(resized);
      if (note) content.push({ type: 'text', text: note });
      content.push({ ...block, data: resized.data, mimeType: resized.mimeType });
    }

    if (!changed) return;
    return { content };
  });
}

/**
 * Per-request budget for pictures that are still sent inline.
 *
 * Only a projection: the session file keeps every image, so `read` or a resend
 * brings one back. The numbers are deliberately generous — 8 pictures at the
 * 110 KB tool-result budget is under 1 MB, which leaves the byte ceiling for a
 * handful of larger user uploads.
 */
export const CONTEXT_IMAGE_BUDGET = {
  /** Most recent pictures kept inline. */
  MAX_IMAGES: 8,
  /** Hard ceiling on inline image bytes for one request. */
  MAX_BYTES: 8 * 1024 * 1024,
};

/** Bytes of the decoded file a base64 payload carries. */
function decodedBytes(block) {
  const data = typeof block?.data === 'string' ? block.data : '';
  return Math.floor(data.length * 3 / 4);
}

function omissionNote(block) {
  const kb = Math.max(1, Math.round(decodedBytes(block) / 1024));
  const type = block.mimeType || 'image';
  return `[image omitted: ${type}, ${kb} KB — an older picture was dropped from this request to keep the body small. Ask for it again, or read the file, if you need to look at it.]`;
}

/**
 * Drop all but the newest pictures from the messages handed to the provider.
 *
 * Walks newest-first so the picture the user just sent always survives, and
 * replaces everything past the budget with a one-line note. Returns the input
 * array untouched when nothing had to go, so an unchanged request keeps the
 * provider's cached prefix.
 */
export function projectContextImages(messages, budget = CONTEXT_IMAGE_BUDGET) {
  if (!Array.isArray(messages)) return messages;
  const maxImages = budget.MAX_IMAGES;
  const maxBytes = budget.MAX_BYTES;
  let kept = 0;
  let bytes = 0;
  let changed = false;
  const out = new Array(messages.length);

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    const content = message?.content;
    if (!Array.isArray(content)) {
      out[i] = message;
      continue;
    }

    let touched = false;
    const nextContent = content.slice();
    for (let j = content.length - 1; j >= 0; j -= 1) {
      const block = content[j];
      if (block?.type !== 'image') continue;
      const size = decodedBytes(block);
      if (kept < maxImages && bytes + size <= maxBytes) {
        kept += 1;
        bytes += size;
        continue;
      }
      touched = true;
      nextContent[j] = { type: 'text', text: omissionNote(block) };
    }

    if (touched) {
      out[i] = { ...message, content: nextContent };
      changed = true;
    } else {
      out[i] = message;
    }
  }

  return changed ? out : messages;
}

/**
 * Register the request-time image budget.
 *
 * Hooked to `context` rather than to the transcript itself: this decides what
 * one request carries, and never rewrites what the session remembers.
 *
 * @param {import('@earendil-works/pi-coding-agent').ExtensionAPI} pi
 */
/** Pictures and their footprint in one message list. */
function imageTotals(messages){
  let count = 0;
  let bytes = 0;
  for (const message of messages) {
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type !== 'image') continue;
      count += 1;
      bytes += decodedBytes(block);
    }
  }
  return { count, bytes };
}

export function pruneContextImages(pi, budget = CONTEXT_IMAGE_BUDGET) {
  pi.on('context', async (event) => {
    const messages = projectContextImages(event.messages, budget);
    if (messages === event.messages) return undefined;
    // One line per pruned request, so "did the budget do anything" is answerable
    // from the log instead of from the model's memory.
    const before = imageTotals(event.messages);
    const after = imageTotals(messages);
    process.stderr.write(
      `[context-images] kept ${after.count}/${before.count} pictures, `
      + `${(after.bytes / 1048576).toFixed(1)} MB of ${(before.bytes / 1048576).toFixed(1)} MB\n`,
    );
    return { messages };
  });
}

export const IMAGE_BUDGET = { MAX_EDGE, MAX_BYTES, JPEG_QUALITY, KEEP_BELOW_BYTES };
