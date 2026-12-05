# Chat gateway

A gateway lets you drive a Fidere session from a chat app instead of the browser, so a long turn does not tie you to a desk.

It is **not** a second server. A gateway is an ordinary HTTP client of the Fidere API — the same thing a phone browser would be. Only Fidere owns sessions, the scheduler and the session files; keeping it that way is what makes a second process safe.

```
Telegram / Feishu  ──▶  transports/*.js  ──▶  gateway.js  ──HTTP + SSE──▶  server.js  ──▶  pi
                                                   │
                                            chat id ⇄ session id
```

## Two halves, one contract

| Layer | Owns | Lives in |
| --- | --- | --- |
| Transport | one chat app: how to receive, how to post, how to edit | `transports/telegram.js`, `transports/feishu.js` |
| Bridge | sessions, commands, streaming, rate limiting, access | `gateway.js` |

A transport is four things — `name`, `start(onMessage)`, `send`, `edit` — and nothing else. Adapting a new chat app means writing those four; `gateway.js` does not change, and no `if (platform === …)` belongs in it.

## Configuration

`~/.pi/agent/gateway.json`.

```json
{
  "transport": "telegram",
  "telegram": { "token": "<from @BotFather>", "allow": [] },
  "fidere": { "baseUrl": "http://127.0.0.1:3000" }
}
```

```json
{
  "transport": "feishu",
  "feishu": { "appId": "cli_...", "appSecret": "...", "allow": [] },
  "fidere": { "baseUrl": "http://127.0.0.1:3000" }
}
```

`transport` may be omitted when only one block is filled in.

`allow` holds chat ids (Telegram numeric id, Feishu `oc_...`) or Feishu `ou_...` open ids. **Start with it empty.** The bot then answers every message with the id it saw and forwards nothing — so there is nothing to look up by hand and nothing to guess. Add the id, restart.

An empty `allow` is *not* "everyone": the gateway refuses every chat while it is empty. A bot that can run shell commands on this machine has to fail closed, and it also has to be bootstrappable — both at once, which is why it starts and refuses rather than refusing to start.

## Telegram

1. [@BotFather](https://t.me/BotFather) → `/newbot` → copy the token.
2. Put it in the config above, `allow: []`.
3. `npm start` then `npm run gateway`, message the bot, read the id from the reply.

Long polling, not a webhook: no public address, no certificate, no tunnel. Requires a network that can reach `api.telegram.org` — a blocked network shows up as `poll failed` lines in the log while the process keeps retrying, not as a crash.

## Feishu

The wire format is protobuf over a WebSocket, so this transport uses the official SDK rather than reimplementing it. It is deliberately **not** a dependency of Fidere — install it only if you use this transport:

```bash
npm i @larksuiteoapi/node-sdk
```

Then, on [open.feishu.cn](https://open.feishu.cn/app):

1. Create a **企业自建应用** (custom app), open it, copy `App ID` and `App Secret` from 凭证与基础信息.
2. 添加应用能力 → **机器人**.
3. 权限管理 → add the permissions for receiving and sending messages (search `im:message`). Saving may require publishing a version before they take effect.
4. 事件与回调 → 事件配置 → 订阅方式选 **使用长连接接收事件**; add the event `im.message.receive_v1`.
5. 版本管理与发布 → create a version, publish it, and include yourself in 可用范围.
6. `npm run gateway`, then message the bot in a direct chat.

Long connection, not a callback URL: Feishu dials out to the gateway, so it works behind a home network with no public address, no certificate and no verified domain.

## Commands

| Command | Effect |
| --- | --- |
| *(plain text)* | send a turn to the current session |
| `/new [prompt]` | start a fresh session, optionally with a first message |
| `/sessions` | the eight most recent sessions |
| `/use <n\|id>` | switch to one |
| `/where` | current session, model and working directory |
| `/stop` | interrupt the running turn |
| `/help` | list the above |

## Behaviour worth knowing

- **One turn at a time per chat.** Messages that arrive mid-turn are queued and handed over as a single batch when the turn ends — typing three lines in a row is normal, and three "still working" replies read as a broken bot. `/stop` still works while a turn is running.
- **Duplicate deliveries are dropped.** Feishu re-sends an event when the ack is slow, and a long turn easily outlives that window; the transport remembers recent message ids so the bot does not argue with its own echo.
- **Editing, not spamming.** The answer arrives as one message edited on a throttle. Telegram's `retry_after` and Feishu's message-update limits are both tolerated silently — a failed edit keeps the previous text on screen.
- **Streaming edits are off for Feishu** (`"stream": true` in the config turns them back on). Feishu stamps every edited message "已编辑" while the text still reads "⏳ 处理中…", so a dozen patches look like a stuck message and each one spends one of the ~30 edits Feishu allows per message. The default there is two writes: a placeholder, then the finished answer. Telegram keeps streaming, because it shows the growing text.
- **Text and rich text are forwarded.** Feishu `post` bodies (what the mobile composer sends for a multi-line message, including `content_v2`) are flattened to plain text. Images, files and stickers are still dropped — but they are now *logged*, so a message that produces no turn is explainable instead of silent.
- **Backlog is dropped.** Messages queued while the gateway was down are skipped at startup: replaying them would spend real money on turns nobody is waiting for.
- **Mapping is on disk** in `~/.pi/agent/gateway-state.json`, beside the token, so it does not depend on the directory the gateway was started from. A restart continues the same session instead of looking like the agent forgot everything.

## Security boundaries

The allow list controls *who* can talk to the bot. Two things remain yours to decide:

- The agent runs with the permissions of the user who started Fidere. There is **no per-message approval step**: the confirmation prompt you would see in the browser for a dangerous action is not forwarded to chat.
- Messages cross the chat provider's servers. Anything you would not paste into Telegram or Feishu should not be typed at the bot.

For Feishu, the gateway never accepts an inbound connection, so nothing has to be exposed to the internet.

## Not built yet

- Images in either direction. Feishu `img` segments become `[image]` in the text, so the model knows something was there.
- The scheduler's notifications. `daemon.js` runs a per-workflow shell command after each run; pointing that at `curl` is the current answer, and a `notify` transport is a separate, smaller piece of work.
- More transports (Slack, WeCom, email).
