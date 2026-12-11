"""`st aico widget`: exact widget inspection, title/coordinator mutation, and lane transfer."""

from __future__ import annotations

import argparse
import re
import threading
import time

from aico_cli.collector import Collector, emit_json, emit_unless_stopped
from aico_cli.protocol import (
    GENERATION,
    KEY,
    WIDGET,
    Refused,
    Stopped,
    Unavailable,
    applied,
    caller_widget_id,
    owner_endpoint,
    owner_reply,
    socket_path,
    view_label,
)


def widget_descriptor(data: dict, widget_id: str) -> dict:
    """Project only a qualified exact widget identity and workload availability."""
    session = data.get("sessionId")
    generation = data.get("generation")
    state = data.get("status")
    if (data.get("owner") != "aico" or data.get("widgetId") != widget_id
            or not isinstance(session, str)
            or not re.fullmatch(KEY, session)
            or not isinstance(generation, str) or not re.fullmatch(GENERATION, generation)
            or state not in ("running", "pending", "uncertain")
            or type(data.get("available")) is not bool
            or data["available"] != (state == "running")):
        raise Unavailable("widget_receipt_unqualified")
    return {key: data[key] for key in ("owner", "widgetId", "sessionId", "generation", "status", "available")}


def view_payload(parser: argparse.ArgumentParser, args: argparse.Namespace) -> dict:
    """Validate title input before any owner contact; never echo a label."""
    if args.operation == "title":
        label = view_label(args.label)
        if label is None:
            parser.error("expected a nonempty title of at most 160 UTF-8 bytes without controls")
        return {"label": label}
    if args.operation == "coordinator":
        if args.state in ("join", "transfer"):
            if not isinstance(args.coordinator_id, str) or not re.fullmatch(WIDGET, args.coordinator_id):
                parser.error("join/transfer expects the coordinator's eight-character session ID")
            if args.state == "transfer":
                if not isinstance(args.from_coordinator, str) or not re.fullmatch(WIDGET, args.from_coordinator):
                    parser.error("transfer requires --from with the current coordinator's eight-character session ID")
                return {}
            if args.from_coordinator is not None:
                parser.error("--from goes only with transfer")
            return {"coordinator": args.coordinator_id}
        if args.from_coordinator is not None:
            parser.error("--from goes only with transfer")
        if args.coordinator_id is not None:
            parser.error("a coordinator ID goes only with join")
        return {"coordinator": args.state == "on"}
    return {}


def widget_transfer(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    """Pin both runtimes, then transfer metadata once through Tether's public API."""
    try:
        endpoint = owner_endpoint(args.root_socket)
    except argparse.ArgumentTypeError as error:
        parser.error(f"invalid owner transport configuration: {error}")
    collector = Collector(endpoint, "", "", time.monotonic() + 20, threading.Event())
    output: dict = {"owner": "aico", "widgetId": args.widget_id, "operation": "transfer"}
    sent = False
    try:
        pinned = []
        for widget in (args.widget_id, args.coordinator_id):
            status, data = collector.receipt(endpoint, f"/v1/widgets/{widget}")
            owner_reply(status, data, "widget_receipt_unqualified")
            descriptor = widget_descriptor(data, widget)
            if not descriptor["available"]:
                raise Refused("workload_unavailable")
            pinned.append(descriptor)
        lane, target = pinned
        output.update(lane)
        payload = {"generation": lane["generation"], "coordinatorId": args.coordinator_id,
                   "coordinatorGeneration": target["generation"], "fromCoordinatorId": args.from_coordinator}
        sent = True
        status, data = collector.receipt(endpoint, f"/v1/sessions/{args.widget_id}/transfer", payload, timeout=10)
        if status == 409 and data.get("error") in ("busy", "lineage_changed", "lane_not_linked", "not_top_level_coordinator"):
            raise Refused(data["error"])
        owner_reply(status, data, "widget_receipt_unqualified")
        moved = data.get("transferred")
        if (data.get("id") != args.widget_id or data.get("ownershipId") != lane["sessionId"]
                or data.get("generation") != lane["generation"] or data.get("status") != "running"
                or data.get("coordinatorId") != args.coordinator_id or data.get("parentId") != args.coordinator_id
                or data.get("launched") is not True or not isinstance(moved, list) or not moved
                or moved[0] != args.widget_id
                or not all(isinstance(i, str) and re.fullmatch(WIDGET, i) for i in moved)
                or len(set(moved)) != len(moved)):
            raise Unavailable("widget_receipt_unqualified")
        output.update(applied=True, coordinatorId=args.coordinator_id, parentId=args.coordinator_id,
                      launched=True, transferred=moved)
        emit_json(collector, output)
        return 0
    except (Unavailable, Stopped) as error:
        output.update(applied=applied(sent, error), reason=str(error))
        emit_unless_stopped(collector, output)
        return 1
    except BrokenPipeError:
        return 0


def widget_main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="st aico widget", description=(
        "Inspect or change one exact Aico widget. Defaults to AICO_WIDGET_ID, else an ancestor process's; "
        "title and coordinator pin its owner generation before one mutation."))
    commands = parser.add_subparsers(dest="operation", required=True)
    for operation in ("status", "title", "coordinator"):
        command = commands.add_parser(operation)
        command.add_argument("--widget-id", default=caller_widget_id())
        command.add_argument("--root-socket", type=socket_path)
        if operation == "title":
            command.add_argument("label")
        elif operation == "coordinator":
            command.add_argument("state", choices=("on", "off", "join", "transfer"),
                                 help="on: mark a coordinator; off: an ordinary window; join COORDINATOR_ID: make this "
                                      "window a lane of that coordinator (its root), moving its own lanes too; "
                                      "transfer COORDINATOR_ID --from OLD_ID: move a running linked lane and its reporting in place")
            command.add_argument("coordinator_id", nargs="?")
            command.add_argument("--from", dest="from_coordinator",
                                 help="transfer only: expected current root coordinator's session ID")
    args = parser.parse_args(argv)
    if not isinstance(args.widget_id, str) or not re.fullmatch(WIDGET, args.widget_id):
        parser.error("expected --widget-id or AICO_WIDGET_ID with exactly eight lowercase hex characters")
    payload = view_payload(parser, args)
    if args.operation == "coordinator" and args.state == "transfer":
        return widget_transfer(parser, args)
    try:
        endpoint = owner_endpoint(args.root_socket)
    except argparse.ArgumentTypeError as error:
        parser.error(f"invalid owner transport configuration: {error}")
    collector = Collector(endpoint, "", "", time.monotonic() + 10, threading.Event())
    output: dict = {"owner": "aico", "widgetId": args.widget_id}
    mutation_sent = False

    def qualify(status: int, data: dict) -> dict:
        owner_reply(status, data, "widget_receipt_unqualified")
        return widget_descriptor(data, args.widget_id)

    try:
        route = f"/v1/widgets/{args.widget_id}"
        status, data = collector.receipt(endpoint, route)
        descriptor = qualify(status, data)
        output.update(descriptor)
        if args.operation != "status":
            if not descriptor["available"]:
                raise Unavailable("workload_unavailable")
            payload["generation"] = descriptor["generation"]
            mutation_sent = True
            # Verified owner writes include tmux checks; allow them to finish.
            status, data = collector.receipt(endpoint, f"{route}/{args.operation}", payload, timeout=5)
            changed = qualify(status, data)
            if any(changed[key] != descriptor[key] for key in ("widgetId", "sessionId", "generation")):
                raise Unavailable("widget_receipt_unqualified")
            output.update(changed, operation=args.operation, applied=True)
        emit_json(collector, output)
        return 0
    except (Unavailable, Stopped) as error:
        output.update(status="uncertain", available=False,
                      reason=str(error) if isinstance(error, Unavailable) else "deadline")
        if args.operation != "status":
            output.update(operation=args.operation, applied=applied(mutation_sent, error))
        emit_unless_stopped(collector, output)
        return 1
    except BrokenPipeError:
        return 0
