# Changelog

## 1.2.5 — 2026-12-28

### Switching sessions on a slow link

Every sidebar click re-downloaded the conversation. `switchSession()` fetched
the transcript, `loadModelInfo()` fetched the same transcript a second time
just for the model name, and `loadSessionList()` pulled the whole 117-session
list — three requests, none cached. On a remote server that read as "clicked,
nothing happened" for as long as the transfer took.

- The UI keeps the last 12 sessions opened in this tab in memory. A session
  opened once repaints from cache on click — synchronously, before any network
  round trip — and revalidates in the background; the sidebar highlight moves
  at once and a first visit shows a "Loading conversation…" row instead of a
  blank screen. A late response from an earlier click is dropped.
- `GET /api/sessions/:id` carries an ETag (message/branch counts, model, the
  session file's size/mtime; never while streaming) and answers a matching
  `If-None-Match` with 304 and no body, so a return visit transfers response
  headers only. Formatting is cached per open session, so a second visit skips
  re-hashing every picture even from a fresh browser.
- JSON responses over 1 KB are gzipped: a 504-message transcript goes from
  1.5 MB to 517 KB on the wire.
- Static assets get ETag revalidation and gzip (`app.js` 143 KB → 40 KB;
  a reload usually answers 304).
- The session list is cached for 2.5 s server-side (invalidated on
  create/delete/rename); switching no longer fetches it at all, and the model
  line comes from the transcript response instead of a second request.
  `POST /api/sessions` now carries the same model/cwd fields.

- `public/app.js`: `sessionCache`, `applySessionData()`, `renderSessionLoading()`
- `server.js`: `sendJSON()` gzip, `ifNoneMatch()`, `sessionSnapshotKey()`,
  `formattedMessagesFor()`, `serveStatic()` ETag/gzip, list TTL cache
- `chat.loadingSession` / `err.loadSession` in all seven locales

## 1.2.4 — 2026-12-26

### Restart without killing the caller

The server is the parent of every agent turn and of the shell a tool runs in,
so stopping it from the outside took the caller down with it whenever the
caller was one of those turns — asking the running assistant to restart fidere
killed the conversation it was answering in. `POST /api/restart` now replaces
the process from the inside: it spawns a detached copy that survives the old
process exit and retries the bind until the port is free, and the old process
lets go only after the replacement exists. A turn that is still generating is
refused with 409 instead of losing its stream.

`fidere restart` calls the endpoint and waits for the new pid; the About panel
has a Restart server button that reloads once the replacement answers. The
replacement runs with `FIDERE_RESTARTED=1`, so a plain second start that finds
the port busy still fails loudly.

- `POST /api/restart` and `restartServer()` in `server.js`
- `restartRunningServer()` in `scripts/start.mjs` (`fidere restart`)
- `scripts/start-restart-test.mjs`

### Opening a long session no longer ships its pictures

`/api/sessions/:id` returned transcript pictures as inline base64, twice per
picture (`data` and `dataUrl`): a 504-message session was 16.7 MB of JSON, 15 MB
of it base64 for 87 screenshots. Tool images and legacy inline attachments are
now written once to the content-addressed store under `.fidere/images/` and the
response carries a small URL instead — the same session is 1.5 MB, and
`/api/local` serves those files `immutable` because the name is the hash. The
JSONL stays exactly as pi wrote it.

The transcript also renders its last page first (40 messages) with a "load
earlier messages" button at the top. ⌘F expands the full history before
searching, so find still sees every match.

- `storedImage()` / `imageUrl()` in `image-store.js`
- `renderedStart` / `loadEarlierMessages()` in `public/app.js`
- `chat.loadEarlier` in all seven locales

## 1.2.3 — 2026-12-26

### Session titles

The sidebar used to label every session with the first line of its question,
which says what was typed, not what the conversation turned out to be about.
Sessions with no name now get a short title written from their opening
exchange: one `deepseek-flash` call (about 600 tokens, a fraction of a cent) per
session, queued newest-first in the background so a refreshed list never waits
on it. Generated titles live in `~/.pi/agent/fidere-session-titles.json` — the
transcripts stay as pi wrote them, and a generated title can never be mistaken
for a name the user chose. `FIDERE_AUTO_TITLES=off` turns generation off.

A name the user sets always wins. Hovering a sidebar row shows a pencil: the
label turns into an input, `Enter`/blur saves and `Esc` cancels. The name is
appended to the transcript as a pi `session_info` entry — the same place the
TUI reads its title from — through `PATCH /api/sessions/:id/title`, so one
rename shows up in both places. Saving a name drops the generated title, so
clearing the name later asks for a fresh one instead of resurrecting the old
guess.

- `session-titles.js` (store + one-at-a-time queue + retry window),
  `sessionDialogue()` in `session-search.js`, `PATCH /api/sessions/:id/title`
- three new `sessions.rename*` strings in all seven locales
- `scripts/session-titles-test.mjs` (`npm run test:titles`)

## 1.2.2 — 2026-12-07

### Search past conversations

The sidebar search only matched a session's label and first message, so "that
thing we decided in March" was unfindable no matter how many sessions had piled
up. It now greps the inside of every transcript: user and assistant text only
(system prompts and tool output are ~99% of the bytes and never worth
searching), cached per file by `(mtime, size)` — a cold pass over 270 MB takes
half a second, a warm query a few milliseconds. Results carry up to three
snippets each with the query highlighted; opening one switches to that session
and drops the reader on the first match with the in-conversation find bar.

The index is warmed after `listen`, and `/api/sessions/search` is registered
ahead of `/api/sessions/:id` so "search" is not mistaken for a session id.

- `session-search.js`, `GET /api/sessions/search`, `#sidebarSearch` in
  `public/index.html`
- `npm run smoke` covers rendering hits, highlighting snippets, opening a hit
  (session switch + find bar) and restoring the list

### Find in conversation

⌘/Ctrl+F searches the transcript instead of the whole page: the browser's own
find also matches the sidebar, the timeline tooltips and the composer, which
makes the hit count useless. Matches are painted with the CSS Custom Highlight
API rather than by wrapping nodes in `<mark>`, so a reply that is still
streaming keeps appending normally. `Enter` / `Shift+Enter` step forward and
back, `Esc` closes the bar and clears the highlights; the counter reads
`2000+` when a one-letter query exceeds the collection cap.

- `public/find.js`, `#findBar` in `public/index.html`, `::highlight()` rules in
  `public/style.css`, seven new `find.*` strings in `public/i18n.js`
- `npm run smoke` covers opening, counting, painting, stepping and clearing

### Packaging

1.2.0 and 1.2.1 were published without `show-images.js`, which `server.js` imports at startup: a fresh install from npm failed on the first run with `ERR_MODULE_NOT_FOUND`. The file is now in `files`, and `npm run test:package` fails on three things a checkout hides: a relative import that is not published, a path named in `files` that no longer exists, and a resource read by a literal path (`templates/`, `public/`, `scripts/vision-ocr.swift`) that the tarball does not carry. The file list comes from `npm pack --dry-run --json`, so `.gitignore`/`.npmignore` behaviour is whatever npm really does.

The publish workflow now starts with `scripts/install-smoke.mjs` before the upload step: it packs the tarball, installs it into an empty directory with `HOME` redirected to a temp dir, starts the server against `/api/version` and fetches the login page. Re-running it against 1.2.1 reproduces the original `ERR_MODULE_NOT_FOUND`.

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
