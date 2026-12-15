#!/usr/bin/env python3
"""Show, change or restore which Claude API the production backend reads with.

Runs ON the server, fed over SSH (nothing to install there):

  ssh root@103.157.205.175 'python3 -I - status [<key file>]' < switch-local-claude.py
  ssh root@103.157.205.175 'python3 -I - switch <key file|-> <url>' < switch-local-claude.py
  ssh root@103.157.205.175 'python3 -I - revert <backup .env>' < switch-local-claude.py

status  prints LOCAL_CLAUDE_URL, the token's fingerprint (and, given a key file,
        whether the token is that key), and every .env backup with the same.
switch  backs the .env up, then sets LOCAL_CLAUDE_URL to <url> and
        LOCAL_CLAUDE_TOKEN to the key in <key file> (- for no key).
revert  backs the current .env up too, then puts <backup .env> back in place.

Neither switch nor revert restarts anything: the backend reads .env at start, so
follow either with `pm2 restart xiangqi-backend` (docs/OPERATIONS.md).

A key is never printed, only the first 12 hex of its SHA-256. Writes are atomic
(temp file + rename) and keep the .env's mode and owner; backup folders are 700.

Environment: XQ_ENV_FILE (default /opt/xiangqi-solver/apps/backend/.env),
XQ_BACKUPS (default /opt/xiangqi-solver/backups).
"""
import glob
import hashlib
import os
import shutil
import sys
import time

ENV = os.environ.get("XQ_ENV_FILE", "/opt/xiangqi-solver/apps/backend/.env")
BACKUPS = os.environ.get("XQ_BACKUPS", "/opt/xiangqi-solver/backups")
KEYS = ("LOCAL_CLAUDE_URL", "LOCAL_CLAUDE_TOKEN")


def fingerprint(value):
    return "sha256:" + hashlib.sha256(value.encode()).hexdigest()[:12] if value else "(empty)"


def values(text):
    out = {}
    for line in text.splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            name, value = line.split("=", 1)
            out[name.strip()] = value.strip()
    return out


def describe(path):
    v = values(open(path).read())
    return f"{v.get('LOCAL_CLAUDE_URL', '(unset)')}  token {fingerprint(v.get('LOCAL_CLAUDE_TOKEN', ''))}"


def write_atomic(text):
    st = os.stat(ENV)
    tmp = ENV + ".tmp-switch"
    with open(tmp, "w") as f:
        f.write(text)
    os.chown(tmp, st.st_uid, st.st_gid)
    os.chmod(tmp, st.st_mode & 0o7777)
    os.replace(tmp, ENV)


def back_up(reason):
    folder = os.path.join(BACKUPS, time.strftime("%Y-%m-%d-%H%M%S", time.gmtime()) + f"-before-{reason}")
    os.makedirs(folder, exist_ok=True)
    os.chmod(folder, 0o700)
    shutil.copy2(ENV, os.path.join(folder, ".env"))
    return os.path.join(folder, ".env")


def read_key(key_file):
    if key_file == "-":
        return ""
    key = open(key_file).read().strip()
    if not key or "\n" in key:
        sys.exit(f"{key_file} must hold exactly one key")
    return key


def status(key_file=None):
    current = values(open(ENV).read())
    print(f"now:     {describe(ENV)}")
    if key_file:
        print(f"         token is the key in {key_file}: {current.get('LOCAL_CLAUDE_TOKEN', '') == read_key(key_file)}")
    for name in ("AI_LOCAL_VISION_PROVIDER", "AI_LOCAL_VISION_DEVICES", "AI_LOCAL_VISION_MAX_CONCURRENT"):
        print(f"         {name}={current.get(name, '(unset)')}")
    for path in sorted(glob.glob(os.path.join(BACKUPS, "*", ".env"))):
        print(f"backup:  {path}\n         {describe(path)}")


def switch(key_file, url):
    key = read_key(key_file)
    text = open(ENV).read()
    before = values(text)
    lines, seen = [], set()
    for line in text.splitlines(keepends=True):
        name = line.split("=", 1)[0].strip()
        if name == "LOCAL_CLAUDE_URL" and not line.lstrip().startswith("#"):
            line = f"LOCAL_CLAUDE_URL={url}\n"
            seen.add(name)
        elif name == "LOCAL_CLAUDE_TOKEN" and not line.lstrip().startswith("#"):
            line = f"LOCAL_CLAUDE_TOKEN={key}\n"
            seen.add(name)
        lines.append(line)
    if not text.endswith("\n"):
        lines.append("\n")
    for name, value in (("LOCAL_CLAUDE_URL", url), ("LOCAL_CLAUDE_TOKEN", key)):
        if name not in seen:
            lines.append(f"{name}={value}\n")
    backup = back_up("local-claude-switch")
    write_atomic("".join(lines))
    after = values(open(ENV).read())
    changed = sorted(k for k in set(before) | set(after) if before.get(k) != after.get(k))
    print(f"backup:  {backup}")
    print(f"was:     {describe(backup)}")
    print(f"now:     {describe(ENV)}")
    print(f"changed: {', '.join(changed) or 'nothing'}  (token is the key file's: {after.get('LOCAL_CLAUDE_TOKEN', '') == key})")
    print("next:    pm2 restart xiangqi-backend")


def revert(backup_env):
    if not os.path.isfile(backup_env):
        sys.exit(f"no such backup: {backup_env}")
    saved = back_up("local-claude-revert")
    write_atomic(open(backup_env).read())
    print(f"saved:   {saved}  (the .env as it was)")
    print(f"was:     {describe(saved)}")
    print(f"now:     {describe(ENV)}  (from {backup_env})")
    print("next:    pm2 restart xiangqi-backend")


if __name__ == "__main__":
    args = sys.argv[1:]
    if args[:1] == ["status"] and len(args) <= 2:
        status(*args[1:])
    elif args[:1] == ["switch"] and len(args) == 3:
        switch(args[1], args[2])
    elif args[:1] == ["revert"] and len(args) == 2:
        revert(args[1])
    else:
        sys.exit(__doc__)
