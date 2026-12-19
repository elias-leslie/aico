"""Unix-socket HTTP receipt client, tmux pane collector, watch loop, and JSONL emitter."""

from __future__ import annotations

import argparse
import dataclasses
import fcntl
import http.client
import json
import os
import re
import select
import selectors
import signal
import socket
import subprocess
import threading
import time
from collections.abc import Callable
from urllib.parse import quote

from aico_cli.chrome import classify, group_is_shells, is_shell
from aico_cli.protocol import (
    CAPTURE_LIMIT,
    CATALOG_LIMIT,
    CATALOG_ROUTE,
    COORD_DOC_LIMIT,
    COORD_DOC_ROUTE,
    HOST_NAME,
    KEY,
    PGREP,
    RECEIPT_LIMIT,
    REMOTE_TMUX,
    REPORT_LIMIT,
    REPORT_ROUTE,
    ROOT_LIMIT,
    ROOT_OWNERS,
    TETHER_BIN,
    WIDGET,
    Ended,
    IdentityChanged,
    Pin,
    Stopped,
    Unavailable,
    runtime_dir,
    socket_path,
)

# Once part of a line is on the pipe, allow this long past cancellation or the
# deadline to finish it, so consumers do not receive a torn JSON record.
EMIT_LINE_GRACE = .25


class Collector:
    def __init__(self, root_socket: str, owner_socket: str, tmux_socket: str,
                 deadline: float, cancel: threading.Event, tmux: str = "tmux",
                 discovered: bool = False, profile: str = "codex",
                 remote: tuple[str, str, str] | None = None):
        self.root_socket = root_socket
        self.owner_socket = owner_socket
        self.tmux_socket = tmux_socket
        self.deadline = deadline
        self.cancel = cancel
        self.tmux = tmux
        self.discovered = discovered
        self.profile = profile
        # (host, ssh alias, ControlMaster socket): this root's tmux runs on that host.
        self.remote = remote
        self.links: dict[str, tuple[str, str, str]] = {}

    def remaining(self) -> float:
        remaining = self.deadline - time.monotonic()
        if self.cancel.is_set() or remaining <= 0:
            raise Stopped()
        return remaining

    def receipt(self, path: str, route: str, payload: dict | None = None,
                *, timeout: float = .25, method: str | None = None,
                headers: dict[str, str] | None = None) -> tuple[int, dict]:
        path_only = route.split("?")[0]
        limit = (COORD_DOC_LIMIT if route == COORD_DOC_ROUTE
                 else CATALOG_LIMIT if CATALOG_ROUTE.fullmatch(path_only)
                 else REPORT_LIMIT if REPORT_ROUTE.fullmatch(path_only) else RECEIPT_LIMIT)
        connection = http.client.HTTPConnection("localhost", timeout=min(timeout, self.remaining()))
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        connection.sock = client
        try:
            client.settimeout(min(timeout, self.remaining()))
            client.connect(path)
            connection.request(method or ("GET" if payload is None else "POST"), route,
                               body=None if payload is None else json.dumps(
                                   payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
                               headers={"Connection": "close", "Content-Type": "application/json",
                                        **(headers or {})})
            response = connection.getresponse()
            parts = bytearray()
            while True:
                remaining = self.remaining()
                if connection.sock is not None:
                    connection.sock.settimeout(min(timeout, remaining))
                part = response.read1(min(4096, limit + 1 - len(parts)))
                parts.extend(part)
                if len(parts) > limit:
                    raise Unavailable("receipt_limit")
                if not part or response.isclosed():
                    break
            data = json.loads(parts)
            if not isinstance(data, dict):
                raise Unavailable("receipt_invalid")
            return response.status, data
        except (OSError, ValueError, http.client.HTTPException):
            raise Unavailable("owner_unavailable") from None
        finally:
            connection.close()
            if client is not None:
                client.close()

    def session(self, widget: str) -> tuple[int, dict]:
        """Tether's session descriptor, projected onto the owner receipt fields."""
        # Tether live-verifies the pane before answering.
        status, data = self.receipt(self.owner_socket, f"/v1/sessions/{widget}", timeout=1)
        tmux = data.get("tmux")
        if status != 200 or not isinstance(tmux, dict):
            return status, data
        return status, {"owner": "aico", "widgetId": data.get("id"), "sessionId": data.get("ownershipId"),
                        "generation": data.get("generation"), "tmuxSessionId": tmux.get("sessionId"),
                        "paneId": tmux.get("paneId"), "tmuxServerId": tmux.get("serverId"),
                        "tmuxSocket": tmux.get("socket"), "tool": data.get("tool"),
                        "host": data.get("host")}

    def link(self, host: object) -> tuple[str, str, str]:
        """Use the named peer’s fleet exec socket, checked against GET /v1/hosts."""
        if not isinstance(host, str) or not re.fullmatch(HOST_NAME, host):
            raise Unavailable("host_unavailable")
        if host not in self.links:
            status, data = self.receipt(self.owner_socket, "/v1/hosts", timeout=1)
            items = data.get("items") if status == 200 else None
            for item in items if isinstance(items, list) else []:
                if (isinstance(item, dict) and item.get("name") == host
                        and item.get("control") == f"{runtime_dir()}/aico/fleet/{host}/exec.sock"):
                    self.links[host] = (host, host, item["control"])
        if host not in self.links:
            raise Unavailable("host_unavailable")
        return self.links[host]

    def owners(self, pin: Pin) -> None:
        status, root = self.receipt(self.root_socket, f"/v1/roots/{quote(pin.requestId)}")
        if status != 200:
            raise Unavailable("root_unavailable")
        if root.get("owner") not in ROOT_OWNERS:
            raise IdentityChanged()
        expected = {"requestId": pin.requestId,
                    "hostIdentity": pin.widgetId, "logicalSessionId": pin.logicalSessionId,
                    "surfaceLocator": f"aico://widget/{pin.widgetId}"}
        if any(root.get(k) != v for k, v in expected.items()):
            raise IdentityChanged()
        if root.get("status") == "ended" and root.get("generation") is None:
            raise Ended()
        if root.get("generation") != pin.generation:
            raise IdentityChanged()
        if root.get("status") != "running":
            raise Unavailable("root_not_running")
        if self.discovered and root.get("tool") != self.profile:
            raise IdentityChanged()
        status, owner = self.session(pin.widgetId)
        if status != 200:
            raise Unavailable("pane_unavailable")
        expected = {"owner": "aico", "widgetId": pin.widgetId, "generation": pin.generation,
                    "sessionId": pin.sessionId, "tmuxSessionId": pin.tmuxSessionId,
                    "paneId": pin.paneId}
        if self.discovered:
            expected.update(tmuxServerId=pin.tmuxServerId, tmuxSocket=self.tmux_socket,
                            tool=self.profile)
        if any(owner.get(k) != v for k, v in expected.items()):
            raise IdentityChanged()

    def discover(self, request_id: str | None) -> tuple[list[tuple[Pin, Collector]], list[dict]]:
        if request_id:
            # Exact selection reads one root, so a retained tombstone still
            # reports its ended identity without listing every tombstone.
            status, root = self.receipt(self.root_socket, f"/v1/roots/{quote(request_id)}")
            if status == 404:
                roots: object = []
            elif status == 200 and root.get("owner") in ROOT_OWNERS:
                roots = [root]
            else:
                raise Unavailable("catalog_unavailable")
        else:
            # Tombstones are kept forever; general discovery only wants live roots.
            status, catalog = self.receipt(self.root_socket, "/v1/roots?ended=0")
            if status != 200 or catalog.get("owner") != "aico":
                raise Unavailable("catalog_unavailable")
            roots = catalog.get("roots")
        if not isinstance(roots, list):
            raise Unavailable("catalog_unavailable")
        if len(roots) > ROOT_LIMIT:
            raise Unavailable("root_limit")
        resolved = []
        unavailable = []
        seen = set()
        for root in roots:
            if not isinstance(root, dict):
                raise Unavailable("catalog_invalid")
            key = root.get("requestId")
            if not isinstance(key, str) or not re.fullmatch(KEY, key):
                raise Unavailable("catalog_invalid")
            if key in seen:
                raise Unavailable("catalog_invalid")
            seen.add(key)
            if request_id and key != request_id:
                continue
            # General discovery selects running roots only; exact selection can
            # report the retained ended/pending identity without capturing it.
            if not request_id and root.get("status") != "running":
                continue
            record = {"requestId": key, "observation": "unavailable", "identity": "unresolved"}
            if isinstance(root.get("host"), str):
                record["host"] = root["host"]
            if root.get("peer") is not None:
                # The hub's last list for a host it cannot reach right now.
                unavailable.append({**record, "reason": "host_unavailable"})
                continue
            if root.get("status") != "running":
                unavailable.append({**record, "reason": "root_not_running"})
                continue
            # Observation is per status profile (classify), unlike create, which
            # sends any tool and lets Tether refuse it.
            if root.get("tool") not in ("codex", "claude-code", "pi"):
                unavailable.append({**record, "terminal": "ambiguous", "reason": "unsupported_profile"})
                continue
            try:
                widget = root.get("hostIdentity")
                if not isinstance(widget, str) or not re.fullmatch(WIDGET, widget):
                    raise Unavailable("receipt_invalid")
                status, owner = self.session(widget)
                if status != 200:
                    raise Unavailable("pane_unavailable")
                pin = Pin.parse(json.dumps({
                    "requestId": key, "widgetId": root.get("hostIdentity"),
                    "logicalSessionId": root.get("logicalSessionId"),
                    "generation": root.get("generation"),
                    **{k: owner.get(k) for k in ("sessionId", "tmuxSessionId", "paneId", "tmuxServerId")},
                }))
                child = Collector(self.root_socket, self.owner_socket,
                                  socket_path(owner.get("tmuxSocket", "")),
                                  self.deadline, self.cancel, self.tmux, discovered=True,
                                  profile=root["tool"],
                                  remote=self.link(owner["host"]) if owner.get("host") else None)
                child.owners(pin)
                child.pane(pin)
                resolved.append((pin, child))
            except IdentityChanged:
                unavailable.append({**record, "identity": "changed"})
            except Ended:
                unavailable.append({**record, "identity": "ended"})
            except (ValueError, TypeError, argparse.ArgumentTypeError):
                unavailable.append({**record, "reason": "receipt_invalid"})
            except Unavailable as error:
                unavailable.append({**record, "reason": str(error)})
        if request_id and request_id not in seen:
            unavailable.append({"requestId": request_id, "observation": "unavailable",
                                "identity": "unresolved", "reason": "root_not_found"})
        return resolved, unavailable

    def command(self, args: list[str], limit: int) -> bytes:
        return self.run([self.tmux, "-S", self.tmux_socket, *args],
                        [REMOTE_TMUX, "-S", self.tmux_socket, *args], limit)

    def group(self, pgid: int) -> str:
        """The processes in one process group on the root's host, as pgrep -l lists them."""
        argv = [PGREP, "-g", str(pgid), "-l"]
        return self.run(argv, argv, 64 * 1024).decode(errors="replace")

    def agent_exited(self, pane: tuple[str, int]) -> bool:
        """Whether the pane is back at its shell: tmux names only the foreground
        group's leader, which is the launch wrapper's shell while the agent runs."""
        foreground, pgid = pane
        if not is_shell(foreground):
            return False
        try:
            return group_is_shells(self.group(pgid))
        except Unavailable:
            return False

    def run(self, argv: list[str], remote_argv: list[str], limit: int) -> bytes:
        self.remaining()
        if self.remote:
            # The pinned carrier preserves literal argv; no remote shell or SSH fallback.
            _, _, control = self.remote
            argv = [TETHER_BIN, "fleet", "exec", control, "--", *remote_argv]
        try:
            process = subprocess.Popen(argv,
                                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                       stderr=subprocess.DEVNULL, start_new_session=True)
        except OSError:
            raise Unavailable("tmux_unavailable") from None
        selector = selectors.DefaultSelector()
        output = bytearray()
        assert process.stdout is not None
        try:
            selector.register(process.stdout, selectors.EVENT_READ)
            operation_end = min(self.deadline, time.monotonic() + (3 if self.remote else 1))
            while selector.get_map():
                remaining = self.remaining()
                if time.monotonic() >= operation_end:
                    raise Unavailable("capture_timeout")
                for key, _ in selector.select(min(.05, remaining)):
                    chunk = os.read(key.fd, min(4096, limit + 1 - len(output)))
                    if not chunk:
                        selector.unregister(key.fileobj)
                        continue
                    output.extend(chunk)
                    if len(output) > limit:
                        raise Unavailable("capture_limit")
            while process.poll() is None:
                self.remaining()
                if time.monotonic() >= operation_end:
                    raise Unavailable("capture_timeout")
                self.cancel.wait(.01)
            if process.returncode:
                raise Unavailable("tmux_unavailable")
            return bytes(output)
        finally:
            selector.close()
            # Kill only this read-only client's process group, never the server,
            # and only while the leader is unreaped: once poll()/wait() has
            # reaped it, its pid (and so the pgid) may already be recycled.
            if process.returncode is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
            process.stdout.close()

    def pane(self, pin: Pin) -> tuple[str, int]:
        """Verify the pane is this root's; returns its foreground command ("" if tmux gave none)
        and the pane's process (the leader of the group the launcher runs the agent in)."""
        args = []
        for key in ("AICO_OWNER", "AICO_WORKLOAD_CLASS", "AICO_TMUX_SERVER_ID"):
            if args:
                args.append(";")
            args += ["show-environment", "-g", key]
        markers = self.command(args, 1024).decode(errors="replace").strip()
        if markers != ("AICO_OWNER=aico\nAICO_WORKLOAD_CLASS=durable-tmux-server\n"
                       f"AICO_TMUX_SERVER_ID={pin.tmuxServerId}"):
            raise IdentityChanged()
        row = self.command(["display-message", "-p", "-t", pin.paneId,
                            "#{session_id}\t#{pane_id}\t#{session_name}\t#{pane_dead}\t#{pane_pid}\t#{pane_current_command}"],
                           1024)
        fields = row.decode(errors="replace").strip("\r\n").split("\t")
        if ("\t".join(fields[:4]) != f"{pin.tmuxSessionId}\t{pin.paneId}\taico-{pin.widgetId}\t0"
                or len(fields) < 5 or not re.fullmatch(r"[1-9][0-9]{0,9}", fields[4])):
            raise IdentityChanged()
        return (fields[5].strip() if len(fields) > 5 else ""), int(fields[4])

    def sample(self, pin: Pin) -> dict:
        assert isinstance(pin, Pin)
        try:
            self.owners(pin)
            self.pane(pin)
            # No -S - / -E -: tmux's default range is the visible screen only.
            raw = self.command(["capture-pane", "-p", "-t", pin.paneId], CAPTURE_LIMIT)
            self.owners(pin)
            pane = self.pane(pin)
            self.remaining()
            state, _ = classify(raw, self.profile)
            if state["terminal"] == "ambiguous" and self.agent_exited(pane):
                state = {**state, "terminal": "agent_exited", "markers": ["agent_exited"]}
            return {"observation": "available", "identity": "pinned", **state}
        except IdentityChanged:
            return {"observation": "unavailable", "identity": "changed"}
        except Ended:
            return {"observation": "unavailable", "identity": "ended"}
        except Unavailable as error:
            return {"observation": "unavailable", "identity": "pinned", "reason": str(error)}


def watch(collector: Collector, pins: list[Pin], interval: float, failures: int,
          emit: Callable[[dict], None]) -> str:
    previous: dict[Pin, dict] = {}
    pending: dict[Pin, tuple[dict, int]] = {}
    failed_counts = {pin: 0 for pin in pins}
    identities = {pin: dataclasses.asdict(pin) if collector.discovered else {
        "requestId": pin.requestId, "widgetId": pin.widgetId, "generation": pin.generation,
    } for pin in pins}
    try:
        while True:
            for pin in pins:
                collector.remaining()
                state = collector.sample(pin)
                if pin not in previous:
                    emit({**identities[pin], "event": "baseline", **state})
                    previous[pin] = state
                elif previous[pin] == state:
                    pending.pop(pin, None)
                else:
                    immediate = (
                        state["observation"] == "unavailable"
                        or state.get("terminal") in ("busy", "turn_finished")
                        or state.get("draft_present") is True
                        or bool(state.get("banners"))
                    )
                    candidate, count = pending.get(pin, ({}, 0))
                    count = count + 1 if candidate == state else 1
                    if immediate or count >= 2:
                        emit({**identities[pin], "event": "transition", **state})
                        previous[pin] = state
                        pending.pop(pin, None)
                    else:
                        pending[pin] = (state, count)
                if state["identity"] in ("changed", "ended"):
                    return "identity_" + state["identity"]
                failed_counts[pin] = failed_counts[pin] + 1 if state["observation"] == "unavailable" else 0
                if failed_counts[pin] >= failures:
                    return "observation_failures"
            collector.cancel.wait(min(interval, collector.remaining()))
    except Stopped:
        return "cancelled" if collector.cancel.is_set() else "deadline"


def emit_json(collector: Collector, record: dict, fd: int = 1) -> None:
    """Write one JSON line; a stalled output pipe must not outlive cancellation or the deadline.

    Nothing is written once the collector is stopped. A line that has started is
    finished within EMIT_LINE_GRACE; if the pipe is still stalled after that, the
    unterminated fragment (never newline-terminated) is the only residue.
    """
    output = memoryview((json.dumps(record, separators=(",", ":")) + "\n").encode())
    collector.remaining()
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    try:
        if not flags & os.O_NONBLOCK:
            fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)
        started = False
        grace_end: float | None = None
        while output:
            try:
                remaining = collector.remaining()
            except Stopped:
                if not started:
                    raise
                if grace_end is None:
                    grace_end = time.monotonic() + EMIT_LINE_GRACE
                remaining = grace_end - time.monotonic()
                if remaining <= 0:
                    raise
            if not select.select([], [fd], [], min(.05, remaining))[1]:
                continue
            try:
                written = os.write(fd, output)
            except BlockingIOError:
                continue
            started = started or written > 0
            output = output[written:]
    finally:
        if fcntl.fcntl(fd, fcntl.F_GETFL) != flags:
            fcntl.fcntl(fd, fcntl.F_SETFL, flags)


def emit_unless_stopped(collector: Collector, record: dict) -> None:
    """Emit a final failure record; nothing is written once the collector is stopped."""
    try:
        emit_json(collector, record)
    except Stopped:
        pass


class ResolvedCollector(Collector):
    """Dispatch only to immutable, already verified per-root server locators."""

    def __init__(self, discovery: Collector, resolved: list[tuple[Pin, Collector]]):
        super().__init__(discovery.root_socket, discovery.owner_socket, "",
                         discovery.deadline, discovery.cancel, discovered=True)
        self.resolved = dict(resolved)

    def sample(self, pin: Pin) -> dict:
        return self.resolved[pin].sample(pin)


def failed(row: dict) -> bool:
    """An unavailable observation fails the command; a root whose TUI has no
    status profile is reported but is not a failure."""
    return row["observation"] == "unavailable" and row.get("reason") != "unsupported_profile"
