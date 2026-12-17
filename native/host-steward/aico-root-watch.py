#!/usr/bin/env python3
"""Bounded owner root control and observation. Emits metadata, never terminal text.

Use `st aico roots [REQUEST_ID]` for a short table, `--json` for the pinned
terminal-chrome snapshot, or `--watch SECONDS` for bounded change-only JSONL. Discovery reads existing private catalog/owner receipts
and verifies exact tmux server/pane identity once; a watch never re-pins.
Unknown TUI profiles are reported unavailable without failing the command. Output
contains no terminal or draft text.

Explicit-pin compatibility: invoke with --root-socket, --owner-socket, --tmux-socket,
--duration SECONDS and one or more --root JSON objects containing all Pin fields.
Pins come from existing owner receipts and the exact managed tmux server identity;
this observation mode never creates, submits to, or re-pins a root. JSONL on stdout
contains initial baselines and changes only. Terminal states describe visible TUI
chrome, not whether the assigned objective is complete. No files are written.
"""

from __future__ import annotations

import argparse
import dataclasses
import difflib
import importlib
import math
import signal
import sys
import threading
import time
import types
from pathlib import Path

# Keep sibling `aico_cli` importable when invoked or loaded via importlib from any cwd.
# Inside an installed zipapp, Python places the archive on sys.path[0] automatically.
_HERE = Path(__file__).resolve().parent
if (_HERE / "aico_cli").is_dir() and str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

# Cohesive sub-modules under native/host-steward/aico_cli/:
#   protocol   — constants, exceptions, Pin, socket/label/needs/prompt validation
#   chrome     — Codex/Claude/Pi terminal-chrome classification & shell detection
#   collector  — Unix-socket HTTP receipt client, tmux collector, watch loop, JSONL output
#   providers  — launch policy table, model/quota/credential preflight, instructions
#   admin      — `st aico admin` fail-closed capability check and bounded stdin reader
#   widget     — `st aico widget` inspection, mutations, and coordinator transfer
#   inventory  — `st aico roots` table/snapshot/watch and `st aico sessions`
#   root       — `st aico root` status, report, title, end, send, and rewind
#   create     — `st aico create` validation, launch pipeline, and receipt checks
#   watch_wake — `st aico placement`, `st aico wake`, and `st aico watch`/`unwatch`
#   wait       — `st aico wait`, `st aico waits`, and `st aico nudge`
_protocol = importlib.import_module("aico_cli.protocol")
_chrome = importlib.import_module("aico_cli.chrome")
_collector = importlib.import_module("aico_cli.collector")
_providers = importlib.import_module("aico_cli.providers")
_admin = importlib.import_module("aico_cli.admin")
_widget = importlib.import_module("aico_cli.widget")
_inventory = importlib.import_module("aico_cli.inventory")
_root = importlib.import_module("aico_cli.root")
_create = importlib.import_module("aico_cli.create")
_watch_wake = importlib.import_module("aico_cli.watch_wake")
_wait = importlib.import_module("aico_cli.wait")

_SUBMODULES = (
    _protocol,
    _chrome,
    _collector,
    _providers,
    _admin,
    _widget,
    _inventory,
    _root,
    _create,
    _watch_wake,
    _wait,
)

# Re-export every public symbol from the sub-modules (plus stdlib modules tests
# monkeypatch on the facade) so direct importers keep 100% of their surface.
for _stdlib in ("http", "os", "shutil", "socket", "subprocess"):
    globals()[_stdlib] = importlib.import_module(_stdlib)
for _mod in _SUBMODULES:
    for _name, _value in vars(_mod).items():
        if not _name.startswith("_") and not isinstance(_value, types.ModuleType):
            globals()[_name] = _value


COMMANDS = ("create", "wait", "waits", "roots", "root", "sessions", "watch", "unwatch", "wake",
            "nudge", "widget", "placement", "admin")

AICO_HELP = f"""Usage: st aico <command> ...   each takes --help (st aico create --help)
  create REQ "PROMPT" --tool T --work-role R --project P --project-root PATH   start an agent session
  root status|report|end REQ    its state, its last message, end it (more: st aico root --help)
  roots                         sessions started from Aico, as a table
  sessions [--project P]        every live session as JSON
  remote list|status|exec|shell|agent|reboot   direct machine access (st aico remote --help)
  wait KIND [ID]                wait for idle agents, a session, job, reply, ask or host
All commands: {'|'.join(COMMANDS)}"""


def retired_window_verb(argv: list[str]) -> bool:
    """`layout`, `widget position`, `root position` and `root show` had a desktop window to work on."""
    return bool(argv) and (argv[0] == "layout" or (argv[0] == "widget" and argv[1:2] == ["position"])
                           or (argv[0] == "root" and argv[1:2] in (["position"], ["show"])))


def unknown_command(verb: str) -> int:
    """Bare or mistyped `st aico X`: list the commands instead of the raw watch flags."""
    near = difflib.get_close_matches(verb, COMMANDS, n=1) if verb else []
    hint = f"unknown command {verb}" + (f" (did you mean {near[0]}?)" if near else "") + "\n" if verb else ""
    print(f"{hint}{AICO_HELP}", file=sys.stderr)
    return 2


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if retired_window_verb(argv):
        print(_protocol.WINDOWS_RETIRED, file=sys.stderr)
        return 2
    if argv and argv[0] == "sessions":
        return _inventory.sessions_main(argv[1:])
    if argv and argv[0] == "roots":
        return _inventory.roots_main(argv[1:])
    if argv and argv[0] == "admin":
        return _admin.admin_main(argv[1:])
    if argv and argv[0] == "create":
        return _create.create_main(argv[1:])
    if argv and argv[0] == "widget":
        return _widget.widget_main(argv[1:])
    if argv and argv[0] == "root":
        return _root.root_main(argv[1:])
    if argv and argv[0] == "wake":
        return _watch_wake.wake_main(argv[1:])
    if argv and argv[0] in ("watch", "unwatch"):
        return _watch_wake.watch_main(argv[1:], argv[0])
    if argv and argv[0] == "wait":
        return _wait.wait_main(argv[1:])
    if argv and argv[0] == "waits":
        return _wait.wait_main(["list", *argv[1:]])
    if argv and argv[0] == "nudge":
        return _wait.nudge_main(argv[1:])
    if argv and argv[0] == "placement":
        return _watch_wake.placement_main(argv[1:])
    if not argv or not argv[0].startswith("-"):
        return unknown_command(argv[0] if argv else "")
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "owner", "tmux"):
        parser.add_argument(f"--{name}-socket", required=True, type=_protocol.socket_path)
    parser.add_argument("--root", action="append", required=True,
                        help="JSON: " + ", ".join(f.name for f in dataclasses.fields(_protocol.Pin)))
    parser.add_argument("--duration", required=True, type=float, help="seconds, >0 and <=3600")
    parser.add_argument("--interval", type=float, default=2, help="seconds, >=0.1")
    parser.add_argument("--max-failures", type=int, default=3, help="consecutive failures per root")
    args = parser.parse_args(argv)
    if (not math.isfinite(args.duration) or not 0 < args.duration <= 3600
            or not math.isfinite(args.interval) or args.interval < .1
            or not 1 <= args.max_failures <= 10):
        parser.error("invalid duration, interval, or failure bound")
    try:
        pins = [_protocol.Pin.parse(value) for value in args.root]
    except (ValueError, TypeError):
        parser.error("invalid --root JSON or identity; see --help for exact fields")
    if len(set(pins)) != len(pins) or len({p.requestId for p in pins}) != len(pins):
        parser.error("duplicate roots")
    if len({p.tmuxServerId for p in pins}) != 1:
        parser.error("all roots in one invocation must share the explicit tmux server")
    cancel = threading.Event()
    handlers = {s: signal.signal(s, lambda *_: cancel.set()) for s in (signal.SIGINT, signal.SIGTERM)}
    collector = _collector.Collector(args.root_socket, args.owner_socket, args.tmux_socket,
                                     time.monotonic() + args.duration, cancel)
    try:
        outcome = _collector.watch(collector, pins, args.interval, args.max_failures,
                                   lambda record: _collector.emit_json(collector, record))
        return 1 if outcome in ("identity_changed", "observation_failures") else 0
    except BrokenPipeError:
        cancel.set()
        return 0
    finally:
        for s, handler in handlers.items():
            signal.signal(s, handler)


class _FacadeModule(types.ModuleType):
    """Propagate monkeypatches on the facade module into the owning sub-modules."""

    def __setattr__(self, name: str, value: object) -> None:
        super().__setattr__(name, value)
        for mod in _SUBMODULES:
            if name in mod.__dict__:
                setattr(mod, name, value)


_SELF = sys.modules.get(__name__)
if _SELF is not None:
    _SELF.__class__ = _FacadeModule


if __name__ == "__main__":
    raise SystemExit(main())
