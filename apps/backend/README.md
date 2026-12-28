# Xiangqi Solver — Backend

NestJS + TypeScript backend that turns a screenshot (or an explicit board) of a
Xiangqi (Chinese chess) position into an engine-recommended best move.

**Product flow:** screenshot → AI vision extracts board-state JSON (never a
move; the model returns a compact 10x9 `grid` string that the parser expands —
~75% fewer completion tokens than the legacy `pieces` array, which is still
accepted as a fallback) → validate + normalize → convert to FEN → Xiangqi
engine returns best move → human explanation. The `/board` endpoint skips
vision and runs the engine on a board you supply directly.

**Performance:** uploads are preprocessed server-side with sharp (EXIF
auto-rotate + downscale to the vision provider's pixel budget + JPEG re-encode)
before being base64'd into the AI call; real-engine searches run on a **warm
engine pool** of persistent Pikafish processes (NNUE + hash load once, not per
solve); and in-memory LRU caches short-circuit repeated vision extractions
(keyed by image hash) and engine searches (keyed by FEN + limits).

It runs with **zero configuration**: the default `AI_PROVIDER=mock` and
`ENGINE_PROVIDER=mock` are fully offline and deterministic, so no API keys or
binaries are required to develop or test.

---

## Quickstart

```bash
cd apps/backend
npm install
npm run start:dev      # http://0.0.0.0:3000/api  (Swagger at /api/docs)
```

No `.env` file is needed. To customize, copy `.env.example` to `.env`.

### Common scripts

| Script               | Purpose                           |
| -------------------- | --------------------------------- |
| `npm run build`      | Compile to `dist/` (strict `tsc`) |
| `npm start`          | Start (no watch)                  |
| `npm run start:dev`  | Start with watch                  |
| `npm run start:prod` | Run compiled `dist/main.js`       |
| `npm run lint`       | ESLint (flat config, must exit 0) |
| `npm run format`     | Prettier write                    |
| `npm test`           | Unit tests                        |
| `npm run test:cov`   | Unit tests with coverage          |
| `npm run test:e2e`   | Supertest end-to-end suite        |

### Docker

```bash
docker compose up --build      # backend on http://localhost:3000/api
```

---

## Environment

Every variable has a safe mock default (see `.env.example`).

| Variable                           | Default                        | Description                                                                 |
| ---------------------------------- | ------------------------------ | --------------------------------------------------------------------------- |
| `PORT`                             | `3000`                         | HTTP port (binds `0.0.0.0`)                                                 |
| `AI_PROVIDER`                      | `mock`                         | `gemini` \| `openai` \| `apikeyfun` \| `mock`                               |
| `ENGINE_PROVIDER`                  | `mock`                         | `pikafish` \| `mock`                                                        |
| `GEMINI_API_KEY`                   | _(empty)_                      | Required only when `AI_PROVIDER=gemini`                                     |
| `OPENAI_API_KEY`                   | _(empty)_                      | Required only when `AI_PROVIDER=openai`                                     |
| `OPENAI_MODEL`                     | `gpt-5.4`                      | OpenAI vision model                                                         |
| `GEMINI_MODEL`                     | `gemini-3.5-flash`             | Gemini vision model                                                         |
| `APIKEYFUN_API_KEY`                | _(empty)_                      | Required only when `AI_PROVIDER=apikeyfun`                                  |
| `APIKEYFUN_MODEL`                  | `gpt-5.5`                      | api.apikey.fun vision model                                                 |
| `LOCAL_CODEX_URL`                  | `https://codertapsu.ngrok.app` | Codex HTTP bridge base URL for allowlisted devices                          |
| `LOCAL_CODEX_TOKEN`                | _(empty)_                      | Optional bridge bearer token                                                |
| `LOCAL_CODEX_MODEL`                | _(empty)_                      | Model override; empty inherits the bridge default                           |
| `LOCAL_CODEX_REASONING_EFFORT`     | _(empty)_                      | Reasoning override; empty inherits the bridge default                       |
| `LOCAL_CODEX_TIMEOUT_MS`           | `620000`                       | Local Codex request deadline                                                |
| `AI_LOCAL_VISION_PROVIDER`         | `codex`                        | Which local bridge is tried first: `codex` \| `claude` \| `none`            |
| `AI_LOCAL_VISION_DEVICES`          | `allowlist`                    | Who tries it first: `allowlist` (devices in `local-codex-vision-devices.json`) \| `all` |
| `AI_LOCAL_VISION_MAX_CONCURRENT`   | `4`                            | Local reads in flight at once; past it, reads go to `AI_PROVIDER`           |
| `AI_LOCAL_VISION_HEDGE_MS`         | `0`                            | Wait this long for the local bridge, then ask `AI_PROVIDER` too and use the first board; `0` = off (see below) |
| `LOCAL_CLAUDE_URL`                 | `http://127.0.0.1:5612`        | Mother Claude HTTP API server; its Claude API (`/v1/messages`) serves the local reads |
| `LOCAL_CLAUDE_TOKEN`               | _(empty)_                      | Bearer token: the server's key (or a Mother Claude token); needed through a tunnel |
| `LOCAL_CLAUDE_MODEL`               | _(empty)_                      | Model or alias (`opus`, `sonnet`, `haiku`); empty uses the server's default model |
| `LOCAL_CLAUDE_EFFORT`              | _(empty)_                      | `output_config.effort`; empty leaves it out                                 |
| `LOCAL_CLAUDE_SPEED`               | _(empty)_                      | `fast` sends `speed: "fast"` (fast output, billed beyond the plan); empty leaves it out |
| `LOCAL_CLAUDE_MAX_TOKENS`          | `16384`                        | `max_tokens` of each read (thinking counts too)                             |
| `LOCAL_CLAUDE_CLIENT_ID`           | `xiangqi-solver/{deviceId}/{date}` | `X-Client-Id` template: each read's folder in Mother Claude (see below)     |
| `LOCAL_CLAUDE_TIME_ZONE`           | _(empty)_                      | IANA zone of `{date}`; empty = the backend's own                            |
| `LOCAL_CLAUDE_READS_PER_CONVERSATION` | `20`                        | Reads a device's conversation takes before a fresh one, prepared in the background, takes over; `0` = no limit |
| `LOCAL_CLAUDE_FRESH_AFTER_IDLE_MINUTES` | `30`                      | Minutes without a read after which a device's conversation is deleted, with its screenshots, and its next read starts a fresh one; `0` = never |
| `LOCAL_CLAUDE_TIMEOUT_MS`          | `180000`                       | Local Claude request deadline (non-streaming requests cap it at 40 s)       |
| `VISION_PREPROCESS`                | `true`                         | sharp preprocessing (EXIF rotate + downscale + JPEG) before the vision call |
| `VISION_IMAGE_SHORT_SIDE`          | `768`                          | Downscale budget: shortest side (px)                                        |
| `VISION_IMAGE_LONG_SIDE`           | `2048`                         | Downscale budget: longest side (px)                                         |
| `PIKAFISH_BINARY_PATH`             | _(empty)_                      | Path to the Pikafish UCI binary                                             |
| `PIKAFISH_NNUE_PATH`               | _(empty)_                      | Path to `pikafish.nnue` (empty = next to the binary)                        |
| `ENGINE_UCI_VARIANT`               | _(empty)_                      | `UCI_Variant`; empty for Pikafish, `xiangqi` for Fairy-Stockfish            |
| `ENGINE_DEFAULT_DEPTH`             | `12`                           | Default search depth (1..30)                                                |
| `ENGINE_DEFAULT_MOVE_TIME_MS`      | `1000`                         | Default move time ms (50..60000)                                            |
| `ENGINE_THREADS`                   | `1`                            | UCI `Threads` per engine process                                            |
| `ENGINE_HASH_MB`                   | `128`                          | UCI `Hash` (MB) per engine process                                          |
| `ENGINE_MULTIPV`                   | `1`                            | Top-N ranked candidate moves                                                |
| `ENGINE_MOVE_OVERHEAD_MS`          | `10`                           | UCI `Move Overhead`                                                         |
| `ENGINE_POOL_SIZE`                 | `2`                            | Warm engine pool size = hard cap on concurrent searches                     |
| `MAX_UPLOAD_BYTES`                 | `8388608`                      | Max screenshot size (8 MB)                                                  |
| `TRUST_PROXY`                      | _(empty)_                      | Express `trust proxy`; set `loopback` behind the bundled Caddy, else both IP caps see only the proxy |
| `RATE_LIMIT_TTL`                   | `60`                           | Global per-IP throttle window (seconds)                                     |
| `RATE_LIMIT_LIMIT`                 | `30`                           | Max requests per window                                                     |
| `RATE_LIMIT_DEVICE_WINDOW_SECONDS` | `86400`                        | Per-device window for the analysis endpoints (`x-device-id` header)         |
| `RATE_LIMIT_DEVICE_LIMIT`          | `100`                          | Max analysis requests per device per window                                 |
| `RATE_LIMIT_IP_LIMIT`              | `0`                            | Max analysis requests per source IP per window (always counted); `0` = 5x the device cap |
| `HINTS_DATA_DIR`                   | `./data`                       | Runtime ledgers, device allowlists and the usage counts (`usage.json`)      |
| `LOGS_DIR`                         | `./logs`                       | Date-grouped error/failure logs                                             |
| `LOGS_KEEP_DAYS`                   | `14`                           | Days those logs are kept; `0` = for ever                                    |

### Device-gated local vision

Screenshot and extraction requests whose `x-device-id` is listed in
`<HINTS_DATA_DIR>/local-codex-vision-devices.json` try a **local bridge** first,
and with `AI_LOCAL_VISION_DEVICES=all` every request does (see
[Serving every device](#serving-every-device)). The rest continue through the
normal `AI_PROVIDER` selection. If the local bridge is offline, times out,
returns an error, or returns a response that cannot be parsed as a board, the
request automatically falls back to that normal provider (currently `apikeyfun`
in production). For an allowlisted device the result carries a warning saying
so; everyone else just gets the board.

The allowlist is the whole gate, so the app needs no special build: every
version already sends `x-device-id`. The file is re-read when it changes (no
restart), and `data/` is not part of the release rsync, so create it on each
server by hand. A device ID is not a secret — it travels in a request header,
and Settings can show it when the remote `ui.deviceId` flag is on — so list only
your own devices.

#### Serving every device

`AI_LOCAL_VISION_DEVICES=all` sends every device's reads to the bridge first,
not only the allowlisted ones. The bridge is then one computer serving all
users, so `LocalVisionGate` decides per read whether to try it at all:

- **Paused after a failure.** When a read fails because of the bridge (offline
  tunnel, refused key, signed out, a usage limit, a tunnel's error page), reads
  go straight to `AI_PROVIDER` for 60 s, then **one** read tries the bridge
  again while the others keep going to the cloud. Timeouts, and a turn's own
  `400` (no `error.code`), pause it only three in a row: one slow read is
  usually a cold start (a device's first read of the day starts a Claude Code
  process, which can take longer than the 40 s the JSON endpoints allow), and
  one refused request usually one image the API can't process, while several
  in a row mean the bridge can't keep up or every read fails the same way. An
  answer resumes the bridge; another failure pauses it for twice as long, up to
  5 minutes. So a bridge that is switched off costs one quick failed attempt
  per pause, not one per user, and a bridge that comes back is used again
  within minutes. A failure that is about the read rather than the bridge (an
  answer that is not a board, a refusal, a cut-short answer, a read waiting
  behind the same device's previous one, a device's conversation still busy)
  doesn't count: the bridge answered.
- **Capped.** At most `AI_LOCAL_VISION_MAX_CONCURRENT` reads (default 4) are on
  the bridge at once. A read past the cap goes to `AI_PROVIDER` at once instead
  of queueing. Each read in flight holds a Claude Code process on the bridge's
  computer, and all of them spend the same Claude plan. Mother Claude's own
  limit of 8 open conversations is a soft one: it opens more rather than
  refusing a read.

The pause is kept in memory: a restart assumes the bridge is up. Allowlisted
devices are still told, in a warning, when their read skipped the bridge or fell
back. With the default `allowlist`, the gate applies to the allowlisted devices'
reads in the same way.

#### The hedge: a slow local read gets a second reader

Most local reads answer in a few seconds, but a hard screenshot (an angled
photo of a real board, a cropped board, pieces under a popup) can keep the
model thinking for a minute or more. With `AI_LOCAL_VISION_HEDGE_MS` set, a read
that has not answered by then **also** goes to `AI_PROVIDER`, and the first
usable board either one returns is the answer (`vision.provider` names it); a quick
"no board here" from one of them waits for the other's. So the user waits about
the delay plus one cloud read at worst, instead of the whole local read.
Production uses 10 s (docs/OPERATIONS.md §9).

- **Neither read is cancelled.** The local read finishes in the background:
  its device's conversation stays whole (the next read is a quick follow-up
  rather than a fresh start), and `LocalVisionGate` still hears how it went, so
  a bridge that fails or keeps timing out is paused as before. The cloud read
  is shared with any identical request in flight and its board is cached, so
  it is left to finish too.
- **Cost:** one extra cloud read for each read that goes past the delay. A
  local read slower than the delay holds its slot under
  `AI_LOCAL_VISION_MAX_CONCURRENT` until it ends.
- **Failures:** if the local read fails after the cloud read started, the
  running cloud read is the fallback (the cloud is not asked twice). If the cloud
  read fails first, the local read can still answer. If both fail, the cloud
  provider's error is returned, as without the hedge.
- **Logs** (`AiService`): `Local Claude has not answered after 10 s; asking
  apikeyfun too.`, then `Hedge: apikeyfun answered first, after 17.3 s; …` or
  `Hedge: Local Claude answered first, after 14.0 s.` An allowlisted device's
  board carries a warning when the cloud read won.

#### Slow local reads and the app's 60-second limit

The app gives up when no byte arrives for 60 s. The streaming endpoint
(`/screenshot/stream`, used by default) sends a `{"stage":"waiting"}` line every
15 s while the bridge works, so a local read may take the bridge's full
`LOCAL_CLAUDE_TIMEOUT_MS` / `LOCAL_CODEX_TIMEOUT_MS`. The JSON endpoints
(`/extract`, used with the on-device engine, and `/screenshot`) can't send
anything early, so they cap the local attempt at 40 s and leave the cloud
fallback time to answer.

#### Choosing the bridge — exactly one, never both

There are two local bridges, and `AI_LOCAL_VISION_PROVIDER` selects **at most
one** of them:

| Value    | Provider                    | Talks to                                     |
| -------- | --------------------------- | -------------------------------------------- |
| `codex`  | `LocalCodexVisionProvider`  | Codex HTTP bridge (`LOCAL_CODEX_URL`)        |
| `claude` | `LocalClaudeVisionProvider` | Mother Claude's Claude API (`LOCAL_CLAUDE_URL`) |
| `none`   | —                           | Nothing; every device uses `AI_PROVIDER`     |

This is one setting rather than two enable flags on purpose. Both bridges drive
a coding agent on the operator's own machine, and they share one device
allowlist and one fallback path — running them together would mean two competing
reads of the same screenshot with no rule for choosing between them. A single
slot makes "both at once" a state the service cannot be configured into, rather
than one it has to detect and reject.

Switching is a restart with a different value. The device allowlist, the
fallback behaviour and the response envelope are identical either way; only
`vision.provider` in the response changes (`local-codex` vs `local-claude`).

#### Local Claude specifics

`LocalClaudeVisionProvider` calls Mother Claude's **Claude API**:
`POST {LOCAL_CLAUDE_URL}/v1/messages`, with the same requests and answers as
`api.anthropic.com`. Claude Code answers in a bare session: the request's own
system prompt (the board-extraction prompt), no Claude Code tools, and no
`CLAUDE.md`, settings, hooks or MCP servers.

Set Mother Claude up on its **HTTP API** page:

| Setting                | Value                                                        |
| ---------------------- | ------------------------------------------------------------ |
| Version                | **0.16.3 or later** (nested client folders); 0.20.2 for fast output and an always-ready process |
| Tell clients apart by  | **X-Client-Id header**                                       |
| Clients' folder        | `/Users/marcus/development/mother-claude-api`                |
| Then                   | start the server (optionally **Start when Mother Claude opens**) |

**Grouping is `LOCAL_CLAUDE_CLIENT_ID`.** Every read sends `X-Client-Id`, filled
in from this template, and Mother Claude takes it as the read's folder inside the
Clients' folder. The default, `xiangqi-solver/{deviceId}/{date}`, files a read
under `/Users/marcus/development/mother-claude-api/xiangqi-solver/<deviceId>/<YYYY-MM-DD>`.

| Placeholder  | Becomes                                                                   |
| ------------ | ------------------------------------------------------------------------- |
| `{deviceId}` | The request's `x-device-id` as one folder name; `anonymous` without one   |
| `{date}`     | The date, `YYYY-MM-DD`, in `LOCAL_CLAUDE_TIME_ZONE` (empty: the backend's own) |
| `{ip}`       | The end user's address (`req.ip`: set `TRUST_PROXY` behind a proxy); `unknown` without one |

A value becomes a folder name the way Mother Claude names folders: lower case,
with anything but letters, digits, `.`, `-` and `_` turned into `-`, so the `/`
in a base64 device ID never adds a folder. Around the placeholders, a template
may use letters, digits, `.`, `-`, `_` and `/`, up to 6 folders deep; any other
template stops the backend at boot.

**A device's reads go on in one conversation, to be fast.** Every answer names its
conversation (`x-conversation-id`), and the device's next read names it again, with
only its new image. The first read of a folder names none, and Mother Claude starts
one. Each board is read on its own, but a read right after one of the same game thinks
for a fraction as long: Claude has the position a move or two earlier, and its own
reading of it, in view. (Tested on real boards on 2026-12-23. A board from earlier in
the session, a worked example, or the last board handed over as text did not help; see
[`docs/OPERATIONS.md`](../../docs/OPERATIONS.md) §10.) So the conversation is kept short
and recent:

- **Full.** Once it holds `LOCAL_CLAUDE_READS_PER_CONVERSATION` reads (default 20), the
  backend prepares the next one in the background: it reads the device's last board
  again in a new conversation, and the device's next read goes on there, with the
  position before it already in view. No read waits for it: until it is ready, reads go
  on in the full one. A warm-up that fails is tried again after the next read. The full
  conversation is then forgotten. Each warm-up is a second reading of a board the user
  already has, so the log warns when the two differ (`read one board two ways`).
- **Idle.** After `LOCAL_CLAUDE_FRESH_AFTER_IDLE_MINUTES` without a read (default 30),
  the conversation is deleted, with the screenshots in it, and the next read starts
  fresh. Going back to an old conversation loads its whole history
  first, and past an hour caches it again too: on 2026-12-22 such a read took 9.4 s and
  cost about $0.63, against 2–3 s and under $0.08 for a fresh one. Keep this at or below
  Mother Claude's idle time for `xiangqi-solver/` (30 minutes), after which a
  conversation's process closes anyway.
- **Restarted.** Which conversation is a device's is kept in memory: after a restart,
  each device starts fresh once. A backend that is stopped or restarted (SIGINT or
  SIGTERM) deletes the conversations it had first.

With the default template, the HTTP API page lists each device's day as a client.

**The grouping is checked, not assumed.** It holds only while the server tells
clients apart by the X-Client-Id header, and a server started with other settings gives
no error: all reads land in one folder. Boards still don't mix (each read names its own
device's conversation), but the reads lose what Mother Claude keeps for the folders
under `xiangqi-solver/` (a Claude Code process always ready, which makes first reads
quick, and a longer idle time), and the folders no longer show which devices used the
server. So `LocalClaudeGroupingCheck` lists the conversations of
`xiangqi-solver/grouping-check`, a folder no read goes to (`GET
/v1/conversations?limit=1`, no model usage). It runs at startup, again after
the first answered read, and then at most once an hour after an answered read.
That folder lists nothing while folders are kept apart. A listed conversation
logs a warning (`does NOT keep reads apart by device`), and so does a check that
can't be made (a wrong key, the server unreachable). An empty shared folder
looks like a kept-apart one, which is why the check after the first answered
read is the one that proves it.

Each answered read logs `Local Claude request completed` with its conversation
and its time (`elapsedMs`, from the request to the parsed board). From Mother
Claude versions that send one, it also logs the answer's `Server-Timing` header:
Mother Claude's own time, the queue, opening Claude Code, its start, time to
first token, generation and the total.

Running this in production is covered in
[`docs/OPERATIONS.md`](../../docs/OPERATIONS.md): the health checks, the log lines and
what they mean, the read watcher (`scripts/ops/watch-local-claude.py`), read summaries
(`scripts/ops/local-claude-reads.py`), and switching the Claude API and back
(`scripts/ops/switch-local-claude.py`).

- A folder's reads run one at a time, so a device never collides with itself on
  its own conversation. A read waiting behind a slow one gives up at its own
  deadline, in time for the cloud fallback.
- A device's conversation that is busy with a request this backend did not queue
  (`409`) is not expected, since a conversation with an unanswered turn is never gone
  on in. That read goes to the cloud provider without pausing the bridge, and the
  folder's next read starts fresh.
- A read without a device ID goes to `…/anonymous/…` in a conversation of its own:
  strangers are never merged. The app sends one; with `AI_LOCAL_VISION_DEVICES=all`, a
  request without one (an app too old to send it) gets here too.
- A read on an override model is a one-off conversation too: it is a second
  opinion on the same image (the accuracy cascade's re-read), which must not see
  the first read's answer. The cascade does not run on local bridges today.
- Both one-offs are forgotten as soon as they are answered, so their process closes.
- **Unanswered reads.** Mother Claude keeps a turn that failed in its conversation
  without taking it back, so the next read there would see that board, unanswered (and
  an image the API can't process would fail every later read there). So after a read
  that timed out or failed with an error that has no `error.code` (a turn's own error,
  whatever its status: `400`, `401`, `402`, `429` at the plan's limit, `5xx`), the folder
  leaves that conversation: its next read starts fresh, or goes on in the one prepared.
  Mother Claude's own refusals carry an `error.code` (`api_key_required`,
  `bridge_not_started`, its failed-auth block's `rate_limited`, …) and come before any
  turn, so the conversation goes on, as it does after a complete answer that is not a
  board and a request that never reached Mother Claude.
- **Forgetting** is `DELETE /v1/conversations/{id}`, in the background. The conversation's
  process closes, its record goes, and since the server's version of 2026-12-24 its
  transcript and every copy of the user's screenshots in it are deleted for good, within
  seconds. (Older versions keep the transcript on Mother Claude's computer.) One still ending a turn
  (`409`), a `5xx` and a server that can't be reached are tried again for a minute. After
  that it is logged, and the conversation closes when it is idle. Through a tunnel it needs
  `LOCAL_CLAUDE_TOKEN`, whatever the server's Access says.
- The fixed prompt is the system prompt and stays byte-identical, since a ready process
  only serves the settings it started with. It tells Claude how much to think: most
  screenshots are clear app boards, to be written down at once. Each read's message
  carries the image, an instruction to read only that image (earlier boards are
  history), and what varies per read (`prompts/per-read.prompt.ts`, shared by every
  provider): the side hint, and the language of the `warnings`, which the app shows as
  they are. English needs no line.

**Never retried.** A read is a turn, and a turn is never sent twice: a
connection failure can leave one running even when the backend never saw its
answer. The one exception ran no turn: a conversation Mother Claude no longer has
(`404 not_found_error`, deleted on its page, say), after which the read starts a
fresh one.

**Errors.** Mother Claude answers in the Claude API's error envelope, with its
own `error.code`. Not started (`bridge_not_started`), Claude signed out
(`claude_login_required`), the runtime down (`runtime_unavailable`) or a missing
or wrong key (`api_key_required`, `invalid_api_key`,
`tunneled_request_requires_token`) are reported as `VISION_UNAVAILABLE`, an
operator problem, rather than as a model failure. An answer cut short
(`stop_reason: "max_tokens"`) is `VISION_OUTPUT_TRUNCATED` (raise
`LOCAL_CLAUDE_MAX_TOKENS`), and a refusal is `VISION_API_ERROR`. Every failure
falls back to `AI_PROVIDER`, and one caused by the bridge rather than the read
can pause it (see [Serving every device](#serving-every-device)).
`LOCAL_CLAUDE_TIMEOUT_MS` is the backstop and defaults to three minutes, far
shorter than the Codex deadline, because a vision turn should take seconds and
failing fast is what lets the cloud fallback answer while the user is still
waiting.

**Access.** From the computer running Mother Claude, the loopback port needs
nothing unless the server was started with a key. Through a tunnel such as
ngrok, a server whose Access is **This computer** answers only requests that
carry its key (`401 tunneled_request_requires_token` otherwise): give the server
a key and put it in `LOCAL_CLAUDE_TOKEN`, which is sent as
`Authorization: Bearer`. `LOCAL_CLAUDE_URL` defaults to the loopback port, so a
backend running anywhere else needs the tunnel's URL here.

The allowlist is a JSON object whose keys are exact device IDs; values are
ignored and may be notes. Keys starting with `_` are comments:

```json
{
  "_comment": "Devices allowed to use Local Codex vision",
  "device-id-from-the-app": "test phone"
}
```

The file is reloaded when its modification time changes. Missing, malformed, or
unreadable files produce an empty allowlist, so requests safely use the existing
provider. `data/` is runtime state: it is gitignored and excluded from release
synchronization. Create or copy this file separately on each deployed server and
keep the deployment directory persistent.

For ngrok, copy the public HTTPS origin exactly as shown by ngrok. It normally
uses public port 443, so do not append the bridge's local port (`5611` for
Codex, `5612` for Claude). Verify connectivity from the deployed backend host
before testing an image:

```bash
curl -v "$LOCAL_CODEX_URL/health"
# Lists the models the Claude API offers. With a key, also send
# -H "Authorization: Bearer $LOCAL_CLAUDE_TOKEN".
curl -sS "$LOCAL_CLAUDE_URL/v1/models" -H 'anthropic-version: 2023-06-01'
```

Each local-bridge attempt writes safe request metadata to the Nest console. A
failure includes the endpoint, elapsed time, HTTP status or bridge error, and
the nested Node/Undici cause (for example `ENOTFOUND`, `ECONNREFUSED`, a TLS
error, or `UND_ERR_CONNECT_TIMEOUT`). Bearer tokens, image data, device IDs and
user addresses are never included, nor Local Claude's folders, which hold them.
The same structured failure is appended to
`<LOGS_DIR>/<YYYY-MM-DD>.log` (UTC), which can be watched with:

```bash
tail -f "${LOGS_DIR:-./logs}/$(date -u +%F).log"
```

Remote config / feature flags served by `GET /api/config` (so the mobile app is
tunable without a release) live in their own groups — `FEATURE_*` (ads + optional
UI sections), `HINTS_FREE_ON_INSTALL` / `HINTS_OWN_KEY_DIVISOR` (hint economy; the
numbers set in the admin screen win, for `POST /api/hints/claim` too),
`ONDEVICE_*` (on-device engine + NNUE net download), `STORED_SCREENSHOTS_MAX`,
`APP_ICON_VARIANT`, and `ADMIN_SECRET` (admin write API; empty = disabled).
See `.env.example` for the full, documented list.

---

## Mock mode

With the defaults, the backend is fully self-contained:

- **MockVisionProvider** always "detects" the standard 32-piece start position.
- **MockEngineService** returns a deterministic opening move
  (`b2e2` for Red, `b7e7` for Black, score `+0.30`).

This makes the whole pipeline testable and demoable offline.

---

## API

All routes are prefixed with `/api`. Every response except `/api/health` and
the NDJSON `/api/analysis/screenshot/stream` is wrapped in a success envelope;
errors use an error envelope.

```jsonc
// success
{ "success": true, "data": <payload> }
// error
{ "success": false, "error": { "code": "BAD_REQUEST", "message": "...", "details": [...] } }
```

### `GET /api/health` (not wrapped)

```json
{ "status": "ok", "timestamp": "2026-06-04T00:00:00.000Z", "uptimeSeconds": 12, "version": "0.1.0" }
```

### `POST /api/analysis/screenshot` (multipart/form-data)

Fields: `screenshot` (image file, required, png/jpeg/webp, ≤ 8 MB),
`provider?`, `sideToMove?`, `engineProvider?`, `engineDepth?` (1..30),
`engineMoveTimeMs?` (50..60000), `engineThreads?` (1..8), `engineHashMb?`
(1..1024), `engineMultiPv?` (1..10), `language?`.
Returns `AnalysisResult`. Omitting `provider` uses the server's `AI_PROVIDER`
default, so the operator can switch cloud vision fleet-wide.

### `POST /api/analysis/screenshot/stream` (multipart/form-data → NDJSON)

Same fields and work as `/screenshot`, but **progressive**: the response is
`application/x-ndjson` (not enveloped) — one JSON object per line as each
stage completes, so a client can render the recognized board while the engine
is still searching.

```jsonc
{"stage":"received"}                                  // upload accepted
{"stage":"board","board":{"sideToMove":"red","fen":"...","pieces":[...],"confidence":0.9,"warnings":[]}}
{"stage":"done","data":<AnalysisResult>}              // or, on failure mid-stream:
{"stage":"error","error":{"code":"...","message":"..."}}
```

Validation errors before the first byte (missing/invalid file) still get the
standard error envelope with a real HTTP status.

### `POST /api/analysis/extract` (multipart/form-data)

Vision-only: recognizes the board and returns it **without** running the
engine, for clients that compute the move themselves (e.g. the app's on-device
engine) while keeping the AI key server-side.

### `POST /api/analysis/board` (application/json)

```jsonc
{
  "sideToMove": "red",
  "pieces": [
    { "color": "red", "type": "king", "file": 4, "rank": 0 },
    { "color": "black", "type": "king", "file": 4, "rank": 9 },
  ],
  "engineDepth": 12, // optional
}
```

Returns `AnalysisResult` (vision is bypassed).

### `AnalysisResult` shape

```jsonc
{
  "analysisId": "<uuid v4>",
  "board": {
    "sideToMove": "red",
    "fen": "rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1",
    "pieces": [{ "type": "rook", "color": "black", "position": { "file": 0, "rank": 9 } }],
    "confidence": 0.9,
  },
  "bestMove": {
    "from": { "file": 1, "rank": 2 },
    "to": { "file": 4, "rank": 2 },
    "uci": "b2e2",
    "human": "B3 to E3",
    "score": "+0.30",
    "depth": 12,
  },
  "explanation": "For Red to move, the mock engine recommends B3 to E3 ...",
  "warnings": [],
  "engine": { "provider": "mock", "ok": true },
  "vision": { "provider": "mock", "ok": true },
}
```

The backend also serves `GET /api/config` (remote config / feature flags for
the app), `POST /api/hints/claim` (install grant), `GET /api/hints/grant` and
`POST /api/hints/grant/ack` (a grant saved for the installed app), `GET /api/engine/net`
(on-device NNUE net download), and `/api/admin/*` (admin API, gated by
`ADMIN_SECRET`).

---

## Coordinate, FEN & UCI spec

- **file** 0..8 (0 = Red far-left), **rank** 0..9 (0 = Red home, 9 = Black home).
- file → column letter: `0→a … 8→i`.
- **UCI** = `fromCol+fromRank+toCol+toRank`, e.g. `{file:1,rank:2}→{file:1,rank:7}` = `b2b7`.
- **Human** = `UPPER(col)+(rank+1)`, e.g. `B3 to B8`.
- **FEN letters:** King `K`, Advisor `A`, Elephant `B`, Horse `N`, Rook `R`,
  Cannon `C`, Pawn `P`. Uppercase = Red, lowercase = Black. Placement is written
  rank 9 first (Black home, top) down to rank 0, ranks joined by `/`, empty runs
  collapsed into digits. Full FEN = `<placement> <side> - - 0 1` (`w` = Red).
- Canonical start FEN:
  `rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1`.

---

## Pikafish notes

`ENGINE_PROVIDER=pikafish` runs the Pikafish UCI binary at
`PIKAFISH_BINARY_PATH` in a **warm engine pool**: up to `ENGINE_POOL_SIZE`
(default 2) persistent processes are kept alive between requests, so the UCI
handshake + NNUE + hash load happen once per process instead of per solve.
The pool size is also the hard cap on **concurrent** searches — extra requests
wait in a bounded FIFO queue (more than 32 waiting → `ENGINE_BUSY`), and idle
engines shut down after 5 minutes to release memory. Processes are spawned
with a **spawn args array (never a shell string)**, so there is no
command-injection surface, and a hard timeout kills a hung child (SIGTERM,
then SIGKILL).

When both depth and move time are set, the search is sent as
`go depth D movetime M` — the engine stops at whichever bound it reaches
first. Measured over real HTTP on an M-series dev Mac: cold first solve
240 ms, warm solve 28 ms, cached repeat 2 ms, depth-16 warm 208 ms.

The board orientation encoded in the FEN (which home rank is written first,
which side is file 0) has been **validated against the real Pikafish binary**
(known FENs fed to a live process, output compared to a trusted reference).

If the binary path is empty or missing, the engine fails with a clear
`SERVICE_UNAVAILABLE` error recommending `ENGINE_PROVIDER=mock`.

---

## Security & privacy

- Uploads are validated for **mime type** (png/jpeg/webp) and **size** (≤ 8 MB);
  violations return `400`.
- Screenshots are processed **in memory and never persisted** by default; raw
  image bytes are never logged.
- Caches are **in-memory LRU only**: vision extractions are keyed by
  `(provider | sideHint | sha256 of the original upload)` and cached only when
  usable (board detected + both generals present); engine results are keyed by
  `(provider | fen | limits)` with the raw UCI transcript stripped.
- Global **rate limiting** (Throttler) and per-request **timeouts** on outbound
  AI/engine calls.
- Config is read from env with safe mock defaults — **no hardcoded secrets**.
