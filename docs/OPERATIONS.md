# Operations — the production backend and its Claude API

How production reads boards, how to tell that it's healthy, where the logs are, how to
watch it, and how to switch the Claude API it uses (and switch back). Commands run from
the repo root on a Mac that can `ssh root@103.157.205.175`, unless marked _on the
server_.

> **Companion docs:** [`apps/backend/README.md`](../apps/backend/README.md) →
> *Local Claude specifics* (how reads are grouped, rotated and retried, and what each
> error means) and [PUBLISHING.md §7](PUBLISHING.md#7-backend-deployment--environment)
> (deploying the backend).

---

## 1. The setup at a glance

Since **2026-12-14 19:41:44 UTC**, production reads boards with a Claude API that runs on
the backend's own server. Before that, the same API ran on the operator's Windows PC
behind an ngrok tunnel. That one was stopped on 2026-12-16 and the PC turned off, so when
the server's API can't answer, only the cloud provider does (§5).

```
app ──HTTP──▶ backend (PM2 "xiangqi-backend", public port 3000)
                 │  POST http://127.0.0.1:5612/v1/messages
                 │  X-Client-Id: xiangqi-solver/<device>/<date>, x-conversation-id: <the device's>
                 ▼
              Claude API (Mother Claude's HTTP API server, Docker "mc-api-test")
                 │  any failure, a pause, or more than 4 reads at once
                 ▼
              cloud provider (AI_PROVIDER), so users still get a board
```

| Piece | Where | Notes |
| --- | --- | --- |
| Backend | `/opt/xiangqi-solver/apps/backend`, PM2 app `xiangqi-backend` | Node via nvm: non-interactive SSH needs `export NVM_DIR=/root/.nvm; . "$NVM_DIR/nvm.sh"` before `pm2` or `node`. The server clock is UTC. |
| Claude API | Docker container `mc-api-test` (image `mother-claude-server:<commit>`), host network | Listens **only on 127.0.0.1**: `:5612` is the API, `:6725` Mother Claude's own app. It needs a key, kept root-only in `/root/mc-api-test/api-key`. It is capped at 1 GiB of memory with no swap, 1 CPU (low CPU priority, shares 256) and 1,024 processes. Its restart policy is `unless-stopped`, so it comes back by itself after a crash or reboot. |
| Fallback | `AI_PROVIDER` | Takes every read the Claude API fails, can't take, or is paused for (README → *Serving every device*). |

**Who changes what.** The backend, its `.env` and this repo's scripts are this project's.
The container's image, its Claude sign-in, its restarts and an optional sign-in time limit
belong to **Mother Claude**: make those changes from the Mother Claude project. Other apps
share this server under PM2 and Docker. Touch only `xiangqi-backend`: never restart,
stop or reconfigure anything else.

**The settings that matter** (server `.env`; see `apps/backend/.env.example` for all of
them):

| Variable | Production value |
| --- | --- |
| `AI_LOCAL_VISION_PROVIDER` | `claude` |
| `AI_LOCAL_VISION_DEVICES` | `all`: every device tries the Claude API first |
| `AI_LOCAL_VISION_MAX_CONCURRENT` | `4`: a fifth read at once goes straight to the cloud |
| `AI_LOCAL_VISION_HEDGE_MS` | `10000`: a read the API hasn't answered in 10 s also goes to the cloud, and the first board wins (§9) |
| `LOCAL_CLAUDE_URL` | `http://127.0.0.1:5612` |
| `LOCAL_CLAUDE_TOKEN` | the key in `/root/mc-api-test/api-key` (compare by fingerprint, §5) |
| `LOCAL_CLAUDE_READS_PER_CONVERSATION` | `20`: then a fresh conversation takes over, prepared in the background with the device's last board (§10) |
| `LOCAL_CLAUDE_FRESH_AFTER_IDLE_MINUTES` | `30` (the default, not in `.env`): after 30 minutes without a read, a device's conversation is deleted with its screenshots, and its next read starts fresh (§10) |
| `LOCAL_CLAUDE_TIMEOUT_MS` | `180000` (the JSON endpoints cap a read at 40 s) |
| `LOCAL_CLAUDE_MODEL` / `_EFFORT` / `_MAX_TOKENS` | `claude-opus-5-5` (`opus[1m]` until 2026-12-22, §9) / `medium` (`high` until 2026-12-20, §9) / `16384` |
| `LOCAL_CLAUDE_SPEED` | `fast` since 2026-12-20 14:46 UTC: Opus's fast output, paid from the Claude account's usage credits (§9) |

---

## 2. Is it healthy?

One look at everything the watcher (§4) checks, printed, changing nothing:

```sh
python3 -I apps/backend/scripts/ops/watch-local-claude.py --once
#   HOST health=200 avail=1890MB swap=708MB load=0.39 container='true false 0' claude='ready (6 d 22 h left)'
```

The same by hand, _on the server_:

```sh
ssh root@103.157.205.175
curl -s -o /dev/null -w '%{http_code} in %{time_total}s\n' http://127.0.0.1:3000/api/health
docker exec mc-api-test mother-claude-server status   # never prints a secret
docker exec mc-api-test mother-claude-server status --check >/dev/null; echo "exit $?"   # 0 = ready
docker stats --no-stream mc-api-test
free -m
```

**Healthy looks like this:**

- **Health:** `200` in a few milliseconds.
- **Status:** shows `Claude Code: signed in` and `running on 127.0.0.1:5612, a key is set,
  clients grouped by: header`. Under *Claude sign-in* it shows how long the current sign-in
  lasts, when it knows (`no time recorded` otherwise; reads work regardless). Since Mother
  Claude 0.20.0 it also shows when Claude Code's own sign-in ends; the server signs out at
  the earlier of the two.
- **`status --check`:** exits 0. It exits 1 and names the problem on stderr (`not ready: …`)
  when Claude Code is signed out or its sign-in's time has ended, when a turn couldn't sign
  in (until a new `login` or a turn that works), when Claude refused the last turn (§3.4),
  or when the API is down or has no key. It costs no plan usage.
- **The container:** well under its 1 GiB, about 67 MiB idle and about 130 MiB with a
  conversation open, and `true false 0` in the watcher's `HOST` line (running, not
  restarting, no restarts).
- **Memory:** about 1.9–2.0 GB available.

**Which API the backend uses right now**, with the token checked against the key file
(fingerprints only):

```sh
ssh root@103.157.205.175 'python3 -I - status /root/mc-api-test/api-key' \
  < apps/backend/scripts/ops/switch-local-claude.py
#   now:     http://127.0.0.1:5612  token sha256:d33496319325
#            token is the key in /root/mc-api-test/api-key: True
```

The `.env` is read at startup, so a changed file means nothing until a restart. The
backend's startup line says what it actually uses (§3.1).

**A test read.** `status --check` reports what the server saw on its last turn. It doesn't
ask Anthropic, so only a read proves that Claude answers.

1. **Send a board screenshot through production as a test device.** Use one the backend
   hasn't seen since its last restart, because it caches results by image.

   ```sh
   curl -s -H 'x-device-id: probe-local-vision-20261216' \
     -F 'screenshot=@board.jpg;type=image/jpeg' \
     http://103.157.205.175:3000/api/analysis/extract
   # want "vision":{"provider":"local-claude","ok":true} and the right FEN
   ```

2. **Delete the test device's conversation, _on the server_.** The folder is
   `xiangqi-solver/<device>/<date>`, with the date in Vietnam time. A brand-new folder
   should list nothing. If it lists the test conversation, reads aren't kept apart by
   device: `status` must say `clients grouped by: header` (see `ALERT GROUPING`, §4).

   ```sh
   KEY=$(cat /root/mc-api-test/api-key)
   F=xiangqi-solver/probe-local-vision-20261216/2026-12-16
   curl -s -H "Authorization: Bearer $KEY" -H "X-Client-Id: $F" 'http://127.0.0.1:5612/v1/conversations?limit=5'
   curl -s -H "Authorization: Bearer $KEY" -H "X-Client-Id: xiangqi-solver/probe-empty-$(date +%s)/2026-12-16" \
     'http://127.0.0.1:5612/v1/conversations?limit=5'   # a brand-new folder: want "data":[]
   curl -s -X DELETE -H "Authorization: Bearer $KEY" -H "X-Client-Id: $F" http://127.0.0.1:5612/v1/conversations/<id>
   ```

---

## 3. Logs

### 3.1 The backend (PM2)

_On the server:_

```sh
export NVM_DIR=/root/.nvm; . "$NVM_DIR/nvm.sh"
pm2 logs xiangqi-backend --lines 50        # live; Ctrl-C stops. Always name the app:
                                           # without it you get every PM2 app on the server.
grep -a "Local Claude" /root/.pm2/logs/xiangqi-backend-out.log | tail -n 20
grep -a "falling back" /root/.pm2/logs/xiangqi-backend-out.log | tail -n 5
grep -a -E "Hedge: |has not answered after" /root/.pm2/logs/xiangqi-backend-out.log | tail -n 10
tail -n 20 /root/.pm2/logs/xiangqi-backend-error.log
tail -f "/opt/xiangqi-solver/apps/backend/logs/$(date -u +%F).log"   # warnings + errors, per UTC day
```

`xiangqi-backend-out.log` holds log and warn lines. `xiangqi-backend-error.log` holds
errors only: if it hasn't changed, no read has failed. The lines carry colour codes,
so `less -R` shows them cleanly.

| Line | Meaning |
| --- | --- |
| `Local vision: every device tries claude at http://127.0.0.1:5612 first (at most 4 reads at once; apikeyfun is asked too after 10000 ms).` | Startup: the API the backend really uses, and the hedge's delay. |
| `Starting Nest application` | The backend (re)started. |
| `Local Claude request started: {…}` | A read is going out: model, effort, speed, image bytes, timeout. |
| `Local Claude request completed: {…}` | Answered. `elapsedMs` is the backend's time from request to parsed board; `serverTiming` is where the API spent it (§3.2); `usage` is the answer's tokens (`input`, `cacheWrite`, `cacheRead`, `output`) and the `speed` it really ran at. |
| `Local Claude conversation <id> holds 20 reads; the folder's reads go on in <id>, prepared with its last board.` | The handover after 20 reads of a device (§10). |
| `Local Claude conversation <id> had no read for 45 min; starting the folder's next one fresh.` | A device came back after a pause (§10). |
| `Local Claude warm-up completed: {…}` | A device's next conversation is ready: its last board was read again there, in the background. `differingSquares` compares the two readings; `usage` is what it cost. |
| **WARN** `Local Claude warm-up failed: …` | Reads go on in the full conversation, and the next one tries again. |
| **WARN** `Local Claude read one board two ways: N square(s) differ …` | The user's reading and the warm-up's disagree, so one of them is wrong. Now and then is expected (hard photos); often is an accuracy problem. |
| `[LocalClaudeGroupingCheck] …` | The grouping check (README → *The grouping is checked*). `keeps reads apart by device` is good; a **WARN** means reads lose the ready process and the 30-minute idle time (§3.2). Boards don't mix either way: each read names its device's conversation. |
| `[LocalVisionGate] Local vision failed (…); reads go to the cloud provider for N s …` | Paused after a failure. `Local vision answers again after …` means it resumed. |
| `[AiService] Vision extraction via "local-claude" failed; falling back to "…": …` | That read went to the cloud provider. With `, which is already reading` it failed after the hedge had started (below). |
| `[AiService] Local Claude has not answered after 10 s; asking apikeyfun too.` | The hedge (§9): the cloud provider reads the same screenshot too. |
| `[AiService] Hedge: apikeyfun answered first, after 17.3 s; Local Claude is still reading.` / `Hedge: Local Claude answered first, after 14.0 s.` | Whose board the user got. The local read still finishes and logs its own `request completed` line. |
| `[AiService] Hedge: … found no board; waiting for …` | One reader answered without a usable board, so the other one's board is used if it finds one. |
| **WARN** `Hedge: apikeyfun failed while …` / `Local Claude failed after apikeyfun had answered: …` / `Hedge: neither … found a board (…)` | One side of a hedge failed: the cloud's (its key or credit), or the local read after the user already had a board. |
| `Local Claude failure: {…}` (error log) | The failure itself: category, status, `errorCode`, `timedOut`. |
| `Local Claude could not forget conversation …` | A conversation the backend is done with couldn't be deleted. Harmless: its process closes once it is idle. |
| `[AllExceptionsFilter] GET /… -> 404` for `/`, `/etc/passwd`, `/@vite/client` … | Internet scanners trying common exploits: expected, and answered 404. |

The read lines carry no device IDs, keys, images or user addresses. Conversation IDs do
appear. The scripts below hash them before they leave the server.

### 3.2 Reading `serverTiming`

Each part is `name;dur=<ms>;desc="…"`, as Mother Claude measured it:

| Part | What it timed |
| --- | --- |
| `mc` | Mother Claude's own handling (a few ms) |
| `queue` | Waiting in Mother Claude's queue (when it had to) |
| `open` | Only when the read needs a Claude Code process (a conversation's first read, or its next read after 30 idle minutes): either `a ready Claude Code` (about 0.06 s) or `starting Claude Code` (about 0.3 s, plus a slower `start`) |
| `start` | Claude Code beginning the turn |
| `ttft` | Time to the answer's first token |
| `gen` | Writing the rest of the answer |
| `total` | All of the above |

Since 2026-12-20 (Mother Claude 0.20.2, §9) one Claude Code process is always kept ready
for `xiangqi-solver/`, and a conversation's own process stays up for 30 idle minutes
(10 before):

- **A new conversation** takes the ready process: `open` about 0.06 s and `start` about
  0.1 s. Starting one instead takes `open` about 0.3 s and `start` 0.1–0.6 s. Only the
  first read after the API restarts starts one.
- **After 30 idle minutes** the backend starts a fresh conversation (§10) instead of going
  back to the old one, which would first reload its whole history: 6.6 s on 2026-12-15, and
  9.4 s on 2026-12-22, past the hour the prompt cache lasts.

`gen` depends on the board. In the test (§8, at standard speed), every image showed the start position, so
after a conversation's first read the answers came in about 1.2 s. A real game's boards
take about 3 s, as first reads do. Real users' later reads therefore take about 4 s,
not the test's 2 s.

### 3.3 Summaries: `local-claude-reads.py`

```sh
python3 -I apps/backend/scripts/ops/local-claude-reads.py --from 2026-12-15T00:00
python3 -I apps/backend/scripts/ops/local-claude-reads.py --from 2026-12-14T19:41 --to 2026-12-14T19:48 --lines
```

It prints answered reads by position in their conversation (the first, reads 2–14,
reads 15–20): median, slowest 5% and max, plus the `serverTiming` medians. It then lists
every failure, fallback, rotation, pause, grouping line and restart in the window, and
`--lines` adds the raw lines as TSV. Positions count from `--from`, so start the window at
a switch or restart for exact positions. Example:

```
2026-12-14 19:41 to 2026-12-14 19:48 UTC: 52 answered reads in 14 conversations (via server)
  first  n=14   median 4.0 s, slowest 5% 5.2 s, max 5.7 s
           Server-Timing medians: ttft 837 ms, gen 3036 ms, total 3963 ms, 2 of 14 started Claude Code
  2-14   n=26   median 2.0 s, slowest 5% 3.4 s, max 4.3 s
  …
```

### 3.4 The Claude API

`docker exec mc-api-test mother-claude-server status` (sign-in, API, key, grouping) and
`docker stats --no-stream mc-api-test` (memory, CPU, processes) are safe to run any time.
Restarts, updates and sign-in go through Mother Claude (§1).

**When Claude is signed out or the sign-in expires:**

- **What happens:** reads fail with `claude_login_required`. The backend pauses local
  reads and serves everyone from the cloud provider, so users still get boards while the
  cloud bill grows.
- **The planned end:** a browser sign-in lasts as long as was chosen at login. `status`
  shows its end and the time left (the watcher's `HOST` line too, §4), and at that time the
  server signs itself out. Sign in again before then.
- **The fix:** sign in again inside the container. Mother Claude's docs cover the choices,
  such as a browser sign-in for a chosen time, or a token from `claude setup-token`, which
  lasts a year.

  ```sh
  ssh -t root@103.157.205.175 docker exec -it mc-api-test mother-claude-server login
  ```

- **After that:** nothing else is needed. Within 5 minutes one read tries the API again,
  and the first answer resumes local reads.

**When the Claude plan itself can't be used** (first seen 2026-12-16 12:36 UTC):

- **What happens:** Anthropic refuses the account's turns although the sign-in is valid.
  On 2026-12-16 the refusal was `oauth_org_not_allowed`. Reads fail in about 1.3 s with
  HTTP 403 `permission_error` and no `errorCode`, in Claude Code's own words: `Claude Code
  can't use your Claude subscription, usually because a payment is past due · Pay or renew
  at https://claude.ai/settings/billing …`. Before Mother Claude's 2026-12-16 update, the
  same refusal came as 500 `api_error`. The container's log shows `plan usage read failed`.
- **What shows it:** `mother-claude-server status` prints `Claude refused its last turn at
  … (kind): …`, and `status --check` exits 1 until a turn works, so the watcher stops with
  `ALERT CLAUDE` (§4). The sign-in line still says `signed in`, because the sign-in itself
  is fine.
- **The limit:** the server keeps only the refusal it saw on its last turn, in memory. A
  restart of the container forgets it, and with no reads the server can't know of a refusal
  that has started since. A test read (§2) is the live check.
- **Users:** as with a sign-out, the backend pauses local reads and the cloud provider
  answers instead.
- **The fix:** pay or renew the plan of the account the container is signed in to, at
  claude.ai → Settings → Billing, or sign the container in with another account (the
  `login` command above).
- **After that:** nothing else is needed. Within 5 minutes the next read tries again, and
  `Local vision answers again …` in the log means it's back.

**Claude's other refusals** keep Claude Code's words, carry no `errorCode`, and are never
retried by the backend:

| Answer | Cases | The backend |
| --- | --- | --- |
| 401 `authentication_error`, 402 `billing_error`, 403 `permission_error` | Credentials, billing, account | "Unavailable": pauses local reads at once |
| 400 `invalid_request_error` | A request Claude can't take, such as an image | Counted with timeouts: pauses on the third in a row |
| 429 `rate_limit_error`, 529 `overloaded_error`, 404 `not_found_error`, 500 `api_error` | The plan's limit, overload, an unknown model, everything else | Pauses local reads at once |

A pause lasts 60 s and doubles up to 5 minutes; then one read tries again.

---

## 4. The watcher: `watch-local-claude.py`

A read-only watch that runs on the Mac. It connects over SSH once a minute.

```sh
python3 -I apps/backend/scripts/ops/watch-local-claude.py                  # 110 min, then "REARM"
python3 -I apps/backend/scripts/ops/watch-local-claude.py --minutes 1440   # a whole day
python3 -I apps/backend/scripts/ops/watch-local-claude.py --once           # one look, printed
```

**What it checks:**

- **Every minute:** only the backend's **new** log lines since its last look, out and
  error logs (§3.1).
- **Every 5 minutes:** the health endpoint, available memory, swap, load, the
  container's state, and Mother Claude's `status --check` (§2), with the sign-in's time
  left. The check is skipped while the container is down.

**Where it writes:**

- **The log:** `~/.xiangqi-solver/watch/watch.log`, one line per finding, stamped with
  the UTC time it saw it.
- **Its place in the server's logs:** `watch.state.json` in the same folder. Starting it
  again carries on from there, so nothing is missed or reported twice.
- **Settings:** `XQ_WATCH_DIR`, `XQ_SERVER` and `XQ_API_CONTAINER` change the folder,
  the SSH target and the container.

**When it stops:**

- **At the first alert:** it prints the `ALERT` lines and exits. Look into it (table
  below), then start it again.
- **Otherwise:** it exits after `--minutes` and prints `REARM: …`.
- **`--once`:** prints a single pass and touches neither the log nor the saved place, so
  it's safe while a watch runs.

```sh
tail -f ~/.xiangqi-solver/watch/watch.log                    # live
grep -v ' HOST ' ~/.xiangqi-solver/watch/watch.log           # events only
awk '/ READ /{print $4, $5, $6 " ms", "conversation " $7}' ~/.xiangqi-solver/watch/watch.log   # one line per read
pgrep -fl watch-local-claude.py                              # is it running?
```

| Line | Meaning |
| --- | --- |
| `READ <time> <ms> <conversation> <serverTiming>` | One answered read: when, the backend's time, the conversation's hash, and §3.2's breakdown. |
| `ROTATION …` | A device's conversation was full (20 reads) and the prepared one took over, or it started fresh after a pause (§10). |
| `WARMUP <time> <ms> <conversation> differs <n>` | A device's next conversation was prepared; `differs 0` means both readings of its last board agree. |
| `TWOWAYS …` | They don't agree (§3.1). |
| `GROUPING …` / `GATE …` | The grouping check's and the pause's ordinary log lines. |
| `HEDGE …` | A slow read also asked the cloud, and who answered first (§3.1, §9). |
| `HOST health=… avail=…MB swap=…MB load=… container='running restarting restarts' claude='…'` | The 5-minute server check. `container='true false 0'` and `claude='ready (… left)'` are good; the time left is the sign-in's (§3.4). |
| `WATCH …` | The watcher itself couldn't reach the server (SSH timeout, no answer). It tries again a minute later. |
| `ALERT …` | Needs a look (below). |

| Alert | Means | First step |
| --- | --- | --- |
| `ALERT FALLBACK` | A read went to the cloud provider | Read the reason in the line. One timeout is usually a cold start. Repeats mean §3.4 or the container. |
| `ALERT FAILURE` | `Local Claude failure` in the error log | `errorCode` names it: `claude_login_required` is §3.4; `api_key_required` / `invalid_api_key` means the key and token differ (§2); a timeout means slow or stuck. Without a code, the status and words are Claude's own (§3.4): a 403 `permission_error` (a 500 `api_error` before 2026-12-16) saying Claude Code *can't use your Claude subscription* is the plan. |
| `ALERT GATE` | The backend paused local reads after a failure | Same as above. It resumes by itself once the API answers. |
| `ALERT GROUPING` | Reads aren't filed per device, so they lose the ready process (§3.2), or the check couldn't run | `mother-claude-server status` must say `clients grouped by: header`. Otherwise ask Mother Claude. |
| `ALERT RESTART` | The backend restarted | Expected after a deploy or switch. Otherwise check the error log for a crash. |
| `ALERT WARMUP` | Preparing a device's next conversation failed | Harmless once: the next read tries again. Repeats: read it like `ALERT FAILURE`. |
| `ALERT FORGET` | A finished conversation couldn't be deleted | Harmless: it closes once idle. Repeats mean the key or the API (§2). |
| `ALERT HEDGE` | One side of a hedge failed (§3.1) | The cloud's: check `logs/<date>.log` for its error (key, credit). The local one: read it like `ALERT FAILURE`. |
| `ALERT HEALTH` | `/api/health` didn't answer 200 | `pm2 logs xiangqi-backend`; is the process up? |
| `ALERT MEMORY` | Under 800 MB available | `free -m`, `docker stats --no-stream`. Don't stop other apps. |
| `ALERT CONTAINER` | The API's container isn't running, or is restarting | `docker ps -a`, then Mother Claude. Reads are already going to the cloud. |
| `ALERT CLAUDE` | `status --check` says not ready, or couldn't run | The line gives Mother Claude's reason. Signed out or the sign-in's time ended: sign in again (§3.4). Claude refused the last turn: §3.4. The API down or without a key: Mother Claude. It holds until fixed, so a restarted watcher stops again at its first check. |

**What it doesn't do:**

- It only runs while the Mac is awake and the command (or the Claude session that started
  it) is alive.
- It notifies nobody: it just stops at an alert.
- It doesn't watch other apps on the server, and it never changes anything there.
- A log with only `HOST` lines means nobody read a board in that time, not that reads are
  broken.

---

## 5. Switching the Claude API, and switching back

`switch-local-claude.py` runs on the server, fed over SSH:

- **`status`:** shows the current API and every `.env` backup.
- **`switch`:** backs the `.env` up, then sets `LOCAL_CLAUDE_URL` and `LOCAL_CLAUDE_TOKEN`.
- **`revert`:** backs up the current `.env`, then restores a chosen backup.

It never prints a key, only its fingerprint, and it keeps the file's mode and owner. It
doesn't restart anything.

**When the server's API is at fault,** the cloud provider answers. A bad update of the API is
rolled back by the Mother Claude project. The Windows PC that served the reads until
2026-12-14 is retired (its API is stopped, and its saved settings were deleted on
2026-12-28): to use such a server again, `switch` to its address and key.

**To the server's API** (what production runs now):

```sh
ssh root@103.157.205.175 'python3 -I - switch /root/mc-api-test/api-key http://127.0.0.1:5612' \
  < apps/backend/scripts/ops/switch-local-claude.py
ssh root@103.157.205.175 'export NVM_DIR=/root/.nvm; . "$NVM_DIR/nvm.sh"; pm2 restart xiangqi-backend'
```

**Before any restart:**

- **No read in flight:** the newest `Local Claude request started` line has its
  `completed`.
- **A quiet hour:** reads are rarest roughly 18:00–00:00 UTC (night in Vietnam).
- **Not 19:30–20:00 UTC:** see §6.1.

**After it**, all within seconds, with nothing else to do:

- `/api/health` answers 200;
- the `Local vision:` line names the new URL;
- `[LocalClaudeGroupingCheck]` logs at startup, and again after the first answered read
  (`keeps reads apart by device`). That second line is the proof.

Counts of reads per conversation live in memory, so a restart counts again from zero.

---

## 6. Known behaviour of this server

### 6.1 Swap creeps up after the 19:30 UTC backup

**What happens.** Another app's nightly backup runs 19:30–19:34 UTC and leaves memory
fragmented. Afterwards swap use can climb by about 10–17 MB an hour for hours. It did on
Dec 6, Dec 9 and Dec 14, with or without a backend restart. The Claude API's container
plays no part: it can't swap (`memory.swap.max` is 0) and does no reclaim.

**Why.** Pikafish asks the kernel for transparent huge pages for about 194 MB: its 128 MB
hash table plus the net. It is the only process on the server that does. When memory is
too fragmented for whole 2 MB pages, the kernel's `khugepaged` keeps trying to rebuild
them anyway. Each attempt frees memory, partly by swapping out other apps' idle pages, and
almost every attempt fails: since boot, 2,821 succeeded and 163,324 failed.

**The cost so far.** Small. Over a measured hour, about 250 pages (1 MB) were read back
from swap, and more than 7 GB of swap is still free.

**Check it**, _on the server_:

```sh
grep -E '^(pgsteal_khugepaged|pswpout|thp_collapse_alloc|thp_collapse_alloc_failed) ' /proc/vmstat
sleep 60; grep -E '^(pgsteal_khugepaged|pswpout|thp_collapse_alloc|thp_collapse_alloc_failed) ' /proc/vmstat
grep AnonHugePages /proc/meminfo
cat /sys/kernel/mm/transparent_hugepage/khugepaged/defrag   # 1: may free memory to build huge pages
                                                            # 0: only from free blocks (the fix)
```

Rising `pgsteal_khugepaged` and `thp_collapse_alloc_failed` with a flat
`thp_collapse_alloc` is this effect. With the fix in place, `pgsteal_khugepaged` stays
flat. `thp_collapse_alloc_failed` still rises, but a failed try now costs nothing.

**The fix: applied 2026-12-15 03:09 UTC, with the server owner's OK.**

```sh
echo 0 > /sys/kernel/mm/transparent_hugepage/khugepaged/defrag   # undo: echo 1 > …
```

- **What it changes:** khugepaged now builds huge pages only from 2 MB blocks that are
  already free, so it no longer frees memory or swaps anything out to make them.
- **What it leaves alone:** THP `enabled` and fault-time `defrag` stay `madvise`, so
  Pikafish still asks for huge pages when it starts. An engine start can still cause one
  short burst of reclaim.
- **The hour after:** khugepaged freed nothing and nothing was swapped out. Before, it had
  been freeing about 89 MB and swapping out about 11 MB an hour. Swap stayed at 821 MB,
  and Pikafish kept its 158 MB of huge pages. khugepaged still tried about 80 times an
  hour, all of them failures that cost nothing.

**Through the 2026-12-15 backup it held.** Swap even fell, from 743 to 728 MB. The only
swap-out was a 2 MB burst during the backup itself, and the creep that followed earlier
backups for hours never came. khugepaged freed nothing. Swap was down to 709 MB the
next day.

**Kept across reboots since 2026-12-16** by `/etc/tmpfiles.d/khugepaged-defrag.conf`:

```
w /sys/kernel/mm/transparent_hugepage/khugepaged/defrag - - - - 0
```

To undo it for good, delete that file and `echo 1` into the setting.

**Trade-offs:**

- **The engine:** the part of Pikafish's memory that isn't already huge pages (36 MB of
  194 MB now) stays on normal pages until free 2 MB blocks turn up, so searches are at
  most a few percent slower on that part. Moves are timed, so users don't see it.
- **Server-wide:** the setting applies to every program that asks for huge pages; today
  that is only Pikafish.
- **Existing swap:** swap already in use isn't given back until the programs it belongs to
  touch those pages again.

**The alternative**, if the server-wide setting ever has to go: start Pikafish with huge
pages off. That's a backend change plus a restart, and searches get a few percent slower.

Still, **don't restart the backend between 19:30 and 20:00 UTC**. An engine that starts
in fragmented memory gets only part of its huge pages, and now keeps it that way.

### 6.2 Smaller things

- **Scanners** hit the public port 3000 all day and get 404s (§3.1). The API's ports
  listen on 127.0.0.1 only.
- **A device's first read after 30 quiet minutes** starts a fresh conversation on the ready
  process: about 2 s, against 1.1 s for the reads after it (§10).
- **Conversations grow** by about 2.2k input tokens a read. Rotation at 20 reads keeps
  that bounded, and reads 15–20 measured as fast as reads 2–14.

---

## 7. Capacity (measured 2026-12-14)

A synthetic test on this server used Mother Claude's fake model and a separate container:

- **The test:** 168 reads in 8 minutes, up to 57 a minute and 4 at once, with 0 errors.
- **The server:** available memory never fell below 1.29 GB, CPU rose by about 14% of the
  2 vCPUs, nothing swapped, and health and engine times stayed where they were.
- **The container:** 67 MiB idle and 653 MiB at its peak, about 200 MiB of which was test
  tooling. Each Claude Code process takes about 40–55 MiB.

`AI_LOCAL_VISION_MAX_CONCURRENT=4` keeps the API to 4 reads at once. Real traffic so far
has stayed far below that, at most one read at a time.

---

## 8. Trial record: the move from the Windows PC (2026-12-14/15)

**The switch:** 19:41:44 UTC.

- **The `.env`:** two lines changed, `LOCAL_CLAUDE_URL` and `LOCAL_CLAUDE_TOKEN`. The old
  file and build were kept until 2026-12-28.
- **The grouping check:** a test read landed in its own device's conversation, a new
  device's folder listed none, and the backend logged `keeps reads apart by device`.

**The same 51 reads through production**, the backend's time in seconds (median / slowest
5%):

| Read in the conversation | Windows PC (18:22 UTC) | Server (19:42 UTC) |
| --- | --- | --- |
| First | 5.6 / 6.0 | 4.2 / 5.2 |
| 2–14 | 2.6 / 4.0 | 2.0 / 3.4 |
| 15–20 | 2.7 / 2.8 | 2.1 / 2.3 |

Every read on both sides was answered locally, with the same board for each image and no
cloud fallbacks.

**Real users over the whole trial**, 2026-12-14 19:48 to 2026-12-15 19:42 UTC, the
backend's time in seconds (median / slowest 5%):

| Read in the conversation | Windows PC, before the switch (n) | Server, the trial (n) | Server without the one slow user (n) |
| --- | --- | --- | --- |
| First | 8.8 / 11.2 (11) | 6.4 / 23.8 (7) | 6.0 / 8.3 (6) |
| 2–14 | 3.7 / 6.6 (69) | 3.2 / 8.9 (65) | 3.2 / 6.2 (61) |
| 15–20 | 3.6 / 6.2 (20) | 3.1 / 4.2 (24) | 3.1 / 4.2 (24) |

- **Results:** 96 answered reads, with no failures, no cloud fallbacks, no pauses and no
  backend restarts. Four conversations reached 20 reads and started fresh, as designed.
- **The one slow user:** a single user's reads (23.8 s, then 5–9 s) spent nearly all
  their time in `gen`, so Claude was writing long answers for those boards. Their
  `mc`, `open` and `ttft` were normal, as were the image size and settings.
- **The 6.6 s read:** a conversation picking up again after 33 idle minutes (§3.2).
- **Verdict:** production stays on the server's API. The stopped `mc-api-test-previous`
  container and Mother Claude's test folder are Mother Claude's to remove. The Windows
  fallback was the `.env` backup (§5), which they don't affect. The Windows PC's API was
  stopped on 2026-12-16.

**After the trial, 2026-12-16 12:36 UTC:** the server's Claude plan stopped accepting
reads: *payment past due*, §3.4. The cloud fallback took over. At the time the Windows
PC's tunnel was offline (`ERR_NGROK_3200`), so switching back wasn't an option either.

- **Fixed at 13:50 UTC:** the server was signed in with another account.
- **13:53 UTC:** a test read (§2) was answered locally in 3.2 s, and the backend logged
  `Local vision answers again`.
- **What changed in Mother Claude:** its update the same day reports such refusals as 403
  and shows them in `status`. Before that, `status` gave no sign of them.

**About the watcher.** It stopped running the evening of 2026-12-15, when the Mac lost
its network (its log shows `WATCH … Network is unreachable` from 17:03 UTC). The server's
own logs cover the gap.

---

## 9. First-read speed: effort, the hedge, a ready process and fast mode (2026-12-20)

**The problem.** A new user's first read was the slow one: median 6.4 s and slowest 10%
38.9 s over the 13 first reads since the switch, and a new user's very first read on
2026-12-20 took 61.5 s. 79% of all read time is `gen`, the model thinking, at about 100
tokens a second. Starting Claude Code costs only about 1.3 s of a first read (§3.2).

**The test.** Fifteen real users' screenshots were read again through the server's API,
each in a fresh conversation, as a first read is. Eight were the slowest reads (angled
photos of real boards, cropped boards, pieces under popups), and seven were ordinary
screenshots. The test conversations were deleted after each read. The cloud provider read
the same images too.
"Off" counts the intersections that differ from the board production gave the user, after
turning both boards Red-side down. On the hard photos even production's answer was unsure
(confidence 0.15–0.6), so there it measures disagreement rather than error.

| Reader | Hard photos: median / mean / slowest | Ordinary: median | Off per read (hard / ordinary) |
| --- | --- | --- | --- |
| `high` (before) | 57.8 / 64.3 / 165.6 s; one thought through all 16,384 `max_tokens` and gave no answer | 7.4 s | 1.7 / 0.3 |
| `medium` (now), 3 runs each | 37.7 / 38.2 / 119.2 s | 6.6 s | 4.8 / 0.4 |
| `low` | 9.1 / 10.4 / 24.6 s | 5.2 s | 20 / 0.7: misread most hard photos, rejected |
| Cloud (`apikeyfun`, gpt-6.2-sol) | 11.7 / 19.7 / 51.3 s; one answer without a board | 4.5 s | 1.6 / 0.3 |

- **Thinking time varies a lot between runs of the same photo.** One photo took 76, 97
  and 119 s at `medium`, and it needed 4,000 to 11,500 thinking tokens. Opus 5.5 has no
  thinking cap that still answers: it ignores a thinking budget, and `max_tokens` just
  cuts the answer off (checked by the Mother Claude session). Effort is the only
  control.
- **A prompt addition was tried and not kept.** It asked for one careful pass, a single
  self-check, and an honest "unsure" on hard photos. Over 2 runs per photo it gave a median
  of 26.6 s against 37.7 s, but a slowest of 142 s against 119 s, fewer exact boards, and
  ordinary boards no faster.

**What production runs since 2026-12-20 13:03 UTC:**

- **`LOCAL_CLAUDE_EFFORT=medium`**, Opus 5.5's own default. It reads ordinary
  screenshots as `high` did, about 10% sooner, and hard photos about 35–45% sooner.
- **`AI_LOCAL_VISION_HEDGE_MS=10000`** (README → *The hedge*). A read that the API hasn't
  answered after 10 s also goes to the cloud provider, and the first usable board wins.
  - **How often:** it would have fired on 8 of production's 113 real reads since the
    switch (7%). Those reads took a median of 34 s.
  - **Expected first reads** (medium plus the hedge, from the test above): hard photos
    median 27.6 s and slowest 61 s, against 51.8 s and 125 s (plus one no-answer) before;
    ordinary boards about 6.6 s, against 7.4 s.
  - **Checked in production at 13:04 UTC:** an ordinary board was read locally in 3.4 s.
    A hard photo got the cloud's board after 26.3 s, and Local Claude finished its own
    read in the background at 32.4 s.

**In Mother Claude since 2026-12-20 14:44 UTC** (0.20.2, `mother-claude-server:b19f914`;
0.21.0, `03e9779`, since 2026-12-22 08:45 UTC; the lines below are in the container's
`server.env`):

- **Always ready** (`MOTHER_CLAUDE_API_KEEP_READY=xiangqi-solver`): one Claude Code process
  is kept ready for `xiangqi-solver/` with the settings of its latest read. It never
  closes for being idle, is replaced as soon as it's taken, and is restored after a
  restart. A new conversation then skips starting Claude Code (§3.2).
- **Longer idle time** (`MOTHER_CLAUDE_API_IDLE_CLOSE=xiangqi-solver=30m`): a
  conversation's own process stays up for 30 minutes rather than 10, so a game that
  pauses keeps its quick follow-up reads.
- **Memory** (`MOTHER_CLAUDE_API_MAX_OPEN=5`, `MOTHER_CLAUDE_API_SPARES=0`): at most 5
  conversations keep a process, and past that the idle one used longest ago is closed.
  That is 6 processes of about 130 MB at most, under the container's 1 GiB. Real traffic
  has never had more than 2 devices within 30 minutes.
- **For tests:** a read under `xiangqi-solver/` with other settings moves the ready
  process to them. Send test reads with other settings (another effort or speed) from
  another top-level folder. Test reads through the backend use production's settings and
  are fine.

**Fast mode, on since 2026-12-20 14:46:48 UTC** (`LOCAL_CLAUDE_SPEED=fast`, sent as
`speed: "fast"`; README → `LOCAL_CLAUDE_SPEED`). Opus 5.5's fast output costs twice the
standard price, and on a Claude plan all of it is paid from the account's usage credits.

| Same screenshot (start position), through production | Total | `open` | `gen` |
| --- | --- | --- | --- |
| Standard, a first read starting Claude Code (13:41) | 2.72 s | 0.26 s | 0.95 s for 132 tokens |
| Fast, a first read starting Claude Code | 2.30 s | 0.27 s | 1.03 s for 315 tokens |
| Fast, a first read on the ready process | 1.37 s | 0.06 s | 0.32 s for 132 tokens |
| Fast, the next read | 1.14 s | — | 0.31 s for 132 tokens |

- **Writing speed:** about 140 tokens a second before, about 420 with fast mode.
- **Hard photos:** writing is 80–95% of their time, so they should take a little under
  half as long. That is an estimate from the writing speed, not yet measured on real
  reads. The 61.5 s first read described above would take about 23–27 s.
- **What a read costs** (Opus 5.5 fast: $8 per million input tokens, $40 per million
  output; Claude Code writes its prompt cache for 1 hour, at twice the input price):
  - an ordinary read is about $0.04, or $0.08 when nothing is cached yet;
  - a hard photo with 5,000 to 11,500 thinking tokens is about $0.25–0.55.

  Each `request completed` line logs the tokens behind this (`usage`, §3.1). The real
  spend shows in the Claude account's usage settings.
- **When fast output is refused,** Claude Code goes on at standard speed instead of
  failing: the read still answers, only slower. `usage.speed` in the `request completed`
  line says which speed answered. The refusal belongs to that conversation's Claude Code
  process, not to the one read:
  - **A fast-mode rate limit** is a cooldown. That conversation answers `standard` until
    the cooldown ends, then `fast` again by itself.
  - **Usage credits off or used up** turn fast mode off in that process, so its later
    reads stay `standard` until it closes: 30 idle minutes, a restart, or room needed for
    another conversation. A new process checks again when it starts.
  - So a run of `standard` after `fast` in one conversation means that process fell
    back. If it goes back to `fast` by itself, it was a cooldown. If it stays `standard`,
    check the account's usage credits. A new conversation's first answer shows the
    account's state at that moment.
- **To turn it off:** remove `LOCAL_CLAUDE_SPEED` from the server `.env` and restart the
  backend. Speed is part of a conversation's settings, so each device's next read starts
  a fresh conversation, and the ready process changes over after that first read.
- **Name the model, and check after every Mother Claude update.** On 2026-12-22 Mother
  Claude 0.21.0 brought Claude Code 2.1.354, which moved the `opus` alias from
  claude-opus-5-5 to claude-opus-5-6. Reads still asked for fast output but came back
  `standard`, writing about 2.5 times slower. The same image with `claude-opus-5-5`
  named was fast, so since 08:48 UTC `LOCAL_CLAUDE_MODEL=claude-opus-5-5`.
  - **Why:** Anthropic's fast-mode page lists fast output on the Claude API only for
    Fable 5.2, Mythos 5.2 and Opus 5.5; Opus 5.6 has it only on Google Cloud (checked by
    the Mother Claude session, 2026-12-22). Claude Code then answers at standard speed
    without an error.
  - `[1m]` isn't needed: it only raises how long Claude Code lets a conversation grow
    before compacting it, and ours stay under 50k tokens.
  - **The check:** after an update, send a test read through the backend.
  - **What to look for:** `usage.speed` in its `request completed` line, and the
    `model` of its answer in the conversation's transcript (look before you DELETE the
    test conversation: that removes the transcript). A model change also means
    re-testing accuracy (the test above used Opus 5.5).

---

## 10. Faster reads: short conversations (2026-12-23)

**Since 2026-12-24 09:50 UTC, forgetting a conversation is final** (`mother-claude-server:9aa8549`):
the DELETE also removes its transcript and every copy of the screenshots in it, within
seconds. The backend does this for each conversation it is done with (full, or a one-off),
and tries again for a minute if it fails. **Since 2026-12-27 09:18 UTC it also deletes a
device's conversation 30 minutes after its last read, and all that are left when it
restarts** (one try each, sent before the process ends). Only a crash can leave one behind;
Claude Code removes it after 30 days. `request completed` lines log the thinking tokens
(`usage.thinking`), the number of `warnings`, `boardDetected: false` and `misplaced` (§10.2).
Usage is counted in a file of its own (§12), so no transcript, folder or log is needed for it.

**Why keep a conversation at all.** Every board is read on its own. But when the read
before it was the same game a move or two earlier, Claude thinks for a fraction as long,
and thinking and writing are most of a read's time. Real users' screenshots were read
again to find out what helps (Opus 5.5, effort `medium` unless said, standard speed; the
test copies were deleted afterwards):

| Read | Thinking, median | Ordinary boards exact |
| --- | --- | --- |
| Fresh, the old prompt | 424 tokens | 39 of 40 |
| Fresh, the new prompt | 371 | 40 of 40 |
| Fresh, effort `low` | 249–286 | 43 of 59, wrong at about 90% confidence |
| Fresh, after a worked example (an image, or a whole conversation) | 404–519 | 31 of 32 |
| Fresh, told the last board as text | 358 | 12 of 12, but a wrong board misled 1 of 12 |
| After a board at least 5 reads earlier in the session | 326 | 5 of 5 |
| After the board before it, the old prompt | 130 | 12 of 12 |
| After the board before it, the new prompt | **0** | 15 of 16 |

- **Only the last position helps**, and only in a real conversation, where Claude also has
  its own reading of it. Older boards, examples and text hints did not.
- **The one miss** after the last board (2 squares) was a photo the old prompt also misread
  in 1 of 4 tries.
- **Hard photos** take as long as before, and vary as much between two runs of one prompt as
  between prompts (1–2 of 5 exact each time).
- **An image shrunk to 576 px** was no quicker and no better.

**What production does since 2026-12-23 03:24 UTC:**

- **The prompt says how much to think:** most screenshots are clear app boards, to be
  written down at once, with an example answer. On six real games replayed in order, it
  halved the thinking of follow-up reads: 78 tokens on average, against 158 when they were
  played.
- **The next conversation is ready before it is needed.** Once a device's conversation holds
  20 reads, the backend reads its last board again in a new conversation, in the background.
  The device's next read goes on there, so nobody waits for a conversation's slower first
  read. Until it is ready, reads go on in the full one.
- **After 30 minutes without a read, a device starts fresh** (§3.2), and its old
  conversation is deleted.
- **Measured in production** at fast speed on our own drawn game: 2.0 s for a first read on
  the ready process (2.4 s when Claude Code had to start), then 1.0–1.15 s a read. That is
  the best case, a clean board and a quick API. The first real user after the change played
  in split screen, and their follow-ups took 1.3–2.4 s, median 1.7 s (next section).

**Costs.** A warm-up is one more read in 20 (about $0.04, +5%). Starting fresh after a long
pause saves up to $0.60 a time.

**Changing it.** `LOCAL_CLAUDE_READS_PER_CONVERSATION=0` and
`LOCAL_CLAUDE_FRESH_AFTER_IDLE_MINUTES=0` in the server `.env` turn the two rules off, which
leaves one conversation per device and day, kept with its screenshots until the backend
restarts. The prompt is `LOCAL_CLAUDE_SYSTEM_PROMPT` in
`local-claude.provider.ts`: a change starts a new ready process with the next read. The code
before all this is commit `d8140a9`.

### 10.1 Our own app in the picture (2026-12-24)

Follow-up reads that still took long mostly had something in the picture to work out, and
often it was our own app:

- **The floating button and result panel covered pieces.** App versions up to 1.1.1 capture
  the screen before Android has redrawn it without them. 1.1.2 waits for a frame without
  them.
- **Split screen showed a second board:** our analysis page with the previous position.
  1.1.2 crops our own half out. Replaying one user's game with that half cut away took the
  median thinking from 158 tokens to 0, and the answers from 280 tokens to 121.
- **Needless warnings.** Many answers described last-move markers, highlights or a notice
  that hid nothing. Since 2026-12-24 00:12 UTC the system prompt keeps warnings for pieces
  that may be misread.

Eight real games replayed in order (follow-up reads, standard speed):

| System prompt | Reads with warnings | Thinking, mean | Answer, median | Boards exact |
| --- | --- | --- | --- | --- |
| Before the note | 44% | 91 tokens | 196 tokens | 55 of 55 |
| With it | 5% | 75 | 158 | 55 of 55 |

A reminder in each message as well did not help further. The code before the note is
commit `b9a2510`.

**How to test a prompt:** replay whole games in order. A follow-up read depends on the reads
before it, and testing only a conversation's second read was too optimistic on 2026-12-23.
Replays matched production: 130 thinking tokens on average, against 141 when the same games
were played.

### 10.2 Notes in the user's language, and a way to correct a row (2026-12-28)

The notes about unclear pieces (`warnings`) were in English for everyone. Each read's message
now says who reads them: Vietnamese by default, with the app's piece names, or the request's
`language`. The system prompt stays the same for every language, so the ready process fits.

No real screenshots are left to test with (§10), so the test used 112 drawn boards whose
position is known exactly: six app styles, positions from engine games, some with a popup, a
finger, glare or blur over a piece. Standard speed, effort `medium`:

| | English | Vietnamese + `=` (live) |
| --- | --- | --- |
| Fresh read of a clear board: thinking, time | 370 tokens, 5.5 s | 367, 5.7 s |
| ... right | 38 of 42 | 119 of 121 |
| Follow-up on a clear board | 2.3 s, 30 of 30 | 2.3 s, 30 of 30 |
| Fresh read of an unclear board: time, with notes | 6.9 s, 97% | 7.7 s, 95% |
| ... right outside the covered part | 44 of 48 | 46 of 48 |
| Answers that can't be read | 0 of 132 | 1 of 212 |

- **Vietnamese costs next to nothing:** the same thinking, the same time on clear boards, no
  notes there, and under a second more when there is a note to write (about 0.3 s at fast
  speed). The wording without the piece names mixed in Chinese characters.
- **About 1 fresh read in 20 of these boards has a piece one column off,** in any language,
  and the follow-up reads repeat it. Drawn boards may be harder than real apps (on real ones,
  two readings agreed 95 times out of 95), so this says little about users. To see how often it
  happens to them, `request completed` logs `misplaced`: how many advisors or elephants stand
  where they never can. Telling Claude where those can stand did not help (36 of 40 exact,
  against 39 of 40 without). Worth trying next: the 11 fresh reads answered with no thinking
  at all were wrong 4 times, the 438 others 19 times.
- **Answers that can't be read.** 7 of some 2,500 reads up to 27 December went to the cloud
  reader for this. In 6 of them Claude had noticed a slip in a row it had just written and had
  no way to fix it: it wrote code (`"....p..".replace?"":""`), a second object, or an apology.
  Now the right row follows with `=` in front, and `parseVisionResponse` puts it in place. A
  row that is too short or left out (the one unreadable answer in the table) still goes to the
  cloud reader. A note with an unescaped quotation mark no longer costs the board either.

The code before this is commit `6f47465`.

---

## 11. New users (2026-12-27)

Eight people who installed between 23 and 27 December sent a picture. Two things stood out:

- **For half of them the first picture had no board in it.** They tapped the floating button
  before opening their game. The answer was one English sentence. It now comes in the
  request's `language` (Vietnamese when the app sends none) and says what to do: open the
  game first, then try again. So do the two sentences for a board without a move (a general
  is not in the picture, or the engine finds none). App 1.1.3 also shows a tip beside the
  floating button until the first analysis.
- **Four of the seven who got a board read stopped at exactly 10 boards,** the number of free
  hints. The admin screen had said 5 since 24 December, but `POST /api/hints/claim`, which
  sets the app's balance, still used `HINTS_FREE_ON_INSTALL` from the server `.env`. The
  claim now uses the admin screen's number, the same one `GET /api/config` shows, without a
  restart. `HINTS_FREE_ON_INSTALL` counts only while the admin screen has no number.

To check the claim, use a made-up device ID, then remove its install record:

```sh
curl -s -X POST http://127.0.0.1:3000/api/hints/claim -H 'x-device-id: probe-claim-1'
#   {"success":true,"data":{"hints":5,"source":"first_install"}}
```

The record goes with `DELETE /api/admin/installs {"deviceId": "probe-claim-1"}` (or in the
admin screen). The code before this is
commit `468e7c8`.

---

## 12. Usage and disk space (2026-12-28)

**The report:**

```sh
python3 -I apps/backend/scripts/ops/usage-report.py             # the last 14 days
python3 -I apps/backend/scripts/ops/usage-report.py --days 60
```

It prints a line per day (phones, pictures, speed, credits, installs), the totals, how far
the newest phones got, and the server's health. The admins' own phones (`data/admins.json`)
are left out of the users' numbers and shown apart, because their reads cost credits too.

**Where the numbers come from.** The backend counts in `data/usage.json`, a line per Vietnam
day of a few hundred bytes. Phones are the first 8 hex of a SHA-256: no device ID, picture or
board is stored. What the fields mean is in `src/modules/usage/usage.store.ts`. Test devices
(`x-device-id: probe-…`) are not counted. The file can be edited by hand while the backend
runs (write a copy, then rename it): it is read again for every change. A file that isn't
valid JSON is left alone and nothing is counted, with a WARN `Usage was not recorded` in the
log. The days up to 2026-12-28 were converted from the logs.

**Installs** come from `data/installs.log`. About a third of the entries have a random UUID
instead of a device ID, which means a device without DRM. They come with our uploads to
Google Play and none has read a board since 15 December, so they are most likely Google's
test machines. The report counts them apart.

**What is kept on the server, and for how long:**

| What | Kept |
| --- | --- |
| `data/` (admins, grants, installs, overrides, usage) | for good, about 70 KB |
| `logs/YYYY-MM-DD.log` (failed requests, nearly all of them scanners) | 14 days, `LOGS_KEEP_DAYS`; the backend deletes older ones |
| `/root/.pm2/logs/xiangqi-backend-*.log` | `/etc/logrotate.d/xiangqi-backend`: weekly or at 5 MB, two old ones, compressed |
| `backups/` (a `dist` before each deploy) | the last two; delete older ones when adding one. Any older build can be made again from its commit |
| `engine/` | the two nets (the server's engine uses `pikafish.nnue`, phones download `master-net.nnue`) and the build this CPU uses, `pikafish-avx2`; the other builds are in the engine's release |
| `node_modules/` | production dependencies only |
| Conversations with screenshots | 30 minutes after the last read (§10) |
| The whole server's system log (journal) | 500 MB, `/etc/systemd/journald.conf.d/size.conf` since 2026-12-29; it had grown to 3.9 GB, two thirds of it strangers' login attempts |

That is about 200 MB in all, nearly all of it the nets and `node_modules`.
