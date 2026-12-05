// The three things every transport needs and none of them should reimplement.

/** The API limit is 4096; the extra room is for the ellipsis. */
const MAX_MESSAGE_CHARS = 4000;

export function clamp(text) {
  const value = String(text ?? '');
  return value.length <= MAX_MESSAGE_CHARS ? value : `${value.slice(0, MAX_MESSAGE_CHARS - 1)}…`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// One line per event, timestamped to the second. Silence while nothing happens
// is fine; silence while refusing someone is a bug report nobody can debug.
export function log(line) {
  console.log(`[gateway ${new Date().toISOString().slice(11, 19)}] ${line}`);
}

// ── images ───────────────────────────────────────────────────────────
//
// A chat transport has to turn "the user sent a picture" into what the prompt
// endpoint accepts: `{data: <base64>, mimeType}`. Three things can go wrong on
// the way and all three used to be silent (the picture simply never arrived):
//
//   1. The type is unknown. Feishu hands over a bare key; Telegram a file path.
//      Sniffing the magic bytes beats trusting a file extension, which is
//      whatever the sending client decided to call it.
//   2. The image is too big. `server.js` refuses anything over 1 MB, and a
//      provider-level 413 is what that looks like when it is not checked.
//   3. The model cannot take pictures. Then no amount of uploading helps, and
//      the person deserves one line saying so rather than a silent turn.

/** Must match `MAX_IMAGE_BYTES` in server.js. */
export const MAX_IMAGE_BYTES = 1024 * 1024;
/** Must match `MAX_IMAGES_PER_MESSAGE` in server.js. */
export const MAX_IMAGES = 4;
/** Must match `IMAGE_MIME` in server.js. */
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The type of an image by its first bytes, or '' if it is not one we accept. */
export function sniffImageMime(buffer) {
  if (!buffer || buffer.length < 12) return '';
  const b = buffer;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

/**
 * Re-encode an oversized image down to the request budget.
 *
 * Uses the SDK's own resizer so the gateway has no second image pipeline; if it
 * cannot help (or is unavailable) the caller is told, instead of the model
 * receiving a picture that silently got truncated to nothing.
 */
async function shrink(buffer, mimeType) {
  try {
    const { resizeImage } = await import('@earendil-works/pi-coding-agent');
    const resized = await resizeImage(buffer, mimeType, {
      maxWidth: 1100,
      maxHeight: 1100,
      maxBytes: 110 * 1024,
      jpegQuality: 80,
    });
    if (!resized?.data) return null;
    return { data: resized.data, mimeType: resized.mimeType || 'image/jpeg' };
  } catch {
    return null;
  }
}

/**
 * Prepare one downloaded image for the prompt endpoint.
 *
 * Returns `{ image }` on success or `{ error }` with a sentence meant for the
 * person who sent it — never `null`, because "no image" is indistinguishable
 * from "the bot ate your picture", which is the bug this replaces.
 */
export async function prepareImage(buffer) {
  const mimeType = sniffImageMime(buffer);
  if (!mimeType) return { error: '不支持的图片格式（只支持 PNG / JPEG / GIF / WebP）。' };

  if (buffer.length <= MAX_IMAGE_BYTES) {
    return { image: { data: buffer.toString('base64'), mimeType } };
  }

  const smaller = await shrink(buffer, mimeType);
  if (!smaller) {
    return { error: `图片太大（${Math.round(buffer.length / 1024)} KB），上限 1 MB，且本机无法压缩。` };
  }
  if (!IMAGE_MIMES.has(smaller.mimeType)) return { error: '图片压缩后格式不受支持。' };
  return { image: smaller };
}

/**
 * Collect the images of one inbound message, tolerating per-image failures.
 *
 * `fetchOne` is a thunk so the transports can keep their download logic
 * (a Feishu key, a Telegram file path) in their own file.
 */
export async function collectImages(thunks) {
  const images = [];
  const errors = [];
  for (const thunk of thunks.slice(0, MAX_IMAGES)) {
    let buffer;
    try {
      buffer = await thunk();
    } catch (err) {
      errors.push(`图片下载失败：${err.message}`);
      continue;
    }
    const { image, error } = await prepareImage(buffer);
    if (error) errors.push(error);
    else images.push(image);
  }
  if (thunks.length > MAX_IMAGES) {
    errors.push(`一条消息最多 ${MAX_IMAGES} 张图，后面的已忽略。`);
  }
  return { images, errors };
}
