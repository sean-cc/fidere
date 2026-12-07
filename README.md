# Fidere

[![CI](https://github.com/sean-cc/fidere/actions/workflows/ci.yml/badge.svg)](https://github.com/sean-cc/fidere/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 22.19+](https://img.shields.io/badge/node-%E2%89%A522.19-brightgreen.svg)](package.json)

**English** | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [繁體中文（香港）](README.zh-HK.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Русский](README.ru.md)

**An always-on assistant that works through its schedule while you're away — and stays accountable.**

Fidere is an assistant that stays on. You talk to it in the browser, ask it questions, drop ideas on it so they don't get lost; and when you're not around, it works through its schedule on its own — finishing without supervision, telling you the result, and stopping itself when a task runs over budget.

Fidere is Latin for **"to trust"**. Trust doesn't come from a smarter model. It comes from three plain things: **what it did can be checked, what it broke can be undone, and what it spent is on the books**.

![Fidere conversation view](docs/screenshot-chat.jpg)

> **New here?** Jump to [Quick start](#quick-start) to get from nothing to a running assistant in about five minutes.

## What makes it different

### Small enough to read yourself

One dependency: the [pi coding agent](https://github.com/earendil-works/pi), which Fidere uses as a library — you don't install the `pi` CLI yourself. No frontend framework, no bundler, no CDN, about 8,300 lines of plain JS/CSS. No database, no message queue, no second service — `node scripts/start.mjs` is the whole run path. A workflow isn't a new language to learn; it's a few files in a directory you own.

### You don't pay for the same history twice

Most automation assistants are one session that never ends, and every turn resends the entire history to the model — so they get slower and more expensive the longer they run. Fidere does the opposite:

- **One session per task, thrown away when it finishes.** Tasks hand off a few hundred words of summary, not a whole transcript.
- **Steps that don't need judgement never reach the model.** Fetching, converting, verifying and notifying are scripts: 0 tokens.
- **Screenshots are shrunk before they join the conversation.** An agent that reads a 750 KB screenshot keeps paying for it on every later turn — enough of them and the provider starts refusing the request. Images read by a tool are re-encoded to a byte budget on the way in, and each request carries at most eight pictures; older ones are set aside for that request only, never deleted. A picture you paste is stored on disk and referenced by path, so the model calls `view_image` (with an optional crop) instead of carrying every pixel forever. Tall screenshots get a free local OCR pass, which reads the text without spending image tokens.
- **Cheap models decide, expensive models do.** Routing, summarising and formatting run on a light model; only hard work gets upgraded.
- **Every task has a budget ceiling.** Go over it and the task stops, with what it reached and what it spent written to the ledger.

### "Done" is not something the model gets to say

Every task has an executable check; a non-zero exit code means it isn't done. Failures escalate in three steps: retry once on the same model → retry once on a stronger one → notify you and stop. It will not quietly grind until morning. A rerun can't duplicate a side effect (two notifications, two orders). Each task's session, commands, cost and result are all kept, so a bad run can be replayed instead of guessed at.

### Costs come from the real endpoint

Every reply carries its token usage and the vendor's own price for the endpoint that was actually called — DeepSeek's peak/off-peak rates, OpenRouter's per-token price, Zhipu, Moonshot, Aliyun and Anthropic's published pages — not a static rate card. Proxies and your own gateways are priced from the cost you configured for them. [How each endpoint is priced →](docs/pricing.md)

### It never swaps in an expensive model behind your back

New sessions start on a model you can see and change. If a reopened session had to switch models, that is announced above the transcript — the substitute can be several times more expensive, and that is not something to leave in a log file.

## Features

### Conversation: say whatever is on your mind

- **Continuous sessions** — keep talking; when context fills up it is summarised automatically instead of the agent forgetting where it was.
- **Notes you can open** — ideas, conclusions and to-dos are written to Markdown you can edit and search, not a black box.
- **Live streaming** — thinking and tool calls stream in live, fold when a reply finishes, and reopen per reply.
- **Timeline jump-back** — the timeline on the right jumps to an earlier prompt in one click; reading history doesn't pull you to the bottom.
- **Branching edits and recovery** — edit an earlier message and resend it on a new branch; copy replies, retry a rejected prompt, recover after a dropped stream.
- **Session and model management** — every session from every project in one list, whatever directory fidere was launched from; switch models, set the model new sessions start on, attach images and files.
- **Search history by content** — the sidebar search reads the inside of every past transcript, not just its title; opening a hit lands the conversation on the first match.
- **Seven interface languages** — English, 简体中文, 繁體中文 (台灣 / 香港), 日本語, 한국어 and Русский.
- **Command palette** — one `/` palette for commands, models, skills and prompt templates ([shortcuts](#keyboard-shortcuts)).
- **Keep a Mac awake** — optional `caffeinate` assertion during long tasks.

### Tasks: handled while you're away

- **Schedules** — every N minutes, daily at a time, or on weekdays only.
- **Hard budget** — it stops rather than burning quietly.
- **Executable check** — the model saying "done" is a hint, not a conclusion.
- **Escalation and notification** — same model → stronger model → tell you and stop.
- **One run per scheduled moment** — plus a stable `FIDERE_RUN_KEY` the task can use to dedupe its own side effects.
- **Ledger and daily receipt** — what ran, what passed, what it cost.
- **Catch-up runs** — missed tasks are caught up after a reboot or a sleep, and the receipt says how late they were.

### Workflows: one page of instructions and a few scripts

No flowcharts, no new syntax, no orchestration engine. A workflow is a directory:

```text
workflows/finance-daily/
├── SKILL.md       ← instructions for the model, in prose
├── fetch.mjs      ← the deterministic part as a script: 0 tokens
└── verify.mjs     ← the check; exit 0 means done
```

A small frontmatter block at the top of `SKILL.md` is read by Fidere's scheduler; the body is read by the model:

```markdown
---
name: finance-daily
description: Summarise the financial news every morning as a short briefing.
schedule: daily 08:00
budget: ¥0.4
verify: node verify.mjs
notify: echo "$FIDERE_TASK ok=$FIDERE_TASK_OK" >> notify.log   # any shell command
tools: read,write,bash
---

# Daily financial briefing

1. Run `node fetch.mjs` first (don't write your own curl). Output: `out/raw.json`
2. Read `out/raw.json` and pick the 5 items most likely to move the index.
   Skip small single-company stories.
3. Write `out/digest.md`: two sentences per item, then a "what to watch today" note.
4. Run `node verify.mjs` to check your own work.

Never invent numbers. If it isn't in `raw.json`, it doesn't go in the file.
```

Three layers, one job each: **frontmatter for the code** (when, how much, how to verify, who to notify), **the body for the model** (how, what matters, what not to do), **the scripts for the machine** (the deterministic work). Domain content lives entirely in your own directory — Fidere assumes nothing about it.

The format is standard [Agent Skills](https://agentskills.io/specification), so a skill you already have can be dropped into `workflows/` and put on a schedule without being rewritten.

### The safety boundary for unattended work

When you're chatting you see a mistake as it happens; when nobody is watching, a mistake runs all night. So this isn't solved with a prompt asking the model to behave — it's solved with hard boundaries:

- **A real write boundary:** a task can write only to its own throwaway directory and `/tmp`; `write`, `edit` and shell redirection are refused anywhere else
- **Dangerous actions blocked in the tool layer:** `sudo`, deleting from the filesystem root, force-push, uploads to external hosts, and shell commands that touch `~/.pi/agent` are refused and written to `blocked.log`
- **Capabilities stay off by default:** leave `bash` out of `tools` when a task does not need to run commands; a task never loads your own skills, extensions or context files
- **Everything on record:** sessions, commands, cost and results are all persisted, so a run can be replayed

This is a boundary, not a sandbox: `bash` can still read whatever the account can read. Real isolation needs a container or a dedicated user.

### Chat gateway: away from the desk

A gateway drives a session from a chat app, so a long turn does not tie you to a browser. It is a plain HTTP client of the API, not a second server: sessions stay owned by one process, and a transport is four calls (`name`, `start`, `send`, `edit`) so a new chat app never reaches into the bridge. Telegram long polling and Feishu's WebSocket long connection both need no public address, no TLS certificate and no tunnel.

```bash
# 1. Credentials. Telegram is the shorter path: /newbot at @BotFather.
cat > ~/.pi/agent/gateway.json <<'JSON'
{
  "transport": "telegram",
  "telegram": { "token": "<token from @BotFather>", "allow": [] }
}
JSON

# 2. Two processes: Fidere itself, and the gateway.
npm start            # terminal 1
npm run gateway      # terminal 2

# 3. Message the bot. `allow` is empty, so it answers with the chat id it
#    saw and forwards nothing. Put that id in "allow", restart, and the
#    next message is a real turn.
```

That empty list is deliberate: a bot that can run shell commands on this machine has to refuse everyone until it is told who you are, and it also has to be able to say its own id so nothing has to be looked up by hand. From the chat, `/new` starts a fresh session, `/sessions` and `/use` switch between them, `/where` says what is running and where, `/stop` interrupts.

Feishu needs one extra package (`npm i @larksuiteoapi/node-sdk`) and a custom app on [open.feishu.cn](https://open.feishu.cn/app); the full setup, the command table and the security boundary are in [docs/gateway.md](docs/gateway.md).

Fidere listens on `127.0.0.1`, is single-user, and accepts one access token. It is meant to be run by you — or by each person for themselves — not as a multi-tenant platform.

## Quick start

### Requirements

- Node.js **22.19+**
- An API key from a supported provider (Anthropic, OpenAI, Google, DeepSeek, OpenRouter, Moonshot, MiniMax, xAI, Groq, Mistral, and others)
- macOS, Linux or Windows. Two things are macOS-only: the optional sleep assertion (`npm run start:awake`) and `caffeinate` during long tasks. Workflow `verify` and `notify` commands run through `sh -c` on macOS/Linux and `cmd /c` on Windows, so write them for the shell you actually have.

### 1. Install

The package is published to npm, so a clone is optional:

```bash
npm install -g @sean-cc/fidere    # a global `fidere` command
npx @sean-cc/fidere               # or run it without installing at all
```

Or clone it, if you want to read and change the code:

```bash
git clone https://github.com/sean-cc/fidere.git
cd fidere
npm install --ignore-scripts
npm run setup
```

`--ignore-scripts` skips npm lifecycle scripts, so nothing is executed at install time — Fidere doesn't need them. `npm run setup` asks you to choose a provider and enter its API key, and saves it to `~/.pi/agent/auth.json`; if you installed globally or used `npx`, run `fidere --setup` (or `npx @sean-cc/fidere --setup`) instead. **You do not need to install the pi CLI**: it comes in as a normal dependency.

Three things about the global install are worth knowing before they bite:

- **`fidere` is a link in `$(npm prefix -g)/bin`.** `which fidere` (PowerShell `where fidere`) must find it; on Windows that directory is `%APPDATA%\npm`. If it does not — a custom npm prefix is the usual reason — add it to `PATH`, or use the `npx` form.
- **A system Node refuses `npm install -g` with `EACCES`.** Use `nvm`, `fnm` or `volta` rather than `sudo`: `sudo npm i -g` installs the command for root only, and the next `npm i -g` as yourself fails again.
- **`npx` asks "Ok to proceed?" the first time.** `npx --yes @sean-cc/fidere` skips it, which matters inside scripts.

### 2. Start the server

```bash
fidere        # global install
npx @sean-cc/fidere    # without installing
npm start     # in a clone
```

Whichever directory you start it from is your **workspace**: `workflows/`, `.fidere/` and uploads are created there, and the sample workflow is copied in on the first start. Everything in there is yours — `workflows/` is gitignored in this repo and the sample ships in `templates/workflows/`, so a task you write never ends up in a release. Set `FIDERE_WORKSPACE=/path` to keep the workspace somewhere else (`FIDERE_WORKSPACE=C:\path` on Windows).

### 3. Open and sign in

Open <http://localhost:3000> and paste the access token the server prints on startup. It prints two lines you can use directly: the token value, and a `http://localhost:3000/#token=<token>` link that signs you in without typing it. The same token is stored in `~/.pi/agent/fidere-token` (mode `0600`), and `FIDERE_TOKEN` overrides both. The session cookie lasts 30 days.

### 4. Choose a model

Pick one from the model selector in the lower-left corner. If you don't, Fidere uses the saved default, then its own recommendation (see [FAQ](#faq)), then pi's per-provider fallback.

That's it — you can chat now, or write your first workflow under `workflows/`.

## Installation and configuration

The quick start above covers the recommended path. The rest is optional.

### Update checks

On each start — `fidere`, `npx @sean-cc/fidere` or `npm start` — the launcher asks npm whether a newer pi is published. In an interactive terminal it asks whether to update; choosing yes installs it before starting the server. In a non-interactive environment it only prints the available version and starts normally. Set `FIDERE_SDK_UPDATE=off` to skip the check, or `auto` to update without asking.

### Use an environment variable instead of `npm run setup`

```bash
export ANTHROPIC_API_KEY=sk-ant-...
fidere                    # or: npx @sean-cc/fidere, or npm start in a clone
```

`OPENAI_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY` and the other provider environment variables work too. No pi CLI is required.

On Windows the prefix differs: PowerShell `$env:ANTHROPIC_API_KEY="sk-ant-..."`, CMD `set ANTHROPIC_API_KEY=sk-ant-...` — then `fidere`.

### Set up without a terminal prompt

`--setup` asks two questions, which is no use in CI or over an ssh session without a tty. Answer them with environment variables instead:

```bash
FIDERE_PROVIDER=deepseek FIDERE_API_KEY=sk-... npx --yes @sean-cc/fidere --setup
```

Same result as the interactive flow: the key goes to `~/.pi/agent/auth.json` and the recommended default model to `~/.pi/agent/settings.json` (`%USERPROFILE%\.pi\agent` on Windows).

### Port and host

```bash
PORT=8080 fidere                   # global install
PORT=8080 npx @sean-cc/fidere      # without installing
PORT=8080 npm start                # in a clone
HOST=0.0.0.0 fidere                # trusted networks only, see below
```

On Windows the prefix differs: PowerShell `$env:PORT="8080"; fidere`, CMD `set PORT=8080 && fidere`.

### Access control

Every API route needs an access token: it is read from `FIDERE_TOKEN`, or generated on first start into `~/.pi/agent/fidere-token`. Sign in by opening `/#token=<token>` or pasting it into the login overlay — the fragment never reaches the server or the proxy log. State-changing requests also need a double-submit CSRF token, which the UI sends automatically. [All access-control options →](docs/access-control.md)

The server listens on `127.0.0.1` by default. Do not expose it directly to the internet; use a reverse proxy with TLS or a private tunnel.

## Keyboard shortcuts

| Shortcut | Action |
|----------|--------|
| `Enter` | Send the message |
| `Shift+Enter` | Insert a new line in the composer |
| `⌘/Ctrl+F` | Find in the conversation (every match highlighted, `Esc` closes) |
| `/` | Open the command palette (commands, models, skills, prompt templates) |
| `↑` / `↓` | Move through palette results |
| `Tab` / `Enter` | Accept the selected palette item |
| `Esc` | Close the command palette or the resume-session dialog |
| `↑` / `↓`, `Home` / `End` | Jump between earlier prompts when the timeline on the right has focus |

## FAQ

- **Where do the prices come from?** Each model is priced by the endpoint it was actually called through, in the vendor's own currency: DeepSeek's official peak/off-peak rates, OpenRouter's per-token price, Zhipu's CNY pages, and the published pages/APIs for Anthropic, Moonshot, Aliyun and Hugging Face. Other endpoints use the `cost` you configured in `models.json`, with pi's bundled price as the last fallback. Full rules, currency overrides and the cache: [docs/pricing.md](docs/pricing.md).
- **No models?** Run `npm run setup` in a clone, or `fidere --setup` after a global install, or `npx @sean-cc/fidere --setup`, or set a provider environment variable — then restart the server.
- **Which model do new sessions start on?** `defaultProvider`/`defaultModel` from `~/.pi/agent/settings.json` first, then Fidere's own recommendation table (currently DeepSeek → `deepseek-flash`), then pi's built-in per-provider table. `npm run setup` writes the recommended model into settings, and **set default** on any row of the model picker changes it later. That override exists because pi's table starts DeepSeek on `deepseek-v4-pro` — 4.4x the input price of `deepseek-flash` and text-only — which is a costly surprise on a fresh install.
- **Does closing the lid stop tasks?** The server can hold a `caffeinate` assertion during active tasks, but closing the lid still sleeps unless the Mac is in clamshell mode. For real 24/7 work, use an always-on machine.
- **Where are keys stored?** `~/.pi/agent/auth.json`. API keys are never written to this repository.

## Development

```bash
npm test          # unit tests: prices, markdown, default models, images, SDK check, daemon, guard
npm run smoke     # headless Chrome UI smoke test (needs Chrome/Chromium)
npm run dev       # start with node --watch
npm run daemon -- --list          # also --run <name>, --once
```

Architecture, API endpoints, localization and pi upgrade notes live in [DEVELOPMENT.md](DEVELOPMENT.md).

### Contributing

Contributions are welcome. A few things that make a PR easy to merge:

1. Open an issue first for anything bigger than a bug fix, so the approach can be agreed on before you write it.
2. Keep it plain: no frontend framework, no bundler, no new runtime dependency unless there's no way around it.
3. Run `npm test` before pushing; `npm run smoke` if you touched the UI. CI runs the same suites on Ubuntu and Windows (node 22 and 24).
4. Say in the PR what you changed and how you verified it — a screenshot or a test name is enough.
5. Publish from a clean tag, not from a working tree:
   `git worktree add /tmp/fidere-rel vX.Y.Z && cd /tmp/fidere-rel && npm pack`.
   The tag is what the release claims to be; a working tree can hold uncommitted changes.

UI strings go in `public/i18n.js`, and they need all seven locales (English, 简体中文, 繁體中文 台灣/香港, 日本語, 한국어, Русский) or the smoke test will fail.

## License

MIT. See [LICENSE](LICENSE).
