"""`st aico root`: status, report, title, end, send, and rewind for one retained root."""

from __future__ import annotations

import argparse
import re
import threading
import time
from pathlib import Path

from aico_cli.admin import admin_stdin
from aico_cli.collector import Collector, emit_json, emit_unless_stopped
from aico_cli.inventory import age_label, context_label, last_activity, session_report, state_label
from aico_cli.protocol import (
    CAPTURE_LIMIT,
    COORD_DOC_ROUTE,
    END_BY_API,
    END_BY_HEADER_API,
    GENERATION,
    HOST_NAME,
    KEY,
    PROMPT_BYTES,
    ROOT_IDENTITY,
    SEND_FROM_API,
    WIDGET,
    Ended,
    IdentityChanged,
    Pin,
    Refused,
    Stopped,
    Unavailable,
    applied,
    caller_widget_id,
    launch_deferral,
    owner_endpoint,
    owner_reply,
    prompt_error,
    reason_detail,
    socket_path,
    surface_identity,
    tether_socket,
)
from aico_cli.widget import view_payload

# How much of a lane's last message `root status` carries; `root report` prints it all.
STATUS_MESSAGE_CHARS = 1500

ROOT_STATUS_HELP = (
    "status: running until the session ends. state: what its agent is doing: starting or unknown (just "
    "started, not read yet); working; idle (finished its turn, its answer is lastMessage); blocked "
    "(waiting, see waitingOn). model: the one it last used, null until its first reply.")

# Tether's rewind refusals (POST /v1/sessions/:id/rewind).
REWIND_REFUSALS = {"rewind_refused", "rewind_unsupported", "no_rewind_target", "agent_busy",
                   "rewind_target_unreadable", "already_rewound"}


def exit_words(agent_exit: object) -> str:
    """How the root's agent ended, as Tether's pane supervisor recorded it."""
    if isinstance(agent_exit, dict):
        if type(agent_exit.get("status")) is int:
            return f" with status {agent_exit['status']}"
        if isinstance(agent_exit.get("signal"), str) and re.fullmatch(r"[A-Z]{2,8}", agent_exit["signal"]):
            return f" on signal {agent_exit['signal']}"
    return ""


def last_words(screen: bytes) -> str | None:
    """The last line the pane shows above its shell prompt: usually why the agent stopped."""
    for line in reversed(screen.decode(errors="replace").splitlines()):
        text = re.sub(r"[^\x20-\x7e]", "", line).strip()
        if text and not text.endswith(("$", "#", "%", ">")):
            return text[:300]
    return None


def agent_view(collector: Collector, request_id: str, tool: object, agent_exit: object = None) -> dict:
    """Whether the agent in a running root's pane is still there.

    The root record says the session runs; it stays running after the agent exits
    (a failed credential check, an unknown model, a crash) and the pane falls back
    to the shell. Reads the pane's foreground command, on the root's host too, and
    when the agent is gone, its exit status and the last line it left. Best effort:
    a root that can't be reached or read says nothing."""
    try:
        resolved, _ = collector.discover(request_id)
        for pin, child in resolved:
            if not isinstance(pin, Pin):
                continue
            child.owners(pin)
            if child.agent_exited(child.pane(pin)):
                view = {"agent": "exited",
                        "detail": f"{tool} exited{exit_words(agent_exit)}; this root's session is back at the shell"}
                try:
                    reason = last_words(child.command(["capture-pane", "-p", "-t", pin.paneId], CAPTURE_LIMIT))
                except Unavailable:
                    reason = None
                return {**view, "reason": reason} if reason else view
            return {"agent": "running"}
    except (Unavailable, IdentityChanged, Ended, ValueError, TypeError, argparse.ArgumentTypeError):
        pass
    return {}


def root_descriptor(data: dict, request_id: str) -> dict:
    """Project only a qualified exact retained-root identity and status."""
    host = data.get("hostIdentity")
    locator = data.get("surfaceLocator")
    generation = data.get("generation")
    state = data.get("status")
    if (data.get("requestId") != request_id
            or not surface_identity(data.get("owner"), host, locator)
            or not isinstance(data.get("logicalSessionId"), str)
            or not re.fullmatch(KEY, data["logicalSessionId"])
            or state not in ("running", "pending", "uncertain", "ended")
            or generation is not None and (not isinstance(generation, str)
                                           or not re.fullmatch(GENERATION, generation))
            or state == "running" and generation is None
            or state == "ended" and generation is not None):
        raise Unavailable("root_receipt_unqualified")
    # A root on a remote host: the hub tags the answer with the host's name.
    named = {"host": data["host"]} if isinstance(data.get("host"), str) and re.fullmatch(HOST_NAME, data["host"]) else {}
    return {**{key: data[key] for key in (*ROOT_IDENTITY, "generation", "status")}, **named, **launch_deferral(data)}


def session_view(collector: Collector, socket_name: str, widget: str) -> dict:
    """The session's descriptor, or {} when this computer's Tether can't say."""
    try:
        status, data = collector.receipt(socket_name, f"/v1/sessions/{widget}", timeout=2)
    except Unavailable:
        return {}
    return data if status == 200 else {}


def anchor_window(anchor: object) -> str | None:
    """The Aico window an agent's process runs in, from its environment; the same reading as the hook's widgetFor."""
    pid = str(anchor).partition(":")[0]
    if not pid.isdigit():
        return None
    try:
        environ = Path(f"/proc/{pid}/environ").read_bytes()
    except OSError:
        return None
    for entry in environ.split(b"\0"):
        if entry.startswith(b"AICO_WIDGET_ID="):
            return entry.partition(b"=")[2].decode(errors="replace")
    return None


def agent_id_of(collector: Collector, socket_name: str, session: dict) -> str | None:
    """The agent id `st sessions send` shows for a session's agent, once it has started and registered.

    An agent registers within a second of starting, well before Tether learns its resume id, so its window counts too.
    """
    resume, window = session.get("resumeId"), session.get("id")
    if not resume and not window:
        return None
    try:
        status, data = collector.receipt(socket_name, COORD_DOC_ROUTE, timeout=2)
    except Unavailable:
        return None
    doc = data.get("doc") if status == 200 else None
    identities = doc.get("identities") if isinstance(doc, dict) else None
    if not isinstance(identities, dict):
        return None
    found = [(str(row.get("last")), agent) for agent, row in identities.items() if isinstance(row, dict) and (
        (resume and row.get("session") == resume)
        or (window and row.get("main") and anchor_window(row.get("anchor")) == window))]
    return max(found)[1] if found else None


def lane_view(collector: Collector, socket_name: str, widget: str) -> dict:
    """What `root status` adds for a running root: its agent's state and last words. Best effort."""
    session = session_view(collector, socket_name, widget)
    if not session:
        return {}
    view = {key: session.get(key) for key in ("displayTitle", "state", "stateDetail", "waitingOn", "doing")}
    view["lastActivityAt"] = last_activity(session) or None
    if isinstance(name := session.get("agentName"), str) and re.fullmatch("[A-Za-z]+", name):
        view["agentName"] = name
    view["agentId"] = agent_id_of(collector, socket_name, session)
    report = session_report(collector, socket_name, widget)
    view["context"] = context_label(report)
    view["model"] = report.get("model")
    # Idle with nothing said and no model yet: it has not begun, not finished.
    if view.get("state") == "idle" and report and not report.get("text") and not report.get("model"):
        view["state"] = "starting"
    text = report.get("text")
    if isinstance(text, str):
        view["lastMessage"] = text[:STATUS_MESSAGE_CHARS]
        if len(text) > STATUS_MESSAGE_CHARS:
            view["lastMessageCut"] = True
    return view


def root_report(collector: Collector, socket_name: str, pinned: dict) -> str:
    """`st aico root report`: one head line, then the agent's last message as it wrote it."""
    widget = pinned["hostIdentity"]
    session = session_view(collector, socket_name, widget)
    report = session_report(collector, socket_name, widget)
    now_ms = int(time.time() * 1000)
    title = session.get("displayTitle")
    if isinstance(name := session.get("agentName"), str) and re.fullmatch("[A-Za-z]+", name):
        title = f"{name} · {title or pinned['requestId']}"
    head: list[str] = [title if isinstance(title, str) else str(pinned["requestId"]),
                       state_label(session or None, pinned["status"])]
    if context_label(report) != "-":
        head.append(f"context {context_label(report)}")
    if last_activity(session):
        head.append(f"last activity {age_label(last_activity(session), now_ms)} ago")
    text = report.get("text")
    if isinstance(text, str) and text:
        return " · ".join(head) + "\n\n" + text
    # A message may still come only while it runs; say what to do about that.
    return " · ".join(head) + "\n\n" + ("(no message from its agent to show)" if pinned["status"] == "ended" else
        f"(no message from its agent yet; st aico wait session {pinned['requestId']} tells you when it finishes)")


def send_origin(collector: Collector, control: str, target: str, session: dict,
                min_api: int = SEND_FROM_API) -> str | None:
    """The calling session for inject `from` (or End `endedBy`), only when it is another session and Tether
    (at `min_api` or later) takes the field.
    Never to a session on another host: the hub forwards the body to that host's Tether, which may be older."""
    sender = caller_widget_id()
    if not sender or not re.fullmatch(WIDGET, sender) or sender == target or session.get("host"):
        return None
    try:
        status, data = collector.receipt(control, "/v1/version", timeout=1)
    except Unavailable:
        return None
    version = data.get("apiVersion")
    return sender if status == 200 and isinstance(version, int) and version >= min_api else None


def root_send(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    """Queue one follow-up into the exact running root the caller pinned.

    The caller's generation must still be the root's and its Tether session's;
    Tether's inject route fences it again under the lifecycle lock and sends one
    bracketed paste plus Enter, which a busy harness queues as steering. Delivered
    means the pane received it, not that the agent consumed it. Never retried."""
    if args.generation is not None and not re.fullmatch(GENERATION, args.generation):
        parser.error("--generation expects the root's exact SHA-256 generation")
    if args.stdin and args.text is not None:
        parser.error("conflicting follow-up options")
    try:
        endpoint = owner_endpoint(args.root_socket)
        control = args.owner_socket or socket_path(tether_socket())
    except argparse.ArgumentTypeError as error:
        parser.error(f"invalid owner transport configuration: {error}")
    collector = Collector(endpoint, control, "", time.monotonic() + 10, threading.Event())
    text = args.text
    if args.stdin:
        try:
            text = admin_stdin(collector)
        except (ValueError, Stopped):
            parser.error(f"invalid follow-up; expected <={PROMPT_BYTES} UTF-8 bytes without framing controls")
    if (problem := prompt_error(text)) is not None:
        parser.error(problem.replace("prompt", "follow-up").replace("PROMPT", "TEXT"))
    output: dict = {"owner": "aico", "requestId": args.request_id, "operation": "send"}
    sent = False
    try:
        status, data = collector.receipt(endpoint, f"/v1/roots/{args.request_id}")
        owner_reply(status, data, "root_receipt_unqualified")
        pinned = root_descriptor(data, args.request_id)
        output.update(pinned)
        widget = pinned["hostIdentity"]
        if pinned["status"] != "running" or not re.fullmatch(WIDGET, widget):
            raise Refused("workload_unavailable")
        generation = args.generation or pinned["generation"]
        if pinned["generation"] != generation:
            raise Refused("stale_generation")
        # The root's host session must be the same workload before any input.
        status, session = collector.receipt(control, f"/v1/sessions/{widget}", timeout=1)
        owner_reply(status, session, "session_receipt_unqualified")
        if session.get("id") != widget or session.get("generation") != generation:
            raise Refused("stale_generation")
        payload = {"generation": generation, "text": text, "mode": "paste", "submit": True}
        # The sender: a wait it sets on this root counts turns from this send.
        if (sender := send_origin(collector, control, widget, session)) is not None:
            payload["from"] = sender
        sent = True
        status, data = collector.receipt(control, f"/v1/sessions/{widget}/inject", payload, timeout=5)
        owner_reply(status, data, "send_receipt_unqualified")
        if data.get("generation") != generation or data.get("delivered") is not True:
            raise Unavailable("send_receipt_unqualified")
        output.update(applied=True, delivered=True, bytes=len(text.encode("utf-8")))
        emit_json(collector, output)
        return 0
    except (Unavailable, Stopped) as error:
        output.update(reason=str(error) if isinstance(error, Unavailable) else "deadline",
                      applied=applied(sent, error))
        if isinstance(error, Unavailable) and error.detail:
            output["detail"] = error.detail
        emit_unless_stopped(collector, output)
        return 1
    except BrokenPipeError:
        return 0


def root_rewind(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    """Rewind the exact running Claude Code root to before the prompt its standing model switch
    names (the lane line's "rewind it"), conversation only: Tether drives the root's own rewind
    menu, reading each screen back before the next key, and refuses when one does not match.
    The prompt's text is not put back: send the reworded turn with root send. Never retried."""
    if args.generation is not None and not re.fullmatch(GENERATION, args.generation):
        parser.error("--generation expects the root's exact SHA-256 generation")
    try:
        endpoint = owner_endpoint(args.root_socket)
        control = args.owner_socket or socket_path(tether_socket())
    except argparse.ArgumentTypeError as error:
        parser.error(f"invalid owner transport configuration: {error}")
    collector = Collector(endpoint, control, "", time.monotonic() + 70, threading.Event())
    output: dict = {"owner": "aico", "requestId": args.request_id, "operation": "rewind"}
    sent = False
    try:
        status, data = collector.receipt(endpoint, f"/v1/roots/{args.request_id}")
        owner_reply(status, data, "root_receipt_unqualified")
        pinned = root_descriptor(data, args.request_id)
        output.update(pinned)
        widget = pinned["hostIdentity"]
        if pinned["status"] != "running" or not re.fullmatch(WIDGET, widget) or pinned["generation"] is None:
            raise Refused("workload_unavailable")
        generation = args.generation or pinned["generation"]
        if pinned["generation"] != generation:
            raise Refused("stale_generation")
        status, session = collector.receipt(control, f"/v1/sessions/{widget}", timeout=1)
        owner_reply(status, session, "session_receipt_unqualified")
        if session.get("id") != widget or session.get("generation") != generation:
            raise Refused("stale_generation")
        sent = True
        status, data = collector.receipt(control, f"/v1/sessions/{widget}/rewind", {"generation": generation},
                                         timeout=60)
        if status == 409 and data.get("error") in REWIND_REFUSALS:
            # Nothing applied, or the menu was closed again: which step and why.
            step = data.get("step") if isinstance(data.get("step"), str) else None
            words = reason_detail(data.get("reason"))
            raise Refused(data["error"], reason_detail(f"{step}: {words}") if step and words else words)
        owner_reply(status, data, "rewind_receipt_unqualified")
        if data.get("generation") != generation or data.get("rewound") is not True:
            raise Unavailable("rewind_receipt_unqualified")
        output.update(applied=True, rewound=True, generation=generation)
        if isinstance(data.get("up"), int):
            output["up"] = data["up"]
        if data.get("cleared") is False:
            # Restored, but its prompt's text is still in the input: clear it before root send.
            output["cleared"] = False
        emit_json(collector, output)
        return 0
    except (Unavailable, Stopped) as error:
        output.update(reason=str(error) if isinstance(error, Unavailable) else "deadline",
                      applied=applied(sent, error))
        if isinstance(error, Unavailable) and error.detail:
            output["detail"] = error.detail
        emit_unless_stopped(collector, output)
        return 1
    except BrokenPipeError:
        return 0


def root_main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="st aico root", description=(
        "Inspect or control one exact retained owner root by request ID. Mutations pin its "
        "current generation, send one request and qualify the receipt. No retry or owner startup."))
    commands = parser.add_subparsers(dest="operation", required=True)
    for operation in ("status", "report", "title", "end", "send", "rewind"):
        command = commands.add_parser(operation, help=(
            "the session's last message, in plain text" if operation == "report" else None),
            description=ROOT_STATUS_HELP if operation == "status" else None)
        command.add_argument("request_id")
        if operation == "title":
            command.add_argument("label")
        elif operation == "send":
            command.add_argument("text", nargs="?", help=f"follow-up, <={PROMPT_BYTES} sanitized UTF-8 bytes")
            command.add_argument("--generation",
                                 help="exact generation from root status (default: the root's current one); "
                                      "a restarted or changed root refuses")
            command.add_argument("--stdin", action="store_true", help="read the follow-up from stdin instead")
        elif operation == "rewind":
            command.add_argument("--generation",
                                 help="exact generation from root status (default: the root's current one)")
        command.add_argument("--root-socket", type=socket_path)
        command.add_argument("--surface", choices=("aico",), default="aico", help=argparse.SUPPRESS)
        if operation in ("end", "send", "rewind"):
            command.add_argument("--owner-socket", type=socket_path)
    args = parser.parse_args(argv)
    if not re.fullmatch(KEY, args.request_id):
        parser.error("invalid root request ID")
    if args.operation == "send":
        return root_send(parser, args)
    if args.operation == "rewind":
        return root_rewind(parser, args)
    payload = view_payload(parser, args)
    try:
        endpoint = owner_endpoint(args.root_socket)
        control = getattr(args, "owner_socket", None) or socket_path(tether_socket())
    except argparse.ArgumentTypeError as error:
        parser.error(f"invalid owner transport configuration: {error}")
    collector = Collector(endpoint, control, "", time.monotonic() + 10, threading.Event())
    output: dict = {"owner": "aico", "requestId": args.request_id}
    route = f"/v1/roots/{args.request_id}"
    sent = False
    try:
        status, data = collector.receipt(endpoint, route)
        owner_reply(status, data, "root_receipt_unqualified")
        pinned = root_descriptor(data, args.request_id)
        output.update(pinned)
        if args.operation == "status":
            if data.get("tool") in ("codex", "claude-code", "pi") and pinned["status"] == "running":
                output.update(agent_view(collector, args.request_id, data["tool"], data.get("agentExit")))
            if data.get("tool") in ("codex", "claude-code", "pi", "agy") and pinned["status"] == "running":
                output.update(lane_view(collector, control, pinned["hostIdentity"]))
            emit_json(collector, output)
            return 0
        if args.operation == "report":
            print(root_report(collector, control, pinned))
            return 0
        output["operation"] = args.operation
        if args.operation == "end" and pinned["status"] == "ended":
            # An exact tombstone is the idempotent end receipt; nothing is sent.
            output["applied"] = False
            emit_json(collector, output)
            return 0
        if (args.operation != "end" and pinned["status"] != "running") or pinned["generation"] is None:
            raise Refused("workload_unavailable")
        payload["generation"] = pinned["generation"]
        sent = True
        if args.operation == "end":
            # Exact containment retirement: Tether's session End (it may add accounting fields).
            # endedBy: the calling session, so Tether sends it no lane "ended" line for its own End.
            # A session on another host: this computer's hub takes it in a header instead (the body goes to that
            # host's Tether as is, and it may be older).
            headers = None
            if (ender := send_origin(collector, control, pinned["hostIdentity"], pinned, END_BY_API)) is not None:
                payload["endedBy"] = ender
            elif pinned.get("host") and (ender := send_origin(
                    collector, control, pinned["hostIdentity"], {}, END_BY_HEADER_API)) is not None:
                headers = {"Tether-Ended-By": ender}
            status, data = collector.receipt(control, f"/v1/sessions/{pinned['hostIdentity']}/end", payload,
                                             timeout=10, headers=headers)
            owner_reply(status, data, "end_receipt_unqualified")
            if data.get("status") != "ended":
                raise Unavailable("end_receipt_unqualified")
            output.update(status="ended", generation=None)
        else:
            status, data = collector.receipt(endpoint, f"{route}/{args.operation}", payload,
                                             timeout=10 if args.operation == "end" else 5)
            owner_reply(status, data, "root_receipt_unqualified")
            changed = root_descriptor(data, args.request_id)
            expected = "ended" if args.operation == "end" else "running"
            if (changed["status"] != expected
                    or any(changed[key] != pinned[key] for key in ROOT_IDENTITY)
                    or args.operation != "end" and changed["generation"] != pinned["generation"]):
                raise Unavailable("root_receipt_unqualified")
            output.update(changed)
        output["applied"] = True
        emit_json(collector, output)
        return 0
    except (Unavailable, Stopped) as error:
        output.update(status="uncertain", reason=str(error) if isinstance(error, Unavailable) else "deadline")
        if args.operation != "status":
            output.update(operation=args.operation, applied=applied(sent, error))
        emit_unless_stopped(collector, output)
        return 1
    except BrokenPipeError:
        return 0
