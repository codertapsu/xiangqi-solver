#!/usr/bin/env python3
"""Production's usage, from the backend's own usage.json. Read-only.

  python3 -I apps/backend/scripts/ops/usage-report.py             # the last 14 days
  python3 -I apps/backend/scripts/ops/usage-report.py --days 60

Days are Vietnam days. The admins' own phones (admins.json) are left out of the
users' numbers and shown apart, because their reads cost credits too. Phones leave
the server only as the first 8 hex of a SHA-256, as usage.json names them.

Environment: XQ_SERVER (default root@103.157.205.175), XQ_BACKEND (its folder).
"""
import argparse
import collections
import datetime as dt
import json
import os
import statistics
import subprocess
import sys

SERVER = os.environ.get("XQ_SERVER", "root@103.157.205.175")
BACKEND = os.environ.get("XQ_BACKEND", "/opt/xiangqi-solver/apps/backend")
VN = dt.timezone(dt.timedelta(hours=7))
# US$ per million tokens of claude-opus-5-5's fast output (2026-12): input 8, output 40, a cache
# write 2x and a cache read 0.05x the input. Standard speed is part of the Claude plan.
FAST = {"input": 8.0, "cacheWrite": 16.0, "cacheRead": 0.4, "output": 40.0}
# The free hints of a new phone, to notice a phone that reads far more than it can have.
FREE_HINTS = 10

# Runs on the server: python3 -I - <backend folder>; prints one JSON object.
REMOTE = r'''
import hashlib, json, os, re, subprocess, sys, urllib.request
data = sys.argv[1] + "/data/"
fold = lambda s: re.sub(r"[^a-z0-9._-]", "-", s.strip().lower())
name = lambda s: hashlib.sha256(fold(s).encode()).hexdigest()[:8]
admins = {name(k) for k in json.load(open(data + "admins.json")) if not k.startswith("_")}
phones = {}
for line in open(data + "installs.log"):
    try: entry = json.loads(line)
    except ValueError: continue
    if entry.get("d") == 1: phones.pop(entry["i"], None)
    elif "t" in entry: phones[entry["i"]] = entry["t"]
# A random UUID for an ID: no DRM, so most likely one of Google Play's test machines. They come
# with our uploads, and none of the 7 since 2026-12-15 has read a board (real phones: 15 of 21).
machine = lambda i: re.fullmatch(r"[0-9a-f]{8}-[0-9a-f-]{27}", i) is not None
def run(*args):
    try: return subprocess.run(args, capture_output=True, text=True, timeout=30).stdout
    except Exception as error: return str(error)
try: health = urllib.request.urlopen("http://127.0.0.1:3000/api/health", timeout=5).status
except Exception as error: health = str(error)
print(json.dumps({
    "usage": json.load(open(data + "usage.json")),
    "installs": [[name(i), t, "machine" if machine(i) else "admin" if name(i) in admins else "phone"] for i, t in phones.items()],
    "health": health,
    "claude": [l.strip() for l in run("docker", "exec", "mc-api-test", "mother-claude-server", "status").splitlines() if "until" in l],
    "disk": run("du", "-sh", os.path.dirname(os.path.dirname(sys.argv[1]))).split("\t")[0],
}))
'''


def credits(tally):
    fast = tally["tokens"].get("fast", {})
    return sum(FAST[kind] * count for kind, count in fast.items()) / 1e6


def middle(values):
    return "%.1f" % statistics.median(values) if values else "-"


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--days", type=int, default=14, help="days to list (default 14)")
    days_to_list = parser.parse_args().days
    ssh = ["ssh", "-o", "BatchMode=yes", SERVER, "python3 -I - " + BACKEND]
    answer = subprocess.run(ssh, input=REMOTE, capture_output=True, text=True, timeout=90)
    if answer.returncode != 0:
        sys.exit("Could not read the server: " + answer.stderr.strip()[-400:])
    data = json.loads(answer.stdout)
    now = dt.datetime.now(VN)
    usage = {day: entry for day, entry in data["usage"].items() if not day.startswith("_")}
    installed = {h: dt.datetime.fromisoformat(t.replace("Z", "+00:00")).astimezone(VN) for h, t, _ in data["installs"]}
    kind = {h: k for h, _, k in data["installs"]}
    new_phones = collections.Counter(installed[h].strftime("%Y-%m-%d") for h in kind if kind[h] == "phone")

    print("Usage up to %s, Vietnam time (without the admin's own phone)\n" % now.strftime("%Y-%m-%d %H:%M"))
    print("day        | phones | pictures | no board | notes | misread | cloud | failed | median, slowest | first token | credits | new phones | admin's")
    listed = [(now.date() - dt.timedelta(days=n)).isoformat() for n in range(days_to_list)]
    for day in listed:
        if day not in usage:
            print("%s | none%s" % (day, " | new phones %d" % new_phones[day] if new_phones[day] else ""))
            continue
        users, admin = usage[day]["users"], usage[day]["admin"]
        marks = "".join(users["phones"].values())
        known_phones = [phone for phone in users["phones"] if phone != "unknown"]
        print("%s | %6s | %8d | %8d | %5d | %7d | %5d | %6d | %5s, %5s s  | %9s s | %7s | %10d | %s" % (
            day, "%d%s" % (len(known_phones), "" if len(known_phones) == len(users["phones"]) else "+?"), users["reads"], marks.count("x"), users["notes"], users["misplaced"], users["cloud"], users["failed"],
            middle(users["seconds"]), "%.1f" % max(users["seconds"]) if users["seconds"] else "-", middle(users["firstToken"]), "$%.2f" % credits(users),
            new_phones[day], "%d, $%.2f" % (admin["reads"], credits(admin)) if admin["reads"] else "-"))

    total = collections.Counter()
    for entry in usage.values():
        for phone, marks in entry["users"]["phones"].items():
            total[phone] += len(marks)
    known = {phone: count for phone, count in total.items() if phone != "unknown"}
    days_of = {phone: [day for day in sorted(usage) if phone in usage[day]["users"]["phones"]] for phone in known}
    paid = [sum(credits(entry[part]) for entry in usage.values()) for part in ("users", "admin")]
    pictures = sum(entry["users"]["reads"] for entry in usage.values())
    count = collections.Counter(kind.values())
    print("\nsince %s: %d pictures by users, %d by the admin | credits $%.2f users + $%.2f admin" % (
        min(usage), pictures, sum(entry["admin"]["reads"] for entry in usage.values()), *paid))
    print("installs: %d phones (%d in the last 7 days) + %d test machines | phones that sent a picture: %d, on more than one day: %d" % (
        count["phone"], sum(kind[h] == "phone" and now - installed[h] < dt.timedelta(days=7) for h in kind), count["machine"],
        len(known), sum(len(days) > 1 for days in days_of.values())))
    many = [(phone, n) for phone, n in sorted(known.items(), key=lambda item: -item[1]) if n > FREE_HINTS + 2]
    if many:
        print("read more than their free hints: " + ", ".join("%s: %d pictures on %d day(s)" % (p, n, len(days_of[p])) for p, n in many))

    print("\nnew phones of the last 7 days: installed -> pictures per day (B a board, x no board in it)")
    for phone in sorted((h for h in kind if kind[h] == "phone" and now - installed[h] < dt.timedelta(days=7)), key=installed.get):
        seen = ["%s %s" % (day[5:], usage[day]["users"]["phones"][phone]) for day in days_of.get(phone, [])]
        print("  %s  %s -> %s" % (phone, installed[phone].strftime("%m-%d %H:%M"), ", ".join(seen) or "none"))
    print("\nserver: health %s | %s | xiangqi-solver uses %s" % (data["health"], " ".join(data["claude"]) or "no sign-in line", data["disk"]))


if __name__ == "__main__":
    main()
