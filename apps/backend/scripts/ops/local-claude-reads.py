#!/usr/bin/env python3
"""Summarize production's Local Claude reads between two UTC times. Read-only.

  python3 -I apps/backend/scripts/ops/local-claude-reads.py --from 2026-12-14T19:48
  python3 -I apps/backend/scripts/ops/local-claude-reads.py --from 2026-12-13T06:49 --to 2026-12-14T19:41 --lines

Pulls the backend's Local Claude lines from the server's PM2 logs over SSH and
prints, for answered reads, the backend's time by position in the conversation
(the first read, reads 2-14, reads 15-20), the Server-Timing breakdown when the
API sends one, and every failure, cloud fallback, hedge (AI_LOCAL_VISION_HEDGE_MS),
rotation, pause and grouping warning in the window. --lines also prints the lines themselves, as TSV.

Positions count from the window's start: a conversation already running at
--from starts at 1 there, so start windows at a switch or restart for exact
positions. Conversation ids leave the server only as the first 8 hex of their
SHA-256; the lines hold no device ids or keys.

Environment: XQ_SERVER (default root@103.157.205.175).
"""
import argparse
import datetime as dt
import os
import re
import subprocess
import sys

SERVER = os.environ.get("XQ_SERVER", "root@103.157.205.175")

# Runs on the server: python3 -I - <from ISO> <to ISO>; prints TSV.
REMOTE = r'''
import datetime as dt, hashlib, json, re, sys
lo, hi = dt.datetime.fromisoformat(sys.argv[1]), dt.datetime.fromisoformat(sys.argv[2])
ansi = re.compile(r"\x1b\[[0-9;]*m")
nest = re.compile(r"^\[Nest\] \d+\s+- (\d\d/\d\d/\d{4}, \d{1,2}:\d\d:\d\d [AP]M)\s+(\w+) \[(\w+)\] (.*)$")
h = lambda s: hashlib.sha256(s.encode()).hexdigest()[:8] if s else "-"
clean = lambda s: s.replace("\t", " ")
for path in ("/root/.pm2/logs/xiangqi-backend-out.log", "/root/.pm2/logs/xiangqi-backend-error.log"):
    with open(path, errors="replace") as f:
        for raw in f:
            m = nest.match(ansi.sub("", raw.rstrip("\n")))
            if not m:
                continue
            stamp, lvl, ctx, msg = m.groups()
            when = dt.datetime.strptime(stamp, "%m/%d/%Y, %I:%M:%S %p")
            if not lo <= when <= hi:
                continue
            iso = when.isoformat()
            if msg.startswith("Local Claude request completed: "):
                j = json.loads(msg.split(": ", 1)[1])
                where = "server" if "127.0.0.1" in j.get("baseUrl", "") else "tunnel"
                print("\t".join(["read", iso, str(j.get("elapsedMs")), h(j.get("conversationId")), where,
                                 clean(j.get("serverTiming") or "")]))
            elif msg.startswith("Local Claude conversation "):
                print("\t".join(["rotation", iso, "-", h(msg.split()[3]), "-", clean(msg.split(" ", 4)[-1][:100])]))
            elif msg.startswith("Local Claude warm-up completed: "):
                j = json.loads(msg.split(": ", 1)[1])
                print("\t".join(["warmup", iso, str(j.get("elapsedMs")), h(j.get("conversationId")), "-",
                                 clean(f"differs {j.get('differingSquares')} {j.get('serverTiming') or ''}")]))
            elif msg.startswith(("Local Claude warm-up failed", "Local Claude read one board two ways")):
                print("\t".join([f"{ctx}:{lvl}", iso, "-", "-", "-", clean(msg[:200])]))
            elif msg.startswith("Local Claude failure: "):
                j = json.loads(msg.split(": ", 1)[1])
                why = f"{j.get('category')} {j.get('status', '')} {j.get('errorCode') or j.get('errorType') or ''}"
                print("\t".join(["failure", iso, str(j.get("elapsedMs", "-")), "-", "-",
                                 clean(f"{why} {'timedOut ' if j.get('timedOut') else ''}{str(j.get('message', ''))[:120]}")]))
            elif ctx == "AiService" and "falling back" in msg:
                print("\t".join(["fallback", iso, "-", "-", "-", clean(msg[:200])]))
            elif ctx == "AiService" and (msg.startswith("Hedge: ") or "has not answered after" in msg
                                         or " failed after " in msg):
                print("\t".join(["hedge", iso, "-", "-", "-", clean(msg[:200])]))
            elif ctx in ("LocalVisionGate", "LocalClaudeGroupingCheck") or msg.startswith("Local Claude could not"):
                print("\t".join([f"{ctx}:{lvl}", iso, "-", "-", "-", clean(msg[:200])]))
            elif "Starting Nest application" in msg:
                print("\t".join(["restart", iso, "-", "-", "-", "-"]))
'''


def pct(values, p):
    s = sorted(values)
    return s[max(0, min(len(s) - 1, round(p / 100 * (len(s) - 1))))]


def seconds(ms):
    return f"{ms / 1000:.1f} s"


def main():
    parser = argparse.ArgumentParser(description="Summarize production's Local Claude reads.")
    parser.add_argument("--from", dest="start", required=True, help="UTC start, e.g. 2026-12-14T19:48")
    parser.add_argument("--to", dest="end", default=None, help="UTC end (default: now)")
    parser.add_argument("--lines", action="store_true", help="also print the lines as TSV")
    args = parser.parse_args()
    start = dt.datetime.fromisoformat(args.start)
    end = dt.datetime.fromisoformat(args.end) if args.end else dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)

    res = subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", SERVER,
         f"python3 -I - {start.isoformat()} {end.isoformat()}"],
        input=REMOTE, capture_output=True, text=True, timeout=180,
    )
    if res.returncode != 0:
        sys.exit(f"the server did not answer: {res.stderr.strip()[:300]}")
    rows = [line.split("\t") for line in res.stdout.splitlines() if line]
    rows.sort(key=lambda r: r[1])
    if args.lines:
        print("\n".join("\t".join(r) for r in rows) + "\n")

    reads = [r for r in rows if r[0] == "read"]
    position, groups, timing = {}, {"first": [], "2-14": [], "15-20": []}, {"first": [], "2-14": [], "15-20": []}
    for r in reads:
        position[r[3]] = position.get(r[3], 0) + 1
        n = position[r[3]]
        group = "first" if n == 1 else ("2-14" if n <= 14 else "15-20")
        groups[group].append(int(r[2]))
        fields = {m.group(1): int(m.group(2)) for m in re.finditer(r"(\w+);dur=(\d+)", r[5] if len(r) > 5 else "")}
        if fields:
            fields["cold"] = "starting Claude Code" in r[5]
            timing[group].append(fields)

    where = sorted({r[4] for r in reads})
    print(f"{start:%Y-%m-%d %H:%M} to {end:%Y-%m-%d %H:%M} UTC: {len(reads)} answered reads "
          f"in {len(position)} conversation{'' if len(position) == 1 else 's'} (via {', '.join(where) or '-'})")
    for group, values in groups.items():
        if not values:
            print(f"  {group:6s} n=0")
            continue
        line = f"  {group:6s} n={len(values):<4d} median {seconds(pct(values, 50))}, slowest 5% {seconds(pct(values, 95))}, max {seconds(max(values))}"
        parts = [f"{k} {pct([t[k] for t in timing[group] if k in t], 50)} ms"
                 for k in ("ttft", "gen", "total") if any(k in t for t in timing[group])]
        if parts:
            colds = sum(1 for t in timing[group] if t.get("cold"))
            parts.append(f"{colds} of {len(timing[group])} started Claude Code")
            line += "\n           Server-Timing medians: " + ", ".join(parts)
        print(line)
    other = [r for r in rows if r[0] != "read"]
    print(f"other lines: {len(other)}" + ("" if other else " (no failures, fallbacks, hedges, rotations, pauses or restarts)"))
    for r in other:
        print(f"  {r[1]}  {r[0]:28s} {r[3] if r[3] != '-' else ''} {r[5] if len(r) > 5 else ''}"[:240])


if __name__ == "__main__":
    main()
