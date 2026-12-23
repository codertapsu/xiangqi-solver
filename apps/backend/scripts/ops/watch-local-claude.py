#!/usr/bin/env python3
"""Watch production's Local Claude reads and the server they run on. Read-only.

Every minute it reads the backend's new PM2 log lines (out and error) over SSH.
Every 5 minutes it also checks the health endpoint, free memory, the Claude
API's container and Mother Claude's own `status --check` (signed in, no refusal
on the last turn, API up with a key). Each finding is a line in watch.log, and
the place it got to in the logs is kept in watch.state.json, so the next run
carries on from there.
It stops at the first ALERT (printing the alert lines) or after --minutes, and
it never changes anything on the server.

  python3 -I apps/backend/scripts/ops/watch-local-claude.py              # watch, 110 min
  python3 -I apps/backend/scripts/ops/watch-local-claude.py --minutes 30
  python3 -I apps/backend/scripts/ops/watch-local-claude.py --once       # one look, printed

--once prints one pass (with the host check) and touches neither watch.log nor
the saved place, so it is safe while a watch is running.

Environment:
  XQ_SERVER         SSH target (default root@103.157.205.175)
  XQ_WATCH_DIR      where watch.log and watch.state.json live
                    (default ~/.xiangqi-solver/watch)
  XQ_API_CONTAINER  the Claude API's Docker container (default mc-api-test)

docs/OPERATIONS.md explains every line and alert.
"""
import argparse
import json
import os
import subprocess
import sys
import time

SERVER = os.environ.get("XQ_SERVER", "root@103.157.205.175")
WATCH_DIR = os.path.expanduser(os.environ.get("XQ_WATCH_DIR", "~/.xiangqi-solver/watch"))
CONTAINER = os.environ.get("XQ_API_CONTAINER", "mc-api-test")
STATE = os.path.join(WATCH_DIR, "watch.state.json")
LOG = os.path.join(WATCH_DIR, "watch.log")
LOW_MEMORY_MB = 800
HOST_EVERY = 5  # passes, one a minute

# Runs on the server (python3 -I - <out offset> <err offset> <host 0|1> <container>).
# Conversation ids leave the server only as the first 8 hex of their SHA-256.
REMOTE = r'''
import hashlib, json, os, re, subprocess, sys, urllib.request
OUT, ERR = "/root/.pm2/logs/xiangqi-backend-out.log", "/root/.pm2/logs/xiangqi-backend-error.log"
out_off, err_off, host, container = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3] == "1", sys.argv[4]
ansi = re.compile(r"\x1b\[[0-9;]*m")
nest = re.compile(r"^\[Nest\] \d+\s+- (\d\d/\d\d/\d{4}, \d{1,2}:\d\d:\d\d [AP]M)\s+(\w+) \[(\w+)\] (.*)$")
h = lambda s: hashlib.sha256(s.encode()).hexdigest()[:8] if s else "-"

def new_lines(path, off):
    size = os.path.getsize(path)
    if off < 0 or size < off:  # first run, or the log was rotated or flushed
        off = size if off < 0 else 0
    with open(path, "rb") as f:
        f.seek(off)
        data = f.read()
    end = data.rfind(b"\n") + 1
    return [l.decode("utf-8", "replace") for l in data[:end].splitlines()], off + end

lines, out_new = new_lines(OUT, out_off)
for raw in lines:
    m = nest.match(ansi.sub("", raw))
    if not m:
        continue
    when, lvl, ctx, msg = m.groups()
    if msg.startswith("Local Claude request completed: "):
        j = json.loads(msg.split(": ", 1)[1])
        print("READ", when, j.get("elapsedMs"), h(j.get("conversationId")), (j.get("serverTiming") or "")[:200])
    elif ctx == "AiService" and "falling back" in msg:
        print("ALERT FALLBACK", when, msg[:300])
    elif ctx == "AiService" and (msg.startswith("Hedge: ") or "has not answered after" in msg or " failed after " in msg):
        # The hedge (AI_LOCAL_VISION_HEDGE_MS): a slow read also asked the cloud.
        # Its warnings are a failure on one side: the cloud's, or a late local one.
        print(("ALERT HEDGE " if lvl == "WARN" else "HEDGE ") + when + " " + msg[:300])
    elif ctx == "LocalVisionGate":
        print(("ALERT GATE " if lvl == "WARN" else "GATE ") + when + " " + msg[:300])
    elif ctx == "LocalClaudeGroupingCheck":
        print(("ALERT GROUPING " if lvl == "WARN" else "GROUPING ") + when + " " + msg[:300])
    elif "Starting Nest application" in msg:
        print("ALERT RESTART", when)
    elif msg.startswith("Local Claude conversation "):
        # Full (the prepared one takes over), or no read for LOCAL_CLAUDE_FRESH_AFTER_IDLE_MINUTES.
        print("ROTATION", when, h(msg.split()[3]), msg.split(" ", 4)[-1][:80])
    elif msg.startswith("Local Claude warm-up completed: "):
        # The next conversation, prepared with a device's last board (no user waited).
        j = json.loads(msg.split(": ", 1)[1])
        print("WARMUP", when, j.get("elapsedMs"), h(j.get("conversationId")), "differs", j.get("differingSquares"))
    elif msg.startswith("Local Claude warm-up failed"):
        print("ALERT WARMUP", when, msg[:300])
    elif msg.startswith("Local Claude read one board two ways"):
        print("TWOWAYS", when, msg[:200])
    elif msg.startswith("Local Claude could not"):
        print("ALERT FORGET", when, msg[:300])
lines, err_new = new_lines(ERR, err_off)
for raw in lines:
    m = nest.match(ansi.sub("", raw))
    if m and m.group(4).startswith("Local Claude failure: "):
        j = json.loads(m.group(4).split(": ", 1)[1])
        print("ALERT FAILURE", m.group(1), j.get("category"), j.get("status"), j.get("errorCode") or j.get("errorType"),
              "timedOut" if j.get("timedOut") else "", str(j.get("message"))[:200])
if host:
    try:
        with urllib.request.urlopen("http://127.0.0.1:3000/api/health", timeout=5) as r:
            code = r.status
    except Exception as e:
        code = type(e).__name__
    mem = {l.split(":")[0]: int(l.split()[1]) for l in open("/proc/meminfo")}
    avail = mem["MemAvailable"] // 1024
    swap = (mem["SwapTotal"] - mem["SwapFree"]) // 1024
    state = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}} {{.State.Restarting}} {{.RestartCount}}",
                            container], capture_output=True, text=True).stdout.strip()
    load = open("/proc/loadavg").read().split()[0]
    # Mother Claude's own readiness: signed in, no refusal on its last turn, API up
    # with a key. No model call and no plan usage. 0 = ready, 1 = not ready (the
    # reasons on stderr), 2 = the command could not run. Skipped while the container
    # is down, which ALERT CONTAINER already reports.
    claude, why = "-", None
    if state.startswith("true false"):
        try:
            c = subprocess.run(["docker", "exec", container, "mother-claude-server", "status", "--check"],
                               capture_output=True, text=True, timeout=30)
            rc, out, err = c.returncode, c.stdout, c.stderr
        except subprocess.TimeoutExpired:
            rc, out, err = "timeout", "", ""
        left = re.search(r"\(([^()]*\bleft)\)", out)
        claude = ("ready" if rc == 0 else "NOT-READY") + (f" ({left.group(1)})" if left else "")
        if rc != 0:
            why = f"status --check exit {rc}: " + (" ".join(err.split()) or "no reason given")
    print("HOST", f"health={code} avail={avail}MB swap={swap}MB load={load} container={state!r} claude={claude!r}")
    if code != 200:
        print("ALERT HEALTH", code)
    if avail < LOW_MB:
        print("ALERT MEMORY", f"{avail} MB available")
    if not state.startswith("true false"):
        print("ALERT CONTAINER", repr(state))
    if why:
        print("ALERT CLAUDE", re.sub(r"[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}", "<email>", why)[:300])
print("OFFSETS", out_new, err_new)
'''.replace("LOW_MB", str(LOW_MEMORY_MB))


def look(offsets, host):
    """One pass on the server: the lines it printed, and the new offsets."""
    try:
        res = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", SERVER,
             f"python3 -I - {offsets['out']} {offsets['err']} {1 if host else 0} {CONTAINER}"],
            input=REMOTE, capture_output=True, text=True, timeout=90,
        )
    except subprocess.TimeoutExpired:
        return ["WATCH ssh timed out"], offsets
    lines, new = [], offsets
    for line in res.stdout.strip().splitlines():
        if line.startswith("OFFSETS "):
            _, o, e = line.split()
            new = {"out": int(o), "err": int(e)}
        else:
            lines.append(line)
    if not res.stdout.strip():
        lines.append(f"WATCH no answer from the server ({res.stderr.strip()[:120]})")
    return lines, new


def main():
    parser = argparse.ArgumentParser(description="Read-only watch of production's Local Claude reads.")
    parser.add_argument("--minutes", type=float, default=110, help="stop after this long (default 110)")
    parser.add_argument("--once", action="store_true", help="one pass, printed; no log, no saved place")
    args = parser.parse_args()

    saved = json.load(open(STATE)) if os.path.exists(STATE) else None
    if args.once:
        lines, _ = look(saved or {"out": -1, "err": -1}, host=True)
        print("\n".join(lines))
        return
    os.makedirs(WATCH_DIR, exist_ok=True)
    # A first run starts at the logs' current end rather than replaying their history.
    offsets = saved or {"out": -1, "err": -1}
    start, passes = time.time(), 0
    while time.time() - start < args.minutes * 60:
        lines, offsets = look(offsets, host=passes % HOST_EVERY == 0)
        if offsets.get("out", -1) >= 0:
            with open(STATE, "w") as f:
                json.dump(offsets, f)
        stamp = time.strftime("%H:%M:%S", time.gmtime())
        with open(LOG, "a") as f:
            for line in lines:
                f.write(f"{stamp} {line}\n")
        alerts = [line for line in lines if line.startswith("ALERT")]
        if alerts:
            print("\n".join(alerts), flush=True)
            sys.exit(0)
        passes += 1
        time.sleep(60)
    print(f"REARM: no alerts in {args.minutes:g} minutes", flush=True)


if __name__ == "__main__":
    main()
