"""`st aico admin`: fail-closed native terminal admin capability and bounded stdin reader."""

from __future__ import annotations

import argparse
import os
import re
import select
import sys
import threading
import time

from aico_cli.collector import Collector, emit_json, emit_unless_stopped
from aico_cli.protocol import (
    GENERATION,
    KEY,
    THREAD,
    Stopped,
    Unavailable,
    socket_path,
    tether_socket,
)

TERMINAL_ADMIN = {
    "available": False, "reason": "native_tui_atomic_compare_and_apply_unavailable",
    "operations": ["clear", "submit"], "framing": "bracketed_paste",
    "missing": ["current_thread_fence", "idle_empty_draft_input_fence", "idempotent_native_receipt"],
}


def admin_stdin(collector: Collector) -> str:
    parts = bytearray()
    while True:
        if not select.select([sys.stdin.fileno()], [], [], min(.05, collector.remaining()))[0]:
            continue
        part = os.read(sys.stdin.fileno(), min(4096, 2001 - len(parts)))
        parts.extend(part)
        if len(parts) > 2000:
            raise ValueError("text_limit")
        if not part:
            break
    text = parts.decode("utf-8")
    if not text.strip() or re.search(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]", text):
        raise ValueError("invalid_text")
    return text


def admin_main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="st aico admin", description=(
        "Inspect native admin availability, or request a pinned clear/submit. "
        "Currently fails closed: the native atomic thread/idle/draft operation is unavailable. "
        "No terminal input, capture, or retry. Text is read only from bounded UTF-8 stdin."))
    parser.add_argument("request_id", help="retained Aico root request ID")
    parser.add_argument("operation", nargs="?", choices=("clear", "submit"), help="omit to inspect capability")
    parser.add_argument("--generation", help="exact Aico SHA-256 generation")
    parser.add_argument("--thread", help="expected current native thread UUID")
    parser.add_argument("--request-key", help="stable operation identity; reuse after uncertain response")
    parser.add_argument("--stdin", action="store_true", help="required for submit; <=2000 UTF-8 bytes, no framing controls")
    parser.add_argument("--root-socket", type=socket_path, default=tether_socket())
    args = parser.parse_args(argv)
    if not re.fullmatch(KEY, args.request_id):
        parser.error("invalid root request ID")
    if args.operation:
        if (not args.generation or not re.fullmatch(GENERATION, args.generation)
                or not args.thread or not re.fullmatch(THREAD, args.thread)
                or not args.request_key or not re.fullmatch(KEY, args.request_key)
                or args.stdin != (args.operation == "submit")):
            parser.error("operation requires generation, thread, request-key, and stdin only for submit")
    elif args.generation or args.thread or args.request_key or args.stdin:
        parser.error("pins and stdin require an operation")
    collector = Collector(args.root_socket, "", "", time.monotonic() + 10, threading.Event())
    output = {"owner": "aico", "requestId": args.request_id}
    payload = None
    if args.operation:
        payload = {"kind": args.operation, "requestKey": args.request_key,
                   "generation": args.generation, "expectedThreadId": args.thread}
        output.update(payload)
    sent = False
    try:
        if args.operation == "submit":
            assert payload is not None
            try:
                payload["text"] = admin_stdin(collector)
            except ValueError:
                parser.error("invalid submission text; expected <=2000 UTF-8 bytes without framing controls")
        sent = payload is not None
        status, data = collector.receipt(args.root_socket, f"/v1/roots/{args.request_id}/admin", payload)
        if args.operation:
            assert payload is not None
            denied = {"native_tui_atomic_admin_unavailable": 503, "invalid_body": 400,
                      "stale_generation": 409, "ended": 410, "not_found": 404,
                      "unavailable": 503, "unsupported_tool": 422}
            pins = ("kind", "requestKey", "generation", "expectedThreadId")
            native = data.get("error") == "native_tui_atomic_admin_unavailable"
            if (not isinstance(data.get("error"), str) or denied.get(data["error"]) != status
                    or data.get("applied", None if native else False) is not False
                    or any(data.get(key) != payload[key] for key in pins)):
                raise Unavailable("admin_receipt_unqualified")
            output.update(applied=False, reason=data["error"])
            if data.get("terminalAdmin") == TERMINAL_ADMIN:
                output["terminalAdmin"] = TERMINAL_ADMIN
        else:
            generation = data.get("generation")
            if (status != 200 or data.get("owner") != "aico" or data.get("requestId") != args.request_id
                    or data.get("terminalAdmin") != TERMINAL_ADMIN
                    or generation is not None and not re.fullmatch(GENERATION, str(generation))):
                raise Unavailable("admin_capability_unavailable")
            output.update(generation=generation, currentThreadId=None, terminalAdmin=TERMINAL_ADMIN)
        emit_json(collector, output)
        return int(bool(args.operation))
    except (Unavailable, Stopped) as error:
        output.update(applied=None if sent else False,
                      reason=str(error) if isinstance(error, Unavailable) else "deadline")
        emit_unless_stopped(collector, output)
        return 1
    except BrokenPipeError:
        return 0
