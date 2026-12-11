"""`st aico placement`, `st aico wake`, and `st aico watch` / `unwatch` commands."""

from __future__ import annotations

import argparse
import datetime
import re
import threading
import time
from urllib.parse import urlencode

from aico_cli.collector import Collector, emit_json, emit_unless_stopped
from aico_cli.protocol import (
    HOST_NAME,
    MAX_PLACEMENT_HOSTS,
    MAX_RESERVATIONS,
    POOL,
    WIDGET,
    Refused,
    Stopped,
    Unavailable,
    caller_widget_id,
    owner_endpoint,
    parse_needs,
    pool_name,
    pool_names,
    socket_path,
    tether_socket,
)

WAKE_ID = r"[0-9a-f]{12}"
WAKE_REFUSALS = {
    "wake_unsupported": "this session's tool does not report when it is idle; check-ins need Claude Code, Codex or Pi with its state known",
    "too_many_wakes": "this session already has its maximum number of check-ins; cancel one first",
    "not_found": "no such session or check-in",
}

WATCH_REFUSALS = {
    "self_watch": "a session cannot watch itself",
    "watch_cycle": "this session already reports to that lane (for example, it is your coordinator); watching it would loop",
    "lane_reports_unavailable": "lane reports are off on this Tether",
    "not_found": "no such session",
}


def wake_time(value: str, now: datetime.datetime | None = None) -> int:
    """Epoch ms for HH:MM (next occurrence), +2h / +30m / +1h30m, or ISO 8601 (local when no zone)."""
    now = now or datetime.datetime.now().astimezone()
    relative = re.fullmatch(r"\+(?:(\d{1,4})h)?(?:(\d{1,5})m)?", value)
    if relative and any(relative.groups()):
        hours, minutes = (int(part or 0) for part in relative.groups())
        return int((now + datetime.timedelta(hours=hours, minutes=minutes)).timestamp() * 1000)
    clock = re.fullmatch(r"([01]?\d|2[0-3]):([0-5]\d)", value)
    if clock:
        at = now.replace(hour=int(clock[1]), minute=int(clock[2]), second=0, microsecond=0)
        if at <= now:
            at += datetime.timedelta(days=1)
        return int(at.timestamp() * 1000)
    try:
        at = datetime.datetime.fromisoformat(value)
    except ValueError:
        raise argparse.ArgumentTypeError("expected HH:MM, +2h / +30m / +1h30m, or ISO 8601") from None
    return int((at if at.tzinfo else at.astimezone()).timestamp() * 1000)


def wake_item(wake: dict) -> dict:
    due = wake.get("dueAt")
    local = (datetime.datetime.fromtimestamp(due / 1000).astimezone().isoformat(timespec="minutes")
             if isinstance(due, int) else None)
    item = {"id": wake.get("id"), "due": local, "note": wake.get("note"), "createdBy": wake.get("createdBy")}
    if isinstance(wake.get("waitingFor"), str):
        item["waitingFor"] = wake["waitingFor"]
    return item


def placement_main(argv: list[str]) -> int:
    """Where `st aico create --host auto` would start a session with these needs now."""
    parser = argparse.ArgumentParser(prog="st aico placement", description=(
        "Show where --host auto would start a session with these needs, with each host's room or reason. "
        "Starts and reserves nothing."))
    parser.add_argument("--needs", required=True, metavar="mem=6G,cpu=2[,cap=live-ready]")
    parser.add_argument("--pool", type=pool_name, metavar="NAME", help=(
        "the placement pool to pick from (placement.json pools); default: the default pool"))
    parser.add_argument("--root-socket", type=socket_path)
    args = parser.parse_args(argv)
    try:
        needs = parse_needs(args.needs)
    except ValueError as error:
        parser.error(f"--needs: {error}")
    try:
        endpoint = owner_endpoint(args.root_socket)
    except argparse.ArgumentTypeError as error:
        parser.error(f"invalid owner transport configuration: {error}")
    query = [("mem", str(needs["memBytes"])), ("cpu", str(needs["cpu"]))]
    query += [("cap", cap) for cap in needs["caps"]]
    if args.pool is not None:
        query.append(("pool", args.pool))
    collector = Collector(endpoint, "", "", time.monotonic() + 60, threading.Event())
    try:
        status, data = collector.receipt(endpoint, f"/v1/placement?{urlencode(query)}", timeout=55)
    except (Unavailable, Stopped) as error:
        emit_unless_stopped(collector, {"status": "unavailable", "reason": str(error)})
        return 1
    if status == 400 and data.get("error") == "unknown_pool":
        emit_unless_stopped(collector, {"status": "refused", "reason": "unknown_pool", "pool": args.pool,
                                        "pools": pool_names(data.get("pools"))})
        return 1
    if status != 200 or not isinstance(data.get("hosts"), list):
        emit_unless_stopped(collector, {"status": "unavailable",
                                        "reason": data.get("error") if isinstance(data.get("error"), str) else "placement_unavailable"})
        return 1
    reservations = data.get("reservations")
    # null (an older Tether that does not report them) is "unknown", never "none held".
    reservations = ([{key: item[key] for key in ("requestId", "host", "memBytes", "cpu", "at", "state") if key in item}
                     for item in reservations[:MAX_RESERVATIONS] if isinstance(item, dict)]
                    if isinstance(reservations, list) else None)
    hosts = [{key: item[key] for key in ("host", "fits", "reason", "room", "wake") if key in item}
             for item in data["hosts"][:MAX_PLACEMENT_HOSTS] if isinstance(item, dict)
             and isinstance(item.get("host"), str) and re.fullmatch(HOST_NAME, item["host"])]
    picked = data.get("host")
    pool = data.get("pool") if isinstance(data.get("pool"), str) and re.fullmatch(POOL, data["pool"]) else None
    emit_json(collector, {"needs": needs, "pool": pool or args.pool or "default",
                          "host": picked if isinstance(picked, str) else None, "hosts": hosts,
                          "reservations": reservations})
    return 0 if isinstance(picked, str) else 1


def wake_main(argv: list[str]) -> int:
    operation = argv[0] if argv and argv[0] in ("set", "list", "cancel") else "set"
    if argv and argv[0] == operation:
        argv = argv[1:]
    parser = argparse.ArgumentParser(prog=f"st aico wake {operation}", description=(
        "Schedule a check-in on this Aico session: Tether pastes the note into the agent at the time, once it is "
        "idle. See st aico wake --help."))
    parser.add_argument("--widget-id", default=caller_widget_id())
    parser.add_argument("--owner-socket", type=socket_path, default=tether_socket())
    if operation == "set":
        parser.add_argument("time", type=wake_time)
        parser.add_argument("note")
    elif operation == "cancel":
        parser.add_argument("wake_id")
    args = parser.parse_args(argv)
    if not isinstance(args.widget_id, str) or not re.fullmatch(WIDGET, args.widget_id):
        parser.error("expected --widget-id or AICO_WIDGET_ID with exactly eight lowercase hex characters")
    if operation == "cancel" and not re.fullmatch(WAKE_ID, args.wake_id):
        parser.error("expected a check-in ID from st aico wake list (12 lowercase hex characters)")
    collector = Collector("", args.owner_socket, "", time.monotonic() + 10, threading.Event())
    route = f"/v1/sessions/{args.widget_id}/wakes"
    output: dict = {"owner": "aico", "widgetId": args.widget_id, "operation": operation}
    try:
        if operation == "set":
            status, data = collector.receipt(args.owner_socket, route, {"dueAt": args.time, "note": args.note},
                                             timeout=2)
            if status != 201:
                if data.get("field") in ("dueAt", "note"):
                    output["field"] = data["field"]
                raise Refused(data.get("error") if isinstance(data.get("error"), str) else "wake_unavailable")
            output.update(applied=True, wake=wake_item(data))
        else:
            status, data = collector.receipt(args.owner_socket, route, timeout=2)
            if status != 200 or not isinstance(data.get("items"), list):
                raise Refused(data.get("error") if isinstance(data.get("error"), str) else "wake_unavailable")
            items = [wake_item(item) for item in data["items"] if isinstance(item, dict)]
            if operation == "list":
                output["items"] = items
            else:
                if not any(item["id"] == args.wake_id for item in items):
                    raise Refused("not_found")
                status, data = collector.receipt(args.owner_socket, f"/v1/wakes/{args.wake_id}", timeout=2,
                                                 method="DELETE")
                if status != 200:
                    raise Refused(data.get("error") if isinstance(data.get("error"), str) else "wake_unavailable")
                output.update(applied=True, wakeId=args.wake_id)
        emit_json(collector, output)
        return 0
    except (Unavailable, Stopped) as error:
        reason = str(error) if isinstance(error, Unavailable) else "deadline"
        output.update(applied=False if isinstance(error, Refused) else None, reason=reason)
        if reason in WAKE_REFUSALS:
            output["detail"] = WAKE_REFUSALS[reason]
        emit_unless_stopped(collector, output)
        return 1
    except BrokenPipeError:
        return 0


def watch_main(argv: list[str], mode: str) -> int:
    """`st aico watch LANE|list` / `st aico unwatch LANE`: lane reports beyond lineage."""
    listing = mode == "watch" and argv[:1] == ["list"]
    parser = argparse.ArgumentParser(prog=f"st aico {mode}", description=(
        "Hear a lane's finished, blocked and ended reports in this session (watch), or stop hearing them "
        "(unwatch). A lane you launched reports to you already; `st aico watch list` shows your watches."))
    parser.add_argument("--widget-id", default=caller_widget_id())
    parser.add_argument("--owner-socket", type=socket_path, default=tether_socket())
    if not listing:
        parser.add_argument("lane", help="the lane's session id (eight hex characters)")
    args = parser.parse_args(argv[1:] if listing else argv)
    if not isinstance(args.widget_id, str) or not re.fullmatch(WIDGET, args.widget_id):
        parser.error("expected --widget-id or AICO_WIDGET_ID with exactly eight lowercase hex characters")
    if not listing and not re.fullmatch(WIDGET, args.lane):
        parser.error("expected the lane's session id: exactly eight lowercase hex characters")
    collector = Collector("", args.owner_socket, "", time.monotonic() + 10, threading.Event())
    route = f"/v1/sessions/{args.widget_id}/watches"
    output: dict = {"owner": "aico", "widgetId": args.widget_id, "operation": "list" if listing else mode}
    try:
        if listing:
            status, data = collector.receipt(args.owner_socket, route, timeout=2)
            if status != 200 or not isinstance(data.get("items"), list):
                raise Refused(data.get("error") if isinstance(data.get("error"), str) else "watch_unavailable")
            output["items"] = [{"lane": item.get("lane"), "mode": item.get("mode")}
                               for item in data["items"] if isinstance(item, dict)]
        else:
            status, data = collector.receipt(args.owner_socket, route, {"lane": args.lane, "mode": mode},
                                             timeout=2)
            if status != 200:
                raise Refused(data.get("error") if isinstance(data.get("error"), str) else "watch_unavailable")
            output.update(applied=True, lane=args.lane, hears=data.get("hears"))
        emit_json(collector, output)
        return 0
    except (Unavailable, Stopped) as error:
        reason = str(error) if isinstance(error, Unavailable) else "deadline"
        output.update(applied=False if isinstance(error, Refused) else None, reason=reason)
        if reason in WATCH_REFUSALS:
            output["detail"] = WATCH_REFUSALS[reason]
        emit_unless_stopped(collector, output)
        return 1
    except BrokenPipeError:
        return 0
