// A reply that names an image file but never renders it is a failed reply.
//
// On 2026-11-19 and again on 2026-11-29 the agent answered "look at this
// picture" with a bare filesystem path, then `read` the file, then opened
// Preview — five rounds in which the user saw nothing. The instruction was
// already written down. Written rules lose to whatever the agent is in a hurry
// to do next, so the rule moves here, where it runs whether or not the agent
// remembers it.
//
// The front end renders `![alt](/abs/path.png)` through `/api/local`. Any
// absolute image path in an assistant reply that is *not* already inside an
// image or link target is therefore a bug, and this extension rewrites it into
// the image form before the message is finalized.

/** Extensions we can serve through /api/local. */
const IMAGE_PATH = String.raw`/(?:Users|home|tmp|var|opt|private|Volumes)/[^\s\`()（）\[\]]+?\.(?:png|jpe?g|webp|gif)`;

/** Absolute image path not already consumed by `](…)` or `![…](…)`. */
const BARE_IMAGE_PATH = new RegExp(String.raw`(?<!\]\()(${IMAGE_PATH})`, "gi");

/** Fenced and inline code, where a path is quoted rather than shown. */
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

/**
 * Rewrite bare absolute image paths into markdown images, leaving code spans
 * and existing image/link targets alone.
 *
 * @param {string} text
 * @returns {string}
 */
export function linkifyImages(text) {
  if (typeof text !== "string" || !text) return text;
  if (!/\.(png|jpe?g|webp|gif)/i.test(text)) return text;

  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(CODE)) {
    out += linkifySegment(text.slice(cursor, match.index));
    out += match[0];
    cursor = match.index + match[0].length;
  }
  out += linkifySegment(text.slice(cursor));
  return out;
}

function linkifySegment(segment) {
  return segment.replace(BARE_IMAGE_PATH, (path) => `![](${path})`);
}

/**
 * Rewrite every text block of an assistant message.
 *
 * @param {{ role?: string, content?: unknown }} message
 * @returns {{ message: unknown } | undefined}
 */
export function rewriteMessage(message) {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) {
    return undefined;
  }
  let changed = false;
  const content = message.content.map((block) => {
    if (!block || block.type !== "text" || typeof block.text !== "string") return block;
    const text = linkifyImages(block.text);
    if (text === block.text) return block;
    changed = true;
    return { ...block, text };
  });
  return changed ? { message: { ...message, content } } : undefined;
}

/**
 * @param {import('@earendil-works/pi-coding-agent').ExtensionAPI} pi
 */
export function showImages(pi) {
  pi.on("message_end", async (event) => rewriteMessage(event.message));
}
