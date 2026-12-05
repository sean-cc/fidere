// Feishu (Lark) over the official SDK's WebSocket long connection.
//
// Long connection, not an HTTP callback: a callback endpoint needs a public
// address with a certificate and a verified domain, which is exactly what a
// laptop behind a home network does not have. Feishu runs the server side of
// the TCP connection, so this direction works from anywhere.
//
// That is also why the SDK is a hard requirement here and not a dependency of
// Fidere: the wire format is protobuf frames, and reimplementing it would be a
// second job. `loadTransport` turns a missing package into a one-line hint.
//
// Ships with nothing exported except `createFeishu`; the bridge only ever sees
// `name`, `send`, `edit` and `start`.
import { clamp, collectImages, log } from './shared.js';

const RECEIVE_ID_TYPE = 'chat_id';

/** One line of a rich-text (`post`) body: its text/at/link segments, in order. */
function postLine(line) {
  const segments = Array.isArray(line) ? line : [line];
  return segments
    .map((seg) => {
      if (!seg) return '';
      // `text` is a plain run, `a` a link (its label is the useful part),
      // `at` a mention (the placeholder is not), `img`/`media` have no text.
      if (seg.tag === 'text' || seg.tag === 'a') return String(seg.text || '');
      return '';
    })
    .join('');
}

/**
 * Feishu sends text as `{"text":"..."}` with @-mentions inlined as `<at ...>`.
 *
 * Rich text (`post`) is a different shape — an array of lines of segments — and
 * it is what the client produces when the composer is in rich-text mode. Only
 * handling `text` means those messages vanish without a trace, which reads to
 * the person typing exactly like the bot ignoring them.
 */
export function textOf(message) {
  if (!message) return '';
  let parsed;
  try {
    parsed = JSON.parse(message.content || '{}');
  } catch {
    return '';
  }

  // The client rewrites a mention into a placeholder like `@_user_1`; nobody
  // typing at a bot wants to read that back, and the model certainly does not
  // want it in the prompt.
  const clean = (value) => String(value || '').replace(/@_user_\d+/g, '').trim();

  if (message.message_type === 'text') return clean(parsed.text);

  if (message.message_type === 'post') {
    // Newer payloads carry `content_v2` (post v2) alongside the old field;
    // prefer it when present, it is the one the client rendered.
    const blocks = (Array.isArray(parsed.content_v2) && parsed.content_v2.length
      ? parsed.content_v2
      : parsed.content) || [];
    const body = blocks
      .map(postLine)
      .filter((line) => line.trim())
      .join('\n');
    const title = clean(parsed.title);
    return clean(title ? `${title}\n${body}` : body);
  }

  return '';
}

/**
 * The image keys a message carries, in reading order.
 *
 * A picture is either the whole message (`msg_type: "image"`, content is
 * `{"image_key":"img_v2_…"}`) or one `img` segment inside a `post`. Both are a
 * key, never the bytes: the file has to be downloaded from the message.
 */
export function imageKeysOf(message) {
  if (!message) return [];
  let parsed;
  try {
    parsed = JSON.parse(message.content || '{}');
  } catch {
    return [];
  }

  if (message.message_type === 'image') {
    return parsed.image_key ? [parsed.image_key] : [];
  }

  if (message.message_type === 'post') {
    const blocks = (Array.isArray(parsed.content_v2) && parsed.content_v2.length
      ? parsed.content_v2
      : parsed.content) || [];
    const keys = [];
    for (const line of blocks) {
      for (const seg of Array.isArray(line) ? line : [line]) {
        if (seg?.tag === 'img' && seg.image_key) keys.push(seg.image_key);
      }
    }
    return keys;
  }

  return [];
}

/** True if any of the given ids is listed. An empty list allows nobody. */
export function isAllowed(allow, ...ids) {
  return ids.some((id) => id && allow.has(id));
}

export async function createFeishu({ appId, appSecret, allow }) {
  if (!appId || !appSecret) throw new Error('feishu.appId and feishu.appSecret are required');

  // Imported here rather than at module load: importing this file must fail
  // with the install hint, not with a stack trace from deep inside the SDK.
  const lark = await import('@larksuiteoapi/node-sdk');

  const client = new lark.Client({ appId, appSecret });
  let wsClient = null;

  // The resource API answers with a stream, not a buffer. Accumulating it by
  // hand keeps the SDK's own file-writing helper out of this process, which is
  // the difference between "a picture" and "a picture in a temp dir".
  function readStream(stream) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  }

  async function downloadImage(messageId, imageKey) {
    const res = await client.im.messageResource.get({
      path: { message_id: messageId, file_key: imageKey },
      params: { type: 'image' },
    });
    return readStream(res.getReadableStream());
  }

  async function send(chatId, text) {
    const res = await client.im.message.create({
      params: { receive_id_type: RECEIVE_ID_TYPE },
      data: {
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify({ text: clamp(text) }),
      },
    });
    return res?.data?.message_id;
  }

  // Feishu only lets a bot edit its own *text* messages, and refuses the update
  // when the content is byte-identical. Both are normal while streaming, so a
  // failed edit keeps the previous text on screen instead of surfacing.
  //
  // One failure is not normal: code 230072, "The message has reached the number
  // of times it can be edited". That one is permanent for this message — every
  // later patch is refused too — so swallowing it leaves the reader staring at
  // the "…" placeholder while the finished answer is thrown away. The caller
  // is told, and sends the answer as a new message instead.
  async function edit(chatId, messageId, text) {
    if (!messageId) return null;
    try {
      await client.im.message.update({
        path: { message_id: messageId },
        data: { msg_type: 'text', content: JSON.stringify({ text: clamp(text) }) },
      });
    } catch (err) {
      const code = err?.code ?? err?.response?.data?.code ?? err?.error?.code;
      const message = String(err?.msg || err?.response?.data?.msg || err?.message || '');
      if (code === 230072 || /reached the number of times it can be edited/.test(message)) {
        const refused = new Error('feishu refuses further edits to this message');
        refused.notEditable = true;
        throw refused;
      }
      /* anything else keeps what is already on screen */
    }
    return messageId;
  }

  async function start(onMessage) {
    wsClient = new lark.WSClient({
      appId,
      appSecret,
      // The SDK's own logging is noisy at info; errors only unless asked.
      loggerLevel: process.env.FIDERE_GATEWAY_DEBUG ? lark.LoggerLevel.info : lark.LoggerLevel.error,
      onReady: () => log('feishu long connection ready'),
      onError: (err) => log(`feishu connection error: ${err.message}`),
      onReconnecting: () => log('feishu reconnecting'),
      onReconnected: () => log('feishu reconnected'),
    });

    // Feishu re-delivers an event when the bot does not finish it fast enough
    // (a long turn easily outlives the ack window), so the same message_id can
    // arrive twice. Without a guard the second copy is refused as "a turn is
    // already running" — noise the person reads as the bot arguing with itself.
    const seen = new Set();
    const remember = (id) => {
      if (!id) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      if (seen.size > 500) seen.delete(seen.values().next().value);
      return true;
    };

    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data) => {
        // The dispatcher hands over the `event` body; tolerate both shapes so a
        // SDK reshuffle does not silently turn into "the bot ignores me".
        const event = data?.message ? data : (data?.event || {});
        const message = event.message;
        if (!message) return;

        const sender = event.sender || {};
        if (sender.sender_type === 'app' || sender.sender_id?.open_id === undefined) return;

        const chatId = message.chat_id;
        const openId = sender.sender_id.open_id;

        // Either identifier may be listed, because which one a person can see
        // depends on where they looked it up. Sending always uses chat_id:
        // `receive_id_type` is fixed, so an open_id here would be a 400.
        if (!isAllowed(allow, chatId, openId)) {
          log(`refused chat ${chatId} (open_id ${openId}); not in allow list`);
          await send(chatId, `This bot is not authorized for chat ${chatId}.\nAdd it (or ${openId}) to feishu.allow.`).catch(() => {});
          return;
        }

        if (!remember(message.message_id)) {
          log(`ignored duplicate delivery of ${message.message_id}`);
          return;
        }

        const text = textOf(message);
        const imageKeys = imageKeysOf(message);

        if (!text && imageKeys.length === 0) {
          // Say why, rather than leaving the sender waiting on a message that
          // was parsed to nothing (a file, a sticker, an empty post). Downloading
          // fails loudly on its own; this branch is only for shapes that carry
          // neither words nor pictures.
          log(`ignored ${message.message_type} message ${message.message_id} (no text, no image)`);
          return;
        }

        // A picture the bot cannot read must not turn into silence: the download
        // is bounded and per-image failures come back as sentences.
        const { images, errors } = await collectImages(
          imageKeys.map((key) => () => downloadImage(message.message_id, key)),
        );
        if (errors.length) await send(chatId, errors.join('\n')).catch(() => {});
        if (!text && images.length === 0) return;

        log(`${chatId}: ${images.length} image(s), ${text.length} chars`);
        await onMessage({ chatId, text, images, messageId: message.message_id });
      },
    });

    // `start` resolves once the socket is up, then reconnects on its own. The
    // promise below keeps the process alive after that, matching Telegram's
    // "poll forever" behaviour so `main` has one shape for both transports.
    await wsClient.start({ eventDispatcher: dispatcher });
    await new Promise(() => {});
  }

  return {
    name: 'feishu',
    start,
    send,
    edit,
    stop() {
      wsClient?.close?.();
    },
  };
}
