# Changelog

## 1.2.1 — 2026-12-05

### Documentation

The README now shows how to start a gateway instead of only describing the idea: write `~/.pi/agent/gateway.json`, run `npm start` and `npm run gateway`, message the bot, and put the chat id it reports into `allow`. It also lists the in-chat commands and says what Feishu needs on top.

All six translations were brought up to date. They had been carrying neither the gateway section nor the picture bullet, except the Simplified Chinese one, which had the pre-1.2 wording.

No code changed in this release.

## 1.2.0 — 2026-12-05

### Chat gateway

Drive a session from Telegram or Feishu instead of the browser. The gateway is a plain HTTP client of the same API, so sessions stay owned by one process; a transport is four methods (`name`, `start`, `send`, `edit`), so a new chat app never reaches into the bridge. Both transports use outbound long connections — no public address, no certificate, no tunnel. The allow list fails closed but is bootstrappable: with an empty list every chat is refused and its id is reported back so you can add it.

Feishu streaming edits are off by default. Editing a message once per second burns its ~30-edit limit and buys nothing, since Feishu renders only the final text; the gateway writes a placeholder and then the answer. Telegram still streams.

- `gateway.js`, `transports/feishu.js`, `transports/telegram.js`, `docs/gateway.md`
- `npm run gateway`, `npm run test:gateway`

### Images in context

The old behaviour was a slow 413: a session that read one screenshot per turn accumulated 84 pictures and ~65 MB of base64 over six days, and the provider started refusing the request before compaction ever ran. Four independent layers now bound it.

- **Per image (existing):** images returned by `read` are re-encoded to 1100 px / 110 KB.
- **Per request (new):** every provider call keeps at most 8 pictures and 8 MB, replacing older ones with a one-line placeholder. The session file is untouched, so nothing is lost.
- **On arrival (new):** a picture you paste or send through a gateway is stored by content hash under `.fidere/images/` and the message carries a path. The model calls `view_image` with an optional crop. Duplicate pictures are stored once.
- **Long screenshots (new):** a picture with an aspect ratio of 2.2 or more gets a local OCR pass — macOS Vision, or any installed `tesseract` language — and the text is added to the message. Results that look like noise are dropped. Machines with no engine skip this silently.

`view_image` crops with the photon wasm build that already ships with pi, so this adds no dependency.

- `image-store.js`, `view-image.js`, `ocr.js`, `scripts/vision-ocr.swift`, `docs/images-in-context.md`
- `npm run test:images` now covers four test files (39 cases)

### Changed

- `@earendil-works/pi-coding-agent` `^1.5.2` → `^1.8.0`. The `context` hook and `view_image` both need it.
- Pasting an image now costs one extra tool call. The reply is slightly slower; tall screenshots are legible instead of being shrunk to a 160 px wide strip.

### Notes

- OCR is optional and depends on the machine: macOS uses the built-in Vision framework, other platforms use `tesseract` with whatever languages are installed. With no engine the feature is skipped, not broken.
- The per-request budget (8 pictures / 8 MB) has unit coverage but has not yet been exercised by a real session long enough to hit it.
