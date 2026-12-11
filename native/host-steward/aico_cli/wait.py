"""`st aico wait`, `st aico waits`, and `st aico nudge` commands."""

from __future__ import annotations

import argparse
import datetime
import os
import re
import shutil
import signal
import sys
import threading
import time
import typing

from aico_cli.collector import Collector, emit_json, emit_unless_stopped
from aico_cli.protocol import (
    WIDGET,
    Refused,
    Stopped,
    Unavailable,
    caller_widget_id,
    socket_path,
    tether_socket,
)
from aico_cli.watch_wake import wake_main

WAIT_ID = r"[0-9a-f]{12}"
WAIT_REF = r"[A-Za-z0-9][A-Za-z0-9._:-]{0,99}"
WAIT_KEY = r"[A-Za-z0-9][A-Za-z0-9._:-]{0,63}"
CODEX_THREAD = r"[0-9A-Za-z-]{8,64}"
WAIT_UNTILS = ("finished", "idle", "blocked", "ended")
# Tether API with the pull kinds and POST /v1/waits/check; an older one refuses the kind.
WAIT_KINDS_API = 17
# Tether API with `st aico wait cmd` (kind cmd: a watcher command run as a transient unit).
WAIT_CMD_API = 18
WAIT_IDLE_API = 36
# A cmd wait's ref: Tether makes it; its unit is aico-wait-<ref>.
CMD_REF = r"[0-9a-f]{12}"
# A cmd wait gives up after this long unless --timeout says otherwise.
CMD_DEFAULT_MINUTES = 360
# An aico deploy's job id (packages/ops/src/deploy.ts); `wait job` on one waits on `aico deploy wait ID`.
AICO_DEPLOY_JOB = r"aico-[0-9a-f]{12}"
# kind -> (its --until choices, the ref pattern, the ref help) (packages/tether/src/wait-kinds.ts).
PULL_WAITS = {
    "idle": (("idle",), "local", "all local agent sessions"),
    "job": (("done",), r"[0-9a-f]{8,32}",
            "a service job id (8+ hex; st service rebuild --detach) or an aico deploy id (aico-<12 hex>)"),
    "reply": (("acked", "closed"), r"[0-9a-f]{6,12}", "a request you sent with st sessions send (its id)"),
    "ask": (("answered",), r"[0-9a-f]{12}", "an owner ask id (tether ask create)"),
    "host": (("connected",), r"[a-z0-9][a-z0-9-]{0,63}", "a remote host name (st aico placement)"),
}
# GET /v1/waits/:id?wait= holds at most this long (packages/tether/src/waits.ts LONG_POLL_MAX_SECONDS).
WAIT_POLL_SECONDS = 55
# A --block client keeps asking through a Tether restart this long before it gives up.
WAIT_UNREACHABLE_SECONDS = 120
# Tether's largest waitMaxMinutes (30 days), plus room: a --block client never outlives its wait.
WAIT_CLIENT_SECONDS = 31 * 86400
WAIT_REFUSALS = {
    "wait_unsupported": ("this session does not take wait lines (waits need a Claude Code, Codex, Pi, "
                         "or Antigravity session); outside one, use --block"),
    "cmd_unavailable": "Tether could not record the command to run; see journalctl --user -u tether@default",
    "not_main_agent": ("you are not this session's main agent, so the line would reach it instead of you; "
                       "use --block in a background shell"),
    "self_wait": "a session cannot wait on itself",
    "too_many_waits": "this session already has its maximum number of armed waits; cancel one first",
    "not_found": "no such session, job, request, ask, host, command or wait",
    "wait_kind_unsupported": "this Tether is older than that wait kind; it arrives with the next aico rebuild",
    "not_armed": "that wait is already over (fired, timed out or cancelled)",
    "key_conflict": "this session already has an armed wait with that key on another session or --until; use another key",
    "waits_unavailable": "waits are off on this Tether",
}

WAIT_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)

WAIT_HELP = """usage: st aico wait KIND ...   each takes --help (st aico wait session --help)
  session ID|REQ [--until finished|idle|blocked|ended]   a session
  idle                                                   all local agents idle, no background shells
  job ID                                                 a service job
  reply ID [--until acked|closed]                        a request you sent (st sessions send)
  ask ID                                                 an owner ask
  host NAME                                              a host connecting
  cmd [options] -- ARGV...                               your own watcher command; exit 0 is ready
  time WHEN NOTE                                         a follow-up truly about time
  get WAIT [--block] | cancel WAIT                       one wait you set
st aico waits [--recent] lists yours.
Options: --timeout 2h, --note T, --key K, --block.
A wait returns at once with state armed, then you get one line in this session when it is ready, over
or timed out; end your turn meanwhile. --block holds the command until then instead (for subagents and
agents outside Aico)."""


class WaitInterrupted(Exception):
    pass


def wait_minutes(value: str) -> int:
    """Minutes for 2h, 30m, 1h30m or 3d."""
    match = re.fullmatch(r"(?:(\d{1,2})d)?(?:(\d{1,4})h)?(?:(\d{1,6})m)?", value)
    if not match or not any(match.groups()):
        raise argparse.ArgumentTypeError("expected a span such as 30m, 2h, 1h30m or 3d")
    days, hours, minutes = (int(part or 0) for part in match.groups())
    total = days * 1440 + hours * 60 + minutes
    if total < 1:
        raise argparse.ArgumentTypeError("expected at least 1m")
    return total


def wait_item(wait: dict) -> dict:
    def local(value: object) -> str | None:
        return (datetime.datetime.fromtimestamp(value / 1000).astimezone().isoformat(timespec="minutes")
                if isinstance(value, int) else None)
    item = {key: wait.get(key) for key in ("id", "kind", "ref", "host", "until", "note", "key", "state", "outcome",
                                           "line")}
    item["deadline"] = local(wait.get("deadline"))
    if wait.get("firedAt") is not None:
        item["over"] = local(wait.get("firedAt"))
    observed = wait.get("observed")
    if isinstance(observed, dict):
        item["observed"] = {key: observed.get(key) for key in ("state", "detail", "title")}
    if wait.get("waiter") is None:
        item["blocking"] = True
    return item


def wait_interrupted(*_: object) -> typing.NoReturn:
    raise WaitInterrupted()


def wait_cancel_quietly(socket_name: str, wait_id: str) -> None:
    """Cancel the wait this --block client armed, ignoring further signals while it does."""
    previous = {s: signal.signal(s, signal.SIG_IGN) for s in WAIT_SIGNALS}
    try:
        Collector("", socket_name, "", time.monotonic() + 5, threading.Event()).receipt(
            socket_name, f"/v1/waits/{wait_id}", timeout=2, method="DELETE")
    except (Unavailable, Stopped):
        pass
    finally:
        for s, handler in previous.items():
            signal.signal(s, handler)


def wait_block(collector: Collector, socket_name: str, wait: dict) -> int:
    """Hold until the wait is over and print its line: 0 ready, 4 the session ended first (gone),
    3 timed out, 1 cancelled, 2 Tether unreachable. A signal cancels a wait with no session waiter
    (one this command armed), never a session's own wait."""
    wait_id = wait["id"]
    unreachable_since: float | None = None
    try:
        while wait.get("state") == "armed":
            asked = time.monotonic()
            try:
                status, data = collector.receipt(socket_name, f"/v1/waits/{wait_id}?wait={WAIT_POLL_SECONDS}",
                                                 timeout=WAIT_POLL_SECONDS + 10)
            except Stopped:
                print(f"gave up holding; wait {wait_id} may still be armed. "
                      f"Ask again: st aico wait get {wait_id} --block", file=sys.stderr)
                return 2
            except Unavailable:
                now = time.monotonic()
                unreachable_since = unreachable_since or now
                if now - unreachable_since > WAIT_UNREACHABLE_SECONDS:
                    print(f"Tether is unreachable; wait {wait_id} may still be armed. "
                          f"Ask again: st aico wait get {wait_id} --block", file=sys.stderr)
                    return 2
                time.sleep(2)
                continue
            unreachable_since = None
            if status != 200:
                print(f"wait {wait_id}: {data.get('error', 'unavailable')}", file=sys.stderr)
                return 1
            wait = data
            if wait.get("state") == "armed" and time.monotonic() - asked < 1:
                time.sleep(1)  # Tether answered at once (shutting down): don't spin.
    except WaitInterrupted:
        if wait.get("waiter") is None:
            wait_cancel_quietly(socket_name, wait_id)
            print(f"stopped; wait {wait_id} cancelled", file=sys.stderr)
        else:
            print(f"stopped; wait {wait_id} is still armed for its session", file=sys.stderr)
        return 130
    if wait.get("state") == "cancelled":
        print(f"wait {wait_id} was cancelled", file=sys.stderr)
        return 1
    print(wait.get("line") or f"wait {wait_id} is {wait.get('state')}", flush=True)
    return {"timed_out": 3}.get(wait.get("state"), 4 if wait.get("outcome") == "gone" else 0)


def wait_api(kind: str) -> int:
    return {"cmd": WAIT_CMD_API, "idle": WAIT_IDLE_API}.get(kind, WAIT_KINDS_API)


def kinds_api(collector: Collector, control: str, needed: int = WAIT_KINDS_API) -> bool:
    """Whether Tether takes the pull kinds and the nudge (API 17), or `cmd` (API 18). Tether not
    answering raises Unavailable, as the call it guards would: unreachable, not old."""
    status, data = collector.receipt(control, "/v1/version", timeout=5)
    version = data.get("apiVersion")
    return status == 200 and isinstance(version, int) and version >= needed


def nudge_main(argv: list[str]) -> int:
    """`st aico nudge KIND REF`: ask Tether to re-read the waits on REF now (a hint, no outcome)."""
    parser = argparse.ArgumentParser(prog="st aico nudge", description=(
        "Tell Tether the thing a wait reads may have changed, so it looks now instead of at its next "
        "minute. A hint only: it carries no outcome and changes nothing else."))
    parser.add_argument("kind", choices=("session", *PULL_WAITS, "cmd"))
    parser.add_argument("ref")
    parser.add_argument("--owner-socket", type=socket_path, default=tether_socket())
    args = parser.parse_args(argv)
    if args.kind == "cmd":
        pattern, what = CMD_REF, "a cmd wait's ref (12 hex: the ref of st aico wait cmd)"
    elif args.kind == "session":
        pattern, what = WAIT_REF, "a session id or a root request id"
    else:
        pattern, what = PULL_WAITS[args.kind][1], PULL_WAITS[args.kind][2]
    if not re.fullmatch(pattern, args.ref):
        parser.error(f"expected {what}")
    collector = Collector("", args.owner_socket, "", time.monotonic() + 10, threading.Event())
    output: dict = {"owner": "aico", "operation": "nudge", "kind": args.kind, "ref": args.ref}
    try:
        if not kinds_api(collector, args.owner_socket, wait_api(args.kind)):
            raise Refused("wait_kind_unsupported")
        status, data = collector.receipt(args.owner_socket, "/v1/waits/check",
                                         {"kind": args.kind, "ref": args.ref}, timeout=5)
        if status != 200:
            raise Refused(data.get("error") if isinstance(data.get("error"), str) else "wait_unavailable")
        output.update(applied=True, armed=data.get("armed"))
        emit_json(collector, output)
        return 0
    except (Unavailable, Stopped) as error:
        reason = str(error) if isinstance(error, Unavailable) else "deadline"
        output.update(applied=False if isinstance(error, Refused) else None, reason=reason)
        if reason in WAIT_REFUSALS:
            output["detail"] = WAIT_REFUSALS[reason]
        emit_unless_stopped(collector, output)
        return 1
    except BrokenPipeError:
        return 0


def wait_deploy_argv(argv: list[str], job: str) -> list[str]:
    """`wait job` on an aico deploy, as the `wait cmd` that waits for it."""
    # An aico deploy has no service job file; its own CLI waits for it and exits 0 only on success.
    rest = [a for a in argv[1:] if a != job]
    if "--until" in rest:
        del rest[rest.index("--until"):rest.index("--until") + 2]
    # The command stays until this wait's own timeout: its default would report a running deploy as over.
    span = next((rest[i + 1] for i, a in enumerate(rest[:-1]) if a == "--timeout"), None)
    try:
        minutes = wait_minutes(span) if span else CMD_DEFAULT_MINUTES
    except argparse.ArgumentTypeError:
        minutes = CMD_DEFAULT_MINUTES  # the cmd parser below refuses the bad span
    return ["cmd", *rest, "--", shutil.which("aico") or "aico", "deploy", "wait", job,
            "--timeout", str(int(minutes * 60))]


def wait_parser(operation: str, pull: tuple | None, arming: bool) -> argparse.ArgumentParser:
    prog = "st aico waits" if operation == "list" else f"st aico wait {operation}"
    parser = argparse.ArgumentParser(prog=prog, description=(
        "Wait for a session (finished, idle, blocked, ended), a service job (done), a request you sent "
        "(acked, closed), an owner ask (answered), all local agents (idle) or a host (connected), or run a bounded watcher command (cmd: Tether runs it as the "
        "idle-weight user unit aico-wait-<ref>; exit 0 is ready, anything else failed): you get one line "
        "when it is ready, over or timed out, and nothing after a cancel. Lanes you launch report on their "
        "own; use this for anything else you wait on. Subagents and agents outside Aico: --block."))
    parser.add_argument("--widget-id", default=caller_widget_id())
    parser.add_argument("--owner-socket", type=socket_path, default=tether_socket())
    if pull is not None:
        if operation == "idle":
            parser.description = (
                "Wake this session when all local agents are idle. Active swarms, subagents, background "
                "shells, blocked agents and unknown agent states keep the wait open. A plain shell or "
                "remote session does not count. --block excludes the calling session."
            )
            parser.set_defaults(ref="local")
        else:
            parser.add_argument("ref", help=pull[2])
        parser.add_argument("--until", choices=pull[0], default=pull[0][0])
    if operation == "session":
        parser.add_argument("ref", help="the session id (eight hex characters) or its root request id")
        parser.add_argument("--until", choices=WAIT_UNTILS, default="finished",
                            help=("finished (default): it ended a turn after your last send to it (else its launch, "
                                  "else this wait) and has no waits or shells of its own left; use it after root "
                                  "send. idle: it is idle now, even before a message you just sent starts"))
    if arming:
        parser.add_argument("--timeout", type=wait_minutes, metavar="SPAN",
                            help=("give up after this long, stop the command and say so (default 6h)"
                                  if operation == "cmd" else
                                  "give up after this long and say so (default 24h, at most 7d)"))
        parser.add_argument("--note", help="your words, shown on the line (at most 200 characters)")
        parser.add_argument("--key", help="the same key from this session returns the wait already set")
    if arming or operation == "get":
        parser.add_argument("--block", action="store_true", help=(
            "hold this command until the wait is over and print the line (exit 0 ready, 4 it was over "
            "first (ended, gone, closed without an answer, the command failed), 3 timed out, 1 cancelled, 2 Tether unreachable, 130 interrupted, which cancels a wait it "
            "armed); for subagents and agents outside Aico, run it in a background shell"))
    if operation == "get":
        parser.add_argument("wait_id")
    if operation == "cancel":
        parser.add_argument("wait_id", nargs="*", help="wait IDs from st aico waits")
        parser.add_argument("--note", dest="cancel_note", metavar="TEXT",
                            help="also every armed wait of this session whose note contains TEXT")
    if operation == "list":
        parser.add_argument("--recent", action="store_true", help="also waits that ended in the last day")
    return parser


def wait_check_args(parser: argparse.ArgumentParser, args: argparse.Namespace, operation: str, pull: tuple | None,
                    arming: bool, command: list[str]) -> tuple[str | None, bool]:
    """Refuse what the parser can't; returns the waiting session and whether this command holds until it's over."""
    if operation == "cmd":
        args.ref = None
        if not command or not command[0]:
            parser.error("expected the command after --")
        if len(command) > 64 or any(len(part) > 4096 or "\0" in part for part in command) \
                or sum(len(part) for part in command) > 16384:
            parser.error("the command is too long (at most 64 words, 16 KB)")
        if args.timeout is None:
            args.timeout = CMD_DEFAULT_MINUTES
    widget = args.widget_id if isinstance(args.widget_id, str) and re.fullmatch(WIDGET, args.widget_id) else None
    block = getattr(args, "block", False)
    if operation == "cancel" and not args.wait_id and not args.cancel_note:
        parser.error("expected a wait ID or --note TEXT")
    if ((arming or operation == "list") or (operation == "cancel" and args.cancel_note)) and widget is None and not block:
        parser.error("expected --widget-id or AICO_WIDGET_ID with exactly eight lowercase hex characters"
                     + ("; outside an Aico session use --block" if arming else ""))
    wanted = [args.wait_id] if operation == "get" else args.wait_id if operation == "cancel" else []
    if not all(re.fullmatch(WAIT_ID, wait_id) for wait_id in wanted):
        parser.error("expected a wait ID from st aico waits (12 lowercase hex characters)")
    if arming:
        if operation != "cmd" and not re.fullmatch(WAIT_REF if pull is None else pull[1], args.ref):
            parser.error("expected a session id or a root request id" if pull is None else f"expected {pull[2]}")
        if args.key is not None and not re.fullmatch(WAIT_KEY, args.key):
            parser.error("--key: letters, digits and . _ : - (at most 64)")
        if args.key is not None and block:
            parser.error("--key needs a session wait; with --block, ask again with st aico wait get WAIT_ID --block")
        if args.note is not None and not 0 < len(args.note.strip()) <= 200:
            parser.error("--note: one line, at most 200 characters")
    return widget, block


def wait_refusal(data: dict) -> Refused:
    return Refused(data.get("error") if isinstance(data.get("error"), str) else "wait_unavailable")


# Each operation fills output and returns None, or returns the exit code when it printed its own.
def wait_arm(collector: Collector, args: argparse.Namespace, operation: str, pull: tuple | None, command: list[str],
             widget: str | None, block: bool, output: dict) -> int | None:
    if operation == "cmd":
        if not kinds_api(collector, args.owner_socket, WAIT_CMD_API):
            raise Refused("wait_kind_unsupported")
        payload: dict = {"kind": "cmd", "argv": command, "cwd": os.getcwd(), "until": "succeeded"}
    else:
        if pull is not None and not kinds_api(collector, args.owner_socket, wait_api(operation)):
            raise Refused("wait_kind_unsupported")
        payload = {"kind": operation, "ref": args.ref, "until": args.until}
    if block:
        payload.update(waiter=None, by=widget)
    else:
        payload["waiter"] = widget
        thread = os.environ.get("CODEX_THREAD_ID", "")
        if re.fullmatch(CODEX_THREAD, thread):
            payload["thread"] = thread
    for name, field in (("timeout", "timeoutMinutes"), ("note", "note"), ("key", "key")):
        if getattr(args, name) is not None:
            payload[field] = getattr(args, name)
    try:
        status, data = collector.receipt(args.owner_socket, "/v1/waits", payload, timeout=10)
    except WaitInterrupted:
        print("stopped before the wait was armed; if it was, it times out on its own", file=sys.stderr)
        return 130
    if status >= 500:
        raise Unavailable(data.get("error") if isinstance(data.get("error"), str) else "wait_unavailable")
    if status not in (200, 201):
        if isinstance(data.get("field"), str):
            output["field"] = data["field"]
        if isinstance(data.get("max"), int):
            output["max"] = data["max"]
        raise wait_refusal(data)
    if block:
        return wait_block(collector, args.owner_socket, data)
    output.update(applied=True, created=data.get("created") is True, wait=wait_item(data))
    if data.get("created") is True and data.get("state") != "armed":
        output["note"] = "already over: its line is on the way to this session"
    elif data.get("state") == "armed":
        output["note"] = "armed, not over: you get one line in this session when it is"
    return None


def wait_get(collector: Collector, args: argparse.Namespace, block: bool, output: dict) -> int | None:
    status, data = collector.receipt(args.owner_socket, f"/v1/waits/{args.wait_id}", timeout=5)
    if status != 200:
        raise wait_refusal(data)
    if block:
        return wait_block(collector, args.owner_socket, data)
    output["wait"] = wait_item(data)
    return None


def wait_cancel(collector: Collector, args: argparse.Namespace, widget: str | None, output: dict) -> int | None:
    targets = list(args.wait_id)
    if args.cancel_note:
        status, data = collector.receipt(args.owner_socket, f"/v1/sessions/{widget}/waits", timeout=5)
        if status != 200 or not isinstance(data.get("items"), list):
            raise wait_refusal(data)
        targets += [item["id"] for item in data["items"]
                    if isinstance(item, dict) and item.get("state") == "armed"
                    and args.cancel_note in str(item.get("note") or "") and item.get("id") not in targets]
    if len(targets) == 1 and not args.cancel_note:
        status, data = collector.receipt(args.owner_socket, f"/v1/waits/{targets[0]}", timeout=5,
                                         method="DELETE")
        if status != 200:
            if isinstance(data.get("state"), str):
                output["state"] = data["state"]
            raise wait_refusal(data)
        output.update(applied=True, waitId=targets[0], detail="cancelled; no line will be sent")
    else:
        cancelled, not_cancelled = [], []
        for wait_id in targets:
            try:
                status = collector.receipt(args.owner_socket, f"/v1/waits/{wait_id}", timeout=5, method="DELETE")[0]
            except Unavailable:
                status = None
            (cancelled if status == 200 else not_cancelled).append(wait_id)
        output.update(applied=not not_cancelled, cancelled=cancelled, notCancelled=not_cancelled,
                      detail=(f"cancelled {len(cancelled)} of {len(targets)}; no line will be sent for those"
                              if targets else "no armed wait of this session has that note"))
        if not_cancelled:
            emit_json(collector, output)
            return 1
    return None


def wait_list(collector: Collector, args: argparse.Namespace, widget: str | None, output: dict) -> int | None:
    route = f"/v1/sessions/{widget}/waits" + ("?recent=1" if args.recent else "")
    status, data = collector.receipt(args.owner_socket, route, timeout=5)
    if status != 200 or not isinstance(data.get("items"), list):
        raise wait_refusal(data)
    output.update(widgetId=widget, items=[wait_item(item) for item in data["items"] if isinstance(item, dict)])
    return None


def wait_main(argv: list[str]) -> int:
    """`st aico wait session|idle|job|reply|ask|host|cmd|time|get|cancel` and `st aico waits`."""
    operation = argv[0] if argv else ""
    if operation == "time":
        return wake_main(["set", *argv[1:]])
    if operation not in ("session", *PULL_WAITS, "cmd", "get", "cancel", "list"):
        asked = operation in ("--help", "-h")
        print(WAIT_HELP, file=sys.stdout if asked else sys.stderr)
        return 0 if asked else 2
    if operation == "job" and (deploys := [a for a in argv[1:] if re.fullmatch(AICO_DEPLOY_JOB, a)]):
        argv = wait_deploy_argv(argv, deploys[0])
        operation = "cmd"
    pull = PULL_WAITS.get(operation)
    command: list[str] = []
    options = argv[1:]
    if operation == "cmd":
        # Everything after the first -- is the command, untouched.
        asked = bool({"--help", "-h"} & set(options[:options.index("--")] if "--" in options else options))
        if asked or "--" not in options:
            print("usage: st aico wait cmd [--timeout 6h] [--note T] [--key K] [--block] -- ARGV...",
                  file=sys.stdout if asked else sys.stderr)
            return 0 if asked else 2
        cut = options.index("--")
        options, command = options[:cut], options[cut + 1:]
    arming = operation in ("session", "cmd") or pull is not None
    parser = wait_parser(operation, pull, arming)
    args = parser.parse_args(options)
    widget, block = wait_check_args(parser, args, operation, pull, arming, command)
    collector = Collector("", args.owner_socket, "", time.monotonic() + WAIT_CLIENT_SECONDS, threading.Event())
    output: dict = {"owner": "aico", "operation": "waits" if operation == "list" else f"wait {operation}"}
    # With --block a signal cancels the wait this command arms (wait_block).
    previous = {s: signal.signal(s, wait_interrupted) for s in WAIT_SIGNALS} if block else {}
    try:
        if arming:
            code = wait_arm(collector, args, operation, pull, command, widget, block, output)
        elif operation == "get":
            code = wait_get(collector, args, block, output)
        elif operation == "cancel":
            code = wait_cancel(collector, args, widget, output)
        else:
            code = wait_list(collector, args, widget, output)
        if code is not None:
            return code
        emit_json(collector, output)
        return 0
    except (Unavailable, Stopped) as error:
        reason = str(error) if isinstance(error, Unavailable) else "deadline"
        output.update(applied=False if isinstance(error, Refused) else None, reason=reason)
        if reason in WAIT_REFUSALS:
            output["detail"] = WAIT_REFUSALS[reason]
        elif output.get("field") == "timeoutMinutes":
            most = output.get("max", 10080)
            output["detail"] = f"--timeout is at most {most // 1440}d" if most % 1440 == 0 else f"--timeout is at most {most}m"
        emit_unless_stopped(collector, output)
        return 2 if block and not isinstance(error, Refused) else 1
    except BrokenPipeError:
        return 0
    except WaitInterrupted:
        return 130
    finally:
        for s, handler in previous.items():
            signal.signal(s, handler)
