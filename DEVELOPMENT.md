# Development

Developer notes for Fidere. User-facing setup lives in [README.md](README.md) and [README.zh-CN.md](README.zh-CN.md).

## Requirements

- Node.js 22.19+
- Chrome/Chromium for the smoke test
- Provider credentials, or a dummy key for the isolated smoke test

## Install

```bash
npm install --ignore-scripts
```

`npm run setup` configures a provider API key through the bundled SDK. It is also useful when testing first-run onboarding.

## Scripts

| Command | Purpose |
|---------|---------|
| `npm start` | Check for a newer pi SDK, optionally update, then start on `127.0.0.1:3000` |
| `npm run dev` | Same check, then start with `node --watch` |
| `npm run setup` | Interactive provider/API-key setup |
| `npm run start:awake` | macOS: keep the whole server awake |
| `npm run smoke` | Headless Chrome UI smoke test (77 checks) |
| `npm run test:prices` | Unit tests for the official price catalog and re-pricing |
| `npm run test:markdown` | Unit tests for the hand-rolled table renderer |
| `npm run test:defaults` | Unit tests for the default-model policy |
| `npm run test:sdk` | Unit tests for the startup SDK version comparison |
| `npm run daemon` | Run the scheduler on its own (`--list`, `--run <name>`, `--once`) |
| `npm run test:daemon` | Unit tests for frontmatter, schedules, budgets and the ledger summary |
| `npm run test:package` | Fails when what npm would publish does not match what the code imports or reads by path |
| `npm run test:install` | Packs the tarball, installs it into an empty directory, starts it (needs network) |

## Localization

The UI ships in English, 简体中文, 繁體中文 (台灣), 繁體中文 (香港), 日本語,
한국어 and Русский. The two Traditional Chinese dictionaries differ only in
regional IT vocabulary (導覽/導航, 內建/內置, 上傳/上載, 迴紋針/萬字夾, 則/個 …).

- `public/i18n.js` holds every human-facing string. `t(key, params)` interpolates
  `{name}` placeholders; a value may be a plural object keyed by
  `Intl.PluralRules` categories (`one` / `few` / `many` / `other`), selected with
  `params.count`.
- Static copy in `public/index.html` is tagged with `data-i18n`,
  `data-i18n-html`, `data-i18n-title`, `data-i18n-placeholder` or
  `data-i18n-aria-label` and filled in by `applyStaticI18n()` before `app.js` runs.
- Strings that the **agent** reads (attachment markers, tool output, file paths)
  are intentionally left in English.
- The locale is picked from `localStorage.fidere-locale`, then `navigator.language`
  (`zh-HK` → Hong Kong, `zh-TW` / `zh-MO` / any other `Hant` → Taiwan, other `zh` →
  Simplified).
  Changing it through the sidebar globe button reloads the page so every
  dynamically rendered string is rebuilt.
- Adding a language: append an entry to `LOCALES` and add a dictionary object to
  `DICTS`. `smoke.mjs` asserts the seven known locales and that the menu renders.

The README is translated into the same seven languages
(`README.md`, `README.zh-CN.md`, `README.zh-TW.md`, `README.zh-HK.md`,
`README.ja.md`, `README.ko.md`, `README.ru.md`), each with a language nav line at
the top. **`DEVELOPMENT.md` stays English on purpose** — it is written for
contributors and tracks the code closely, so six more copies would drift out of
date.

When you change user-facing behaviour in the README, update all seven files. The
two Traditional Chinese versions differ only in regional vocabulary (台灣 導覽 /
上傳 / 內建 vs 香港 導航 / 上載 / 內置). Run the structural check to confirm they
still line up:

```bash
node _workspace/tools/check-readmes.mjs
```

Long reference material lives in `docs/` rather than in the README: `docs/pricing.md`
(how each endpoint's price is resolved) and `docs/access-control.md` (token, cookie,
CSRF and remote-access options). Those stay English on purpose, like this file; the
README's FAQ keeps a short summary and links to them.


## Project Layout

```text
fidere/
├── server.js          # HTTP server, pi SDK integration, SSE, sessions
├── daemon.js          # Scheduler: tick, catch-up, budget, ledger, notify
├── runner.js          # Runs one workflow in a pi child process
├── prices.js          # Endpoint-based vendor prices, cache and re-pricing
├── default-models.js  # Default-model policy for new sessions
├── scripts/
│   ├── start.mjs      # Startup wrapper: SDK update check, then server.js
│   ├── start-test.mjs # SDK version comparison tests
│   ├── setup.mjs      # Interactive provider/API-key setup
│   ├── prices-test.mjs # Price calculation unit tests
│   ├── markdown-test.mjs # Table renderer unit tests
│   ├── default-models-test.mjs # Default-model policy tests
│   └── smoke.mjs      # Headless Chrome smoke test
├── session-search.js  # Full-text index over pi's JSONL session files
├── public/
│   ├── index.html     # HTML shell
│   ├── app.js         # App wiring, sessions, streaming orchestration
│   ├── ruler.js       # Conversation timeline
│   ├── find.js        # In-conversation find (⌘/Ctrl+F)
│   ├── messages.js    # Message/attachment HTML rendering
│   ├── markdown.js    # Markdown renderer
│   ├── sse.js         # SSE event parser
│   ├── util.js        # Formatting helpers
│   ├── i18n.js        # Translation tables, t(), locale picker plumbing
│   └── style.css      # Theme and layout
├── workflows/         # One directory per workflow: SKILL.md + scripts
├── docs/              # README screenshots
├── README.md          # User docs; en, zh-CN, zh-TW, zh-HK, ja, ko, ru
├── LICENSE
└── package.json
```

## Architecture Notes

- `server.js` wraps the pi SDK and exposes a small JSON/SSE API. It supports both the 0.x `AuthStorage` API and the 1.x `ModelRuntime` API.
- Session messages are formatted with stable session-entry IDs. The frontend uses those IDs to branch from an earlier user message when editing/resending. The branch endpoint opens a separate `SessionManager` from the same file before calling `createBranchedSession`, because that API moves the manager's current leaf.
- `public/sse.js` buffers partial SSE events across network chunks; never parse event lines before the block is complete.
- `session-search.js` greps past conversations. The sidebar list from the SDK only carries a label and first message, so anything said inside a transcript was unfindable. The module reads pi's JSONL files (`~/.pi/agent/sessions/**/*.jsonl`), keeps user/assistant text only (system prompts and tool output are ~99% of the bytes and never worth searching), and caches per file by `(mtime, size)`. A cold pass over 270 MB takes ~0.5 s; a warm query is a few ms. `server.js` warms it after listen, `/api/sessions/search` joins the hits onto `listSessionSummaries()`, and the sidebar shows the snippets while its search box has a query.
- `public/ruler.js` lays out one tick per user prompt, keeps a minimum visual gap, and switches to a scrolling window when prompts overflow.
- `public/find.js` searches only the transcript (not the sidebar or the composer) and paints matches with the CSS Custom Highlight API, so streamed text is never wrapped or re-parented. Ranges are re-collected on a debounced `MutationObserver` while the bar is open; the collection is capped at 2000 matches and skips hidden (collapsed) blocks.
- Assistant steps are grouped under one avatar and one copy/usage footer. The grouping key is the first assistant message ID for the group.
- Streaming text is coalesced to at most one render per animation frame. Tool blocks are resolved by `data-tool-id` so they survive innerHTML rebuilds.
- The details toggle adds `details-collapsed` to one `.msg-assistant`; CSS hides its `.thinking-block`, `.tool-block` and details-only steps. A live reply is expanded and collapses when the turn ends. Toggle state is captured/restored across `renderAllMessages`.
- Token usage comes from the provider. Cost is looked up by the model's actual endpoint: vendor prices are re-fetched for endpoints with an adapter (DeepSeek, OpenRouter, GLM, Anthropic, HuggingFace, Moonshot, Aliyun), while proxy/other endpoints use the SDK/model `models.json` cost. Currency is preserved end-to-end; the CNY tooltip is an approximate conversion, configurable with `fidere-usd-cny` in localStorage.
- History is global, not per launch directory. pi stores sessions in `~/.pi/agent/sessions/<encoded-cwd>/`, so `SessionManager.list(CWD)` showed only the conversations started in one folder. `listAllSessions()` (`SessionManager.listAll()`) feeds `/api/sessions`, every id lookup uses `findSessionInfo()`, and `openSession()` keeps the session's own cwd so its tools still run in the project it belongs to. `resourceLoaderForSession(cwd)` caches one resource loader per directory for the same reason (AGENTS.md, project skills and extensions are discovered relative to a cwd). A session whose recorded directory no longer exists is opened with `cwdOverride = CWD` instead of failing; the sidebar groups rows under the project name and strikes through missing folders. Only a *new* session uses `CWD` — and startup resumes the latest session *of this directory* when there is one, falling back to the most recent overall.
- Reopening a session whose recorded model is gone makes the SDK silently substitute another one. `openSession()` keeps the SDK's `modelFallbackMessage` on the active-session entry, `GET /api/sessions/:id` returns it, and the UI shows it above the transcript once per session per page load — the substitute can be several times more expensive, so it must not only live in the sidebar.
- The model of a new session is decided in this order: `defaultProvider`/`defaultModel` from `~/.pi/agent/settings.json`, then `default-models.js`, then the SDK's own `defaultModelPerProvider` table. The override exists because the SDK table picks `deepseek-v4-pro` — 4.4x the input price of `deepseek-flash` and text-only — for a fresh install with no saved default. `npm run setup` writes the picked model into settings.json, `POST /api/models/default` does the same from the model picker ("set default"), and `/api/models` reports the resulting choice as `defaultModel` with its `source` (`settings` or `recommended`).

## Scheduled Tasks

A workflow is a directory under `workflows/` containing a `SKILL.md`. The
frontmatter is read by Fidere; the body is read by the model.

`node daemon.js --new <name>` writes that directory for you: a `SKILL.md` with
`schedule`, `verify` and `notify` left commented out (so a new workflow is
manual-only until you decide otherwise) plus a `verify.mjs` skeleton. Names are
lowercase letters, digits and hyphens.

| Field | Meaning |
|-------|---------|
| `name` | Display name; defaults to the directory name |
| `description` | Shown in the UI and in `/api/tasks` |
| `schedule` | `every 15m`, `every 2h`, `daily 08:00`, `weekdays 08:00`. Omit for manual-only |
| `budget` | Cost ceiling. `¥0.4` / `CNY 0.4` is converted at `FIDERE_USD_CNY` (default 7.2); a bare number is USD, matching the unit in `models.json` |
| `verify` | A shell command; exit 0 is the only definition of success |
| `notify` | A shell command run after the task ends, with `FIDERE_TASK`, `FIDERE_TASK_OK`, `FIDERE_TASK_REASON`, `FIDERE_TASK_COST_USD` and `FIDERE_TASK_COST_CNY` in the environment |
| `tools` | Comma-separated allowlist passed to the pi CLI |
| `model` | `provider/model` for this workflow; defaults to the saved default model |
| `escalate` | `provider/model` to try after two failures |
| `timeout` | Seconds before the run is killed |
| `enabled` | `false` skips the workflow entirely |

### Why a child process

Each run spawns the pi CLI (`--mode json`) instead of calling the SDK in
process. That is what makes the failure modes survivable: a runaway bash command
or a hung model request is killed with a signal, a crashed task cannot corrupt
the server, and every limit (`--tools`, `--no-skills`, `--no-mcp`,
`--no-context-files`) is a command-line flag rather than code. The CLI ships
inside Fidere's only dependency, so nothing extra needs installing.

The cost is one process per run and a few hundred milliseconds of startup, which
is irrelevant for a task that fires once a day.

### Scheduling semantics

- The tick is aligned to the next whole minute on every iteration
  (`60_000 - Date.now() % 60_000`). A plain `setInterval` drifts, and a drifted
  tick silently turns "daily at 08:00" into "08:00:47".
- State stores `lastDue` — the moment the task *should* have run — not the moment
  it did. Each tick recomputes the most recent trigger at or before now. A task
  missed because the machine slept or the process was restarted is therefore
  still due, and the ledger records `lateMs`.
- A task more than `FIDERE_CATCH_UP_MS` late (default 6 hours) is skipped and
  logged as `skip` instead of running: replaying a week of daily briefings back
  to back costs money and helps nobody.
- Tasks run one at a time. Concurrency would need a lock per external service
  (mail, trading, image APIs) and that is a problem for the workflow, not the
  scheduler.

### The task guard

`guard.ts` is loaded into every task with `--extension` and enforces the write
boundary described in the README. The rules live in `guard-core.js` so they can
be unit tested without starting pi; the extension is only an adapter that turns
a verdict into `{ block: true, reason }` and appends the refused action to
`blocked.log` in the run directory.

It blocks, in the tool layer:

- `sudo`, `rm` from the filesystem root, `mkfs`/`shutdown`/`reboot`, `dd of=/dev/*`,
  `git push --force`, `git reset --hard`, `kill -9 -1`
- reads of `~/.pi/agent` (credentials and Fidere settings)
- `curl`/`wget` uploads (`-d`, `--data`, `-F`, `--upload-file`, `--post-data`)
- `write`/`edit` targets outside the task directory
- shell redirection and `tee` to an absolute or home-anchored path outside the
  task directory (`/tmp` and `/dev/null` excepted)

Set `FIDERE_GUARD=off` to disable it, and `FIDERE_KEEP_RUNS` (default 10) to
control how many run directories are kept per workflow.

It is a boundary, not a sandbox. `bash` still reaches whatever the account can
reach, and a path assembled at runtime defeats the redirection check. Real
isolation needs a container or a dedicated user account.

### Budget, retries and verification

- The budget covers the whole task, retries included. Each attempt receives the
  *remaining* budget, and a task that runs out skips further retries — retrying
  an over-budget run only spends the budget again.
- Failures escalate: same model, same model again, then `escalate` if configured.
  Two identical attempts is the point where a different answer stops being
  likely.
- Exit code 0 from `verify` is the only success signal. The model's own claim
  that it finished is never consulted.
- Each attempt receives `FIDERE_RUN_KEY` (`<workflow>:<dueAt>`) in its
  environment. It is stable across retries and reruns of the same scheduled
  moment, so a workflow that places an order or sends a mail can dedupe on it
  instead of trusting the scheduler to never repeat itself.
- Every run gets its own directory under `.fidere/runs/<workflow>/<timestamp>/`,
  seeded with a copy of the workflow directory. The task cannot edit the
  definition it ran from, and two runs never share files.

### Ledger and receipt

`.fidere/ledger.jsonl` is append-only: one `run` line per finished task, one
`skip` line per catch-up refusal, one `receipt` line per day. `jq` reads it
without any code from us. The daily receipt is written after 23:00 for the
previous day, so "is it still working?" is a line in a file rather than a log
archaeology exercise.

### Environment

| Variable | Default | Meaning |
|----------|---------|---------|
| `FIDERE_DAEMON` | on | `off` starts the server without the scheduler |
| `FIDERE_TASK_BUDGET` | `0.30` | Default budget when a workflow omits `budget` (USD) |
| `FIDERE_TASK_TIMEOUT` | `1200000` | Default run timeout in ms |
| `FIDERE_CATCH_UP_MS` | `21600000` | How late a missed task may be and still run |
| `FIDERE_TASK_MODEL` | settings.json default | `provider/model` for workflows that name none |
| `FIDERE_TASK_THINKING` | `low` | Thinking level for scheduled runs |
| `FIDERE_USD_CNY` | `7.2` | Rate used for `¥` budgets and the CNY column |

## Running on a Server

The daemon does not care whether a browser is open, so the usual split is: run
Fidere on the always-on machine, open the UI from a laptop when you want to look.
Four things need attention on a fresh server.

**1. Node and dependencies.** Node 22.19+, then `npm install --ignore-scripts`.
Nothing else is required — the pi CLI comes with the dependency.

**2. Credentials live outside the repo.** Copy the three files from your
development machine; `~/.pi/agent/auth.json` is the one that matters, plus
`models.json` and `settings.json` if you customised them.

```bash
scp ~/.pi/agent/{auth.json,models.json,settings.json} server:~/.pi/agent/
ssh server chmod 600 ~/.pi/agent/auth.json
```

**3. Timezone.** Schedules are wall-clock times in the machine's local zone. A
server installed with UTC will run `daily 08:00` at 16:00 Beijing time. The
daemon prints its clock at startup and warns when it is UTC; set `TZ` explicitly
rather than relying on the default:

```bash
TZ=Asia/Shanghai node server.js
```

**4. Supervision.** The state lives in `.fidere/` (gitignored), so a restart only
costs the task that was mid-flight — the next tick catches up from `lastDue`.
A minimal systemd unit:

```ini
[Unit]
Description=Fidere
After=network.target

[Service]
Type=simple
WorkingDirectory=/srv/fidere
Environment=TZ=Asia/Shanghai
Environment=FIDERE_SDK_UPDATE=off
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

`FIDERE_SDK_UPDATE=off` skips the npm version check that `npm start` performs;
update the dependency deliberately instead of on every restart.

The server still listens on `127.0.0.1`. Reach it through a TLS reverse proxy or
a private tunnel; do not bind `0.0.0.0` on a public host. `caffeinate` is macOS
only and is skipped on Linux.

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/login` | Exchange the access token for session + CSRF cookies (rate-limited) |
| POST | `/api/logout` | Clear both cookies |
| GET | `/api/auth` | Session probe used by the UI before its first data call |
| GET | `/api/health` | Health check |
| POST | `/api/restart` | Replace the server process with a detached copy (409 while a turn is generating); `fidere restart` calls this |
| GET | `/api/tasks` | Workflows, next run time, and today's summary |
| POST | `/api/tasks/:name/run` | Start a workflow now (returns 202) |
| GET | `/api/tasks/:name/runs` | Last 50 ledger records for one workflow |
| GET | `/api/prices` | Official price catalog status (last check, model count, errors) |
| GET | `/api/models` | Available models, grouped by provider, plus `defaultModel` |
| POST | `/api/models/default` | Save `{provider, modelId}` as the default for new sessions |
| GET | `/api/workspace` | `{cwd, name}` for the directory this server was launched in |
| GET | `/api/sessions` | List sessions across every project, most recent first; each row carries `cwd` and `cwdExists` |
| POST | `/api/sessions` | Create a session |
| GET | `/api/sessions/:id` | Session info, its own `cwd`, and messages (gzipped, `ETag`/304 revalidation; 304 skipped while streaming), plus `modelFallbackMessage` when the SDK had to swap the session's model |
| GET | `/api/commands?sessionId=:id` | Slash commands |
| POST | `/api/sessions/:id/prompt` | Send a prompt (SSE) |
| POST | `/api/sessions/:id/branch` | Branch from a historical user entry |
| POST | `/api/sessions/:id/compact` | Compact context |
| POST | `/api/sessions/:id/abort` | Abort the current run |
| PATCH | `/api/sessions/:id/title` | Set (or clear, `""`) the session name as a pi `session_info` entry |
| DELETE | `/api/sessions/:id` | Delete a session |

## Official Prices

Every model is priced by the **endpoint it is actually called through**, not by its provider name. `formatUsage` resolves the model's `baseUrl` from `ModelRuntime`, takes its hostname, and checks the cached price table for that hostname. This means two providers can share `api.deepseek.com` prices, while a provider routed to a proxy is priced from its own configured cost.

| Endpoint | Source | Notes |
|----------|--------|-------|
| `api.deepseek.com` | `https://api-docs.deepseek.com/zh-cn/quick_start/pricing` (zh locale) or `https://api-docs.deepseek.com/quick_start/pricing` | Parses the official table in CNY or USD depending on the process locale; override with `FIDERE_PRICE_CURRENCY=CNY|USD`. Peak/off-peak rates are selected from each message's UTC timestamp (peak: Mon-Fri 01:00-04:00 and 06:00-10:00; off-peak is half price). Chinese public holidays are not modelled and use the peak rate. |
| `openrouter.ai` | `https://openrouter.ai/api/v1/models` | Uses OpenRouter's own per-token pricing, i.e. what OpenRouter bills. |
| `open.bigmodel.cn` | `https://docs.bigmodel.cn/cn/guide/start/pricing.md` | CNY per million tokens. Input-length and output-length tiers are supported. Cache storage (元/百万 tokens/小时) is not modelled; cache-hit tokens use 缓存命中. |
| `api.anthropic.com` | `https://www.anthropic.com/pricing` | USD. Parses the server-rendered API price blocks, including Haiku 5.5's 100K-token tier; dated model ids fall back to their undated entry. |
| `router.huggingface.co` | `https://router.huggingface.co/v1/models` | USD per million tokens. Uses the first live provider in the router response; the router may actually route to a different provider with a different price. |
| `api.moonshot.cn` | `https://platform.kimi.com/docs/pricing/chat` | CNY. Parses the rendered pricing table; K3's 5-minute cache-write price is used, 1-hour writes are 2x input. |
| `dashscope.aliyuncs.com` | per-model docs page; falls back to `https://help.aliyun.com/zh/model-studio/model-pricing` | CNY, Beijing region. Model pages are read first; models that only link to the consolidated table use that table. Tiered Aliyun prices currently use the first/base tier. |
| any other host | `~/.pi/agent/models.json` / SDK | No vendor adapter: the configured `cost` for that endpoint/provider is used. This is the correct price for proxies and gateways. |

Remaining unpriced by design: `ark.cn-beijing.volces.com` (the configured `doubao-seed-1-6-*` models are not on the current official price page), `127.0.0.1` Ollama (local, no per-token price), `glm-4.5`/`glm-4.6` (not listed on the Zhipu page), and the few HuggingFace model ids that the Router API does not return.

- DeepSeek publishes identical rates in CNY and USD; the server uses the Chinese page for a `zh` locale (CNY) and the English page otherwise (USD). Set `FIDERE_PRICE_CURRENCY` to force one.
- Only endpoints with a vendor adapter are fetched. pi's catalog is not used to override prices, so a proxy endpoint never gets the public vendor price by accident.
- Checks start before the server accepts requests and never block startup. Each endpoint is persisted as soon as it succeeds, so one slow vendor does not delay the others.
- New prices replace matching models; a model missing from the latest vendor list keeps its previous official price. If the endpoint has no cache either, `models.json`/SDK prices apply.
- The cache is `~/.pi/agent/fidere-prices.json` (schema 3). Failed checks leave the cached prices untouched.
- Usage is re-priced when a message completes and when a session is reloaded, so history reflects current prices and each message's peak/off-peak period.
- Prices keep the vendor's currency end-to-end. The UI shows the original currency (USD for DeepSeek outside a zh locale, OpenRouter, Anthropic, HuggingFace; CNY for DeepSeek in a zh locale, GLM, Moonshot, Aliyun). The CNY figure in the tooltip for USD prices is a display-only estimate at a fixed 7.2 USD/CNY rate (override with `localStorage.setItem('fidere-usd-cny', '7.30')`).
- Set `FIDERE_PRICES=off` to disable vendor fetching and keep the prices shipped with the SDK/model config.
- Check the current state with `curl http://127.0.0.1:3000/api/prices`.

## Security Defaults

- The server binds `127.0.0.1` unless `HOST` is set.
- No wildcard CORS headers are sent; the UI and API are same-origin.
- Access control lives in `server.js`: `isAuthenticated()` accepts the `HttpOnly` session cookie (an HMAC of the access token) or an `Authorization: Bearer` header. Every non-GET API call additionally needs the double-submit CSRF token, because `SameSite` and `Origin` are browser behaviours rather than guarantees. The router gates `/api/*` before dispatch and before the static fallback, so a new route cannot accidentally ship unauthenticated. `/api/login`, `/api/logout` and `/api/auth` handle the handshake; `/api/auth` is the probe the UI uses before its first data call. Static files stay unauthenticated so the login overlay can render.
- The access token comes from `FIDERE_TOKEN` or `~/.pi/agent/fidere-token` (generated 0600 on first start). `FIDERE_COOKIE_SECURE=auto|on|off` controls the `Secure` flag; behind a TLS-terminating proxy the Node side sees http, so the default reads `X-Forwarded-Proto` — getting this wrong makes the browser silently drop the cookie and the login loop never ends. `FIDERE_AUTH=off` disables authentication, and `FIDERE_SESSION_MAX_AGE` sets the cookie lifetime in seconds.
- `HOST=0.0.0.0` starts a warning; only use it on a trusted network.

## Smoke Test

```bash
npm run smoke
```

The test starts a temporary stub server and headless Chrome. It covers:

- SSE parsing across split chunks
- Markdown HTML escaping and lists
- Table column alignment (see `npm run test:markdown` for the parser-level cases)
- Thinking/tool streaming follow
- Per-reply details toggle, auto-collapse and empty-step cleanup
- Read-history freeze and jump-to-latest
- Grouping, copy, timestamps and token usage
- Retry after HTTP rejection
- Mid-stream disconnect recovery
- Conversation ruler gaps, clicks and keyboard navigation
- Empty-session welcome restoration

It does not call a real model provider.

## Packaging checks

A checkout always contains every file, so nothing in the unit suite notices when
the published tarball is incomplete — that is how 1.2.0 and 1.2.1 shipped
without `show-images.js`. Two checks close that gap:

- `npm run test:package` (every CI run) takes the file list from
  `npm pack --dry-run --json`, then fails on a relative import that is not
  published, a path named in `files` that no longer exists, or a resource that
  is opened by a literal path (`.swift` sources, `templates/`, `public/`) but
  missing from the tarball. Add a new module and CI tells you to list it.
- `npm run test:install` (release gate, `publish.yml`) installs the packed
  tarball into an empty directory with `HOME` pointing at a temp dir, starts
  the server and requests `/api/version` and `/`. It catches what static checks
  cannot: devDependencies used at runtime, an `engines` floor that the runtime
  does not meet, and files npm drops for its own reasons.

Both run before any upload: `publish` depends on the `install-smoke` job.
If a run fails, the temp directory is kept and its path printed.

## Upgrading the pi SDK

`npm start` checks the npm registry and offers to install a newer pi SDK before the server starts. Interactive terminals get a `y/N` prompt; non-interactive starts only print the available version. Controls: `FIDERE_SDK_UPDATE=off` (skip), `auto` (update without asking), and `FIDERE_SDK_UPDATE_DEBUG=1` (show check errors). The wrapper is `scripts/start.mjs`; it starts the server only after the optional install finishes.

The server tolerates both API shapes:

- 0.x: `AuthStorage` + `ModelRegistry.create()`
- 1.x: `ModelRuntime.create()` + `new ModelRegistry(runtime)`

```bash
# Stop running servers first.
cp package-lock.json /tmp/fidere-package-lock-backup.json
cp -R ~/.pi/agent ~/.pi/agent.bak-$(date +%Y%m%d-%H%M%S)

npm install --ignore-scripts --no-audit --no-fund @earendil-works/pi-coding-agent@latest
node -p "require('./node_modules/@earendil-works/pi-coding-agent/package.json').version"
./node_modules/.bin/pi --version

npm start
```

Rollback:

```bash
npm install --ignore-scripts @earendil-works/pi-coding-agent@0.80.3
```

## License

MIT. See [LICENSE](LICENSE).
