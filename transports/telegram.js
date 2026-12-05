// Telegram: Bot API over HTTP long polling.
//
// Long polling rather than a webhook, because a webhook needs a public address
// and a TLS certificate — the gateway is meant to run on the same laptop as
// Fidere, behind whatever network that laptop is on.
//
// The contract every transport must satisfy is four calls: `start`, `send`,
// `edit` and the `name` it reports. Nothing else about this file should be
// visible to the bridge.

import { clamp, collectImages, log, sleep } from './shared.js';

// Telegram holds the request open for up to `timeout` seconds when there is
// nothing new; 50 is the documented sweet spot below its 60s ceiling.
const POLL_TIMEOUT_S = 50;

export function createTelegram({ token, allow }) {
  const api = `https://api.telegram.org/bot${token}`;
  let offset = 0;

  /** The largest picture of a message: `photo` sizes, or a `document` of image type. */
  function imageFileIds(msg) {
    if (Array.isArray(msg.photo) && msg.photo.length) {
      // Telegram sends every rendition; the last one is the largest.
      return [msg.photo[msg.photo.length - 1].file_id];
    }
    if (msg.document && /^image\//.test(msg.document.mime_type || '')) {
      return [msg.document.file_id];
    }
    return [];
  }

  async function downloadFile(fileId) {
    const info = await call('getFile', { file_id: fileId });
    if (!info?.file_path) throw new Error('Telegram 没有返回文件路径');
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${info.file_path}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async function call(method, body) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let res;
      try {
        res = await fetch(`${api}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {}),
        });
      } catch (err) {
        // A dead network is the normal case for a laptop that moved networks,
        // not a reason to exit: the caller decides whether to retry.
        const netErr = new Error(`${method}: ${err.cause?.code || err.message}`);
        netErr.network = true;
        throw netErr;
      }
      const data = await res.json().catch(() => ({}));
      if (data.ok) return data.result;

      // A rejected token does not become valid by asking again. Retrying it
      // forever would look like a hang and bury the one line the user needs.
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        const fatal = new Error(
          `${method}: ${data.description || `HTTP ${res.status}`}`
          + (res.status === 401 ? ' — the bot token is wrong or was revoked' : ''),
        );
        fatal.fatal = true;
        throw fatal;
      }

      // Being throttled is expected while streaming, not an error worth
      // surfacing: wait out the window the API itself asked for.
      if (res.status === 429) {
        const wait = Number(data.parameters?.retry_after || 2) * 1000;
        await sleep(wait);
        continue;
      }
      throw new Error(`${method}: ${data.description || `HTTP ${res.status}`}`);
    }
    return null;
  }

  return {
    name: 'telegram',
    allows(chatId) {
      return allow.has(String(chatId));
    },
    /** Long-poll until a message arrives, then hand it to `onMessage`. */
    async start(onMessage) {
      // Drop whatever piled up while the gateway was down. Replaying a day of
      // queued prompts would spend real money on turns nobody is waiting for.
      // Failing here is not fatal: the loop below retries, so an unreachable
      // Telegram at startup must not kill a gateway that would come back.
      try {
        const backlog = await call('getUpdates', { offset: -1, limit: 1 });
        offset = backlog?.length ? backlog[backlog.length - 1].update_id + 1 : 0;
      } catch (err) {
        if (err.fatal) throw err;
        log(`could not read the backlog yet: ${err.message}`);
      }
      log('telegram polling started');

      for (;;) {
        let updates;
        try {
          updates = await call('getUpdates', { offset, timeout: POLL_TIMEOUT_S, allowed_updates: ['message'] });
        } catch (err) {
          if (err.fatal) throw err;
          log(`poll failed: ${err.message}`);
          await sleep(3000);
          continue;
        }
        for (const update of updates || []) {
          offset = update.update_id + 1;
          const msg = update.message;
          if (!msg || msg.from?.is_bot) continue;
          // A caption is text too; dropping it would leave the picture unexplained.
          const text = String(msg.text || msg.caption || '').trim();
          const fileIds = imageFileIds(msg);
          if (!text && fileIds.length === 0) continue;
          const chatId = String(msg.chat.id);
          if (!allow.has(chatId)) {
            // Say why, once, and stop there. Silence would look like a bug.
            log(`refused chat ${chatId} (@${msg.from?.username || 'unknown'}); not in allow list`);
            await call('sendMessage', {
              chat_id: chatId,
              text: `This bot is not authorized for chat ${chatId}.\nAdd that id to telegram.allow in the gateway config.`,
            }).catch(() => {});
            continue;
          }
          try {
            const { images, errors } = await collectImages(fileIds.map((id) => () => downloadFile(id)));
            if (errors.length) {
              await call('sendMessage', { chat_id: chatId, text: errors.join('\n') }).catch(() => {});
            }
            if (!text && images.length === 0) continue;
            await onMessage({ chatId, text, images, messageId: msg.message_id });
          } catch (err) {
            log(`message handling failed: ${err.message}`);
            await call('sendMessage', { chat_id: chatId, text: `⚠️ ${err.message}` }).catch(() => {});
          }
        }
      }
    },
    async send(chatId, text) {
      const res = await call('sendMessage', { chat_id: chatId, text: clamp(text) });
      return res?.message_id;
    },
    // Editing is best effort: a 400 from Telegram ("message is not modified")
    // is the normal outcome of streaming the same text twice, not a failure.
    async edit(chatId, messageId, text) {
      if (!messageId) return null;
      try {
        await call('editMessageText', { chat_id: chatId, message_id: messageId, text: clamp(text) });
      } catch { /* keep the previous text on screen */ }
      return messageId;
    },
  };
}
