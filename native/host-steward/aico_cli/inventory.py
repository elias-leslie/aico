"""`st aico roots` and `st aico sessions`: catalog tables, snapshots, watches, and formatting."""

from __future__ import annotations

import argparse
import dataclasses
import json
import math
import re
import signal
import sys
import threading
import time
import typing
from urllib.parse import quote

from aico_cli.collector import (
    Collector,
    ResolvedCollector,
    emit_json,
    emit_unless_stopped,
    failed,
    watch,
)
from aico_cli.protocol import (
    CONTROL,
    KEY,
    SECRET,
    TOOL_SLUG,
    WATCH_DOC,
    WIDGET,
    Stopped,
    Unavailable,
    socket_path,
    tether_socket,
)

# Tether's words for an agent with work still running (session-engine adapters/contract.ts).
BACKGROUND_SHELLS = "background shells running"
MAIN_TURN_OVER = "main turn over, background work running"
ROOTS_TITLE_WIDTH = 44
ROOTS_STATE_WIDTH = 24


def age_label(ms: object, now_ms: int) -> str:
    """How long ago, short: 40s, 12m, 2h, 3d, rounded as packages/shared/src/time.ts is. Unknown is a dash."""
    if not isinstance(ms, int) or ms <= 0:
        return "-"
    seconds = max(0, (now_ms - ms) // 1000)
    if seconds < 60:
        return f"{seconds}s"
    minutes = (seconds + 30) // 60
    if minutes < 60:
        return f"{minutes}m"
    if minutes < 2880:
        return f"{(minutes + 30) // 60}h"
    return f"{minutes // 1440}d"


def state_label(session: dict | None, status: object) -> str:
    """A root's state in a few words: its agent's state, and what an idle one still has going."""
    if status != "running" or session is None:
        return status if isinstance(status, str) else "unknown"
    state = session.get("state")
    state = state if isinstance(state, str) else "unknown"
    detail = session.get("stateDetail")
    if state == "idle" and detail == BACKGROUND_SHELLS:
        return "idle, shells running"
    if state == "idle" and session.get("waitingOn"):
        return "idle, waiting"
    if state == "working" and detail == MAIN_TURN_OVER:
        return "working, background"
    if state == "blocked" and isinstance(detail, str):
        return f"blocked: {detail}"[:ROOTS_STATE_WIDTH]
    return state


def context_label(report: dict) -> str:
    """Context fill: a percent, tokens when the model's window is unknown, a dash when nothing is known."""
    if isinstance(report.get("contextPercent"), int):
        return f"{report['contextPercent']}%"
    if isinstance(report.get("contextTokens"), int):
        return f"{report['contextTokens'] // 1000}k"
    return "-"


def last_activity(session: dict | None) -> int:
    """When the agent last did something by its own clock, or Tether last saw its state change; 0: unknown."""
    times = [(session or {}).get(key) for key in ("stateAgentAt", "stateAt")]
    return max((value for value in times if isinstance(value, int)), default=0)


def session_report(collector: Collector, socket_name: str, widget: object) -> dict:
    """Tether's report on a session (its last message, context fill). Best effort: {} when it can't say."""
    if not isinstance(widget, str) or not re.fullmatch(WIDGET, widget):
        return {}
    try:
        status, data = collector.receipt(socket_name, f"/v1/sessions/{widget}/report", timeout=2)
    except (Unavailable, Stopped):
        return {}
    return data if status == 200 else {}


def roots_table(args: argparse.Namespace) -> int:
    """The default `st aico roots`: request id, title, state, context, last activity. No pane reads."""
    collector = Collector(args.root_socket, args.owner_socket, "", time.monotonic() + 10, threading.Event())
    try:
        if args.request_id:
            status, root = collector.receipt(args.root_socket, f"/v1/roots/{quote(args.request_id)}", timeout=2)
            if status == 404:
                print(f"no root named {args.request_id}", file=sys.stderr)
                return 1
            roots = [root] if status == 200 else None
        else:
            status, catalog = collector.receipt(args.root_socket, "/v1/roots?ended=0", timeout=2)
            roots = catalog.get("roots") if status == 200 else None
        if not isinstance(roots, list):
            raise Unavailable("catalog_unavailable")
        status, listing = collector.receipt(args.owner_socket, "/v1/sessions", timeout=2)
        items = listing.get("items") if status == 200 else None
        sessions = {item.get("id"): item for item in items or [] if isinstance(item, dict)}
        now_ms = int(time.time() * 1000)
        rows = []
        for root in sorted((r for r in roots if isinstance(r, dict) and isinstance(r.get("requestId"), str)),
                           key=lambda r: last_activity(sessions.get(r.get("hostIdentity"))), reverse=True):
            session = sessions.get(root.get("hostIdentity"))
            title = (session or {}).get("displayTitle")
            title = title if isinstance(title, str) else "-"
            if isinstance(name := (session or {}).get("agentName"), str) and re.fullmatch("[A-Za-z]+", name):
                title = f"{name} · {title}"
            if len(title) > ROOTS_TITLE_WIDTH:
                title = title[:ROOTS_TITLE_WIDTH - 1] + "…"
            where = f" @{root['host']}" if isinstance(root.get("host"), str) else ""
            report = session_report(collector, args.owner_socket, root.get("hostIdentity")) if session else {}
            rows.append((root["requestId"] + where, title, state_label(session, root.get("status")),
                         context_label(report), age_label(last_activity(session), now_ms)))
    except (Unavailable, Stopped) as error:
        print(f"roots unavailable: {error}", file=sys.stderr)
        return 1
    if not rows:
        print("no roots running")
        return 0
    table = [("REQUEST", "TITLE", "STATE", "CTX", "LAST"), *rows]
    widths = [max(len(row[column]) for row in table) for column in range(4)]
    try:
        for row in table:
            print("  ".join(cell.ljust(width) for cell, width in zip(row, widths)) + "  " + row[4])
    except BrokenPipeError:
        pass
    return 0


def roots_main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="st aico roots", description=WATCH_DOC)
    parser.add_argument("request_id", nargs="?", help="exact retained Aico catalog request ID")
    parser.add_argument("--json", action="store_true", help="each root's pinned identity and terminal chrome, as JSON")
    parser.add_argument("--watch", type=float, help="change-only JSONL seconds, >0 and <=3600")
    parser.add_argument("--interval", type=float, default=2, help="poll seconds, >=0.1")
    parser.add_argument("--root-socket", type=socket_path, default=tether_socket())
    parser.add_argument("--owner-socket", type=socket_path, default=tether_socket())
    args = parser.parse_args(argv)
    if args.request_id and not re.fullmatch(KEY, args.request_id):
        parser.error("invalid request ID")
    if (args.watch is not None and (not math.isfinite(args.watch) or not 0 < args.watch <= 3600)
            or not math.isfinite(args.interval) or args.interval < .1):
        parser.error("invalid watch or interval bound")
    if args.watch is None and not args.json:
        return roots_table(args)
    cancel = threading.Event()
    handlers = {s: signal.signal(s, lambda *_: cancel.set()) for s in (signal.SIGINT, signal.SIGTERM)}
    discovery = Collector(args.root_socket, args.owner_socket, "",
                          time.monotonic() + (args.watch if args.watch is not None else 10), cancel)
    try:
        resolved, unavailable = discovery.discover(args.request_id)
        collector = ResolvedCollector(discovery, resolved)
        if args.watch is None:
            records = [{**dataclasses.asdict(pin), **({"host": child.remote[0]} if child.remote else {}),
                        **collector.sample(pin)} for pin, child in resolved]
            rows = records + unavailable
            emit_json(collector, {"owner": "aico", "roots": [{**row, "context": "unknown"}
                                                             for row in rows]})
            return int(any(failed(row) for row in records + unavailable))
        for record in unavailable:
            emit_json(collector, {"event": "baseline", **record})
        if not resolved or any(row["identity"] == "changed" for row in unavailable):
            return int(any(failed(row) for row in unavailable))
        outcome = watch(collector, [pin for pin, _ in resolved], args.interval, 3,
                        lambda record: emit_json(collector, record))
        return int(any(failed(row) for row in unavailable)
                   or outcome in ("identity_changed", "observation_failures"))
    except Unavailable as error:
        emit_unless_stopped(discovery, {"owner": "aico", "observation": "unavailable", "reason": str(error)})
        return 1
    except Stopped:
        # No capture or partial identity is emitted when discovery hits its bound.
        return 0 if cancel.is_set() or args.watch is not None else 1
    except BrokenPipeError:
        cancel.set()
        return 0
    finally:
        for s, handler in handlers.items():
            signal.signal(s, handler)


def session_inventory_item(item: object) -> dict:
    """Project catalog metadata only; never infer ownership from a root list."""
    if not isinstance(item, dict):
        raise Unavailable("sessions_receipt_unqualified")
    data = typing.cast(dict[str, object], item)
    checks = {"id": WIDGET, "ownershipId": KEY, "tool": TOOL_SLUG}
    optional = {"coordinatorId": WIDGET, "rootRequestId": KEY}
    if (any(not isinstance(value := data.get(key), str) or not re.fullmatch(pattern, value)
            for key, pattern in checks.items())
            or any((value := data.get(key)) is not None and (not isinstance(value, str)
                    or not re.fullmatch(pattern, value)) for key, pattern in optional.items())
            or (data.get("projectId") is not None and not isinstance(data.get("projectId"), str))
            or type(data.get("coordinator")) is not bool
            or data.get("status") not in ("running", "pending", "uncertain", "legacy")
            or data.get("state") not in ("working", "idle", "blocked", "unknown")
            or data.get("origin") not in ("aico", "a-term", "cli", "root")):
        raise Unavailable("sessions_receipt_unqualified")
    title = data.get("displayTitle", data.get("label"))
    if not isinstance(title, str):
        raise Unavailable("sessions_receipt_unqualified")
    project = data.get("projectId")
    name = data.get("agentName")
    return {"widgetId": data["id"], "ownershipId": data["ownershipId"],
            **({"agentName": name} if isinstance(name, str) and re.fullmatch("[A-Za-z]+", name) else {}),
            "coordinator": data["coordinator"], "coordinatorId": data.get("coordinatorId"),
            "rootRequestId": data.get("rootRequestId"), "tool": data["tool"],
            "projectId": CONTROL.sub("", SECRET.sub("[redacted]", project)) if isinstance(project, str) else None,
            "title": CONTROL.sub("", SECRET.sub("[redacted]", title)),
            "origin": data["origin"], "status": data["status"], "state": data["state"]}


def sessions_main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="st aico sessions", description=(
        "List all Tether catalog sessions, including ordinary/unlinked Aico widgets and roots. "
        "Read-only metadata: exact widget ID, ownership/coordinator, tool, project/title and state. "
        "Includes retained sessions with no visible window; ended sessions are omitted by the owner."))
    parser.add_argument("--project", help="only this project's sessions")
    parser.add_argument("--owner-socket", type=socket_path, default=tether_socket())
    args = parser.parse_args(argv)
    collector = Collector("", args.owner_socket, "", time.monotonic() + 10, threading.Event())
    try:
        status, data = collector.receipt(args.owner_socket, "/v1/sessions", timeout=2)
        if status != 200 or not isinstance(data.get("items"), list):
            raise Unavailable("sessions_unavailable")
        items = [session_inventory_item(item) for item in data["items"]]
        if len({item["widgetId"] for item in items}) != len(items):
            raise Unavailable("sessions_receipt_unqualified")
        if args.project:
            items = [item for item in items if item["projectId"] == args.project]
        emit_json(collector, {"owner": "aico", "source": "tether", "items": items})
        return 0
    except (Unavailable, Stopped) as error:
        print(json.dumps({"owner": "aico", "observation": "unavailable",
                          "reason": str(error) if isinstance(error, Unavailable) else "deadline"}))
        return 1
    except BrokenPipeError:
        return 0
