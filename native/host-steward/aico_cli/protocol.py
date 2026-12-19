"""Shared protocol constants, exceptions, identity pins, and transport/input validation."""

from __future__ import annotations

import argparse
import dataclasses
import json
import os
import re
import subprocess
import typing
from pathlib import Path

WATCH_DOC = """Bounded owner root control and observation. Emits metadata, never terminal text.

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

CAPTURE_LIMIT = 32 * 1024
RECEIPT_LIMIT = 16 * 1024
CATALOG_LIMIT = 256 * 1024
COORD_DOC_ROUTE = "/v1/coordination/docs/_coord"
COORD_DOC_LIMIT = 4 * 1024 * 1024
REPORT_ROUTE = re.compile(r"/v1/sessions/[^/]+/report")
REPORT_LIMIT = 2 * 1024 * 1024  # A whole last message: Tether caps it at 200,000 characters.
ROOT_LIMIT = 128

CONTROL = re.compile(
    r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|"
    r"\x1b[P^_].*?\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]|"
    r"[\x00-\x08\x0b-\x1f\x7f-\x9f]",
    re.DOTALL,
)
SECRET = re.compile(
    r"(?is)(?:-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----.*?"
    r"(?:-----END (?:[A-Z]+ )?PRIVATE KEY-----|$)|"
    r"\b(?:api[_-]?key|access[_-]?token|password|secret|authorization)[\"']?"
    r"\s*[:=]\s*(?:Bearer\s+\S+|\"[^\"]*\"|'[^']*'|\S+)|"
    r"\bBearer\s+\S+|\bsk-[\w-]+|"
    r"\b(?:gh[pousr]_[\w]+|AKIA[0-9A-Z]{16})\b|"
    r"\b[a-z][a-z0-9+.-]*://[^\s/@]+:[^\s/@]+@[^\s]+)"
)
# Refusing a launch prompt needs an assignment (password=...) or a value that
# looks like a credential, so prose such as "Bearer token auth" or
# "password: the field is masked" passes;
# SECRET stays broad because over-redacting a screen sample is harmless.
_TOKEN = r"(?=[\w.~+/=-]*[\d.~+/=])[\w.~+/=-]{8,}"
_VALUE = r"(?=\S*[\d_./+=~!@#$%^&*-])[^\s,;]{4,}|[^\s,;]{20,}"
PROMPT_SECRET = re.compile(
    r"(?is)-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|"
    r"\b(?:api[_-]?key|access[_-]?token|password|secret|authorization)[\"']?"
    rf"(?:\s*=\s*\S|:(?=\S)|\s*:\s*(?:Bearer\s+{_TOKEN}|\"[^\"]+\"|'[^']+'|{_VALUE}))|"
    rf"\bBearer\s+{_TOKEN}|\bsk-[\w-]{{16,}}|"
    r"\b(?:gh[pousr]_[\w]+|AKIA[0-9A-Z]{16})\b|"
    r"\b[a-z][a-z0-9+.-]*://[^\s/@]+:[^\s/@]+@[^\s]+"
)


class Unavailable(Exception):
    """Only a closed reason code leaves this exception boundary."""

    detail: str | None = None
    # The owner answered with a refusal: nothing was created or changed.
    refused: bool = False


class IdentityChanged(Exception):
    pass


class Ended(Exception):
    pass


class Stopped(Exception):
    pass


class Refused(Unavailable):
    """A qualified owner rejection: the owner reports that nothing was applied."""

    def __init__(self, reason: str, detail: str | None = None):
        super().__init__(reason)
        self.detail = detail


def reason_detail(text: object) -> str | None:
    """Aico's own words for why a chat turn did not run (one printable line, bounded)."""
    if not isinstance(text, str):
        return None
    line = " ".join(re.sub(r"[\x00-\x1f\x7f]", " ", text).split())[:300]
    return line or None


# ECMAScript TrimString whitespace and line terminators, matching the owner.
LABEL_TRIM = ("\t\n\x0b\x0c\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
              "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff")
LABEL_INVALID = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff\u2028\u2029]")
KEY = r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}"
# Launch prompts from this facade; the owner allows more for fresh roots.
PROMPT_BYTES = 2000
THREAD = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
GENERATION = r"[0-9a-f]{64}"
WIDGET = r"[0-9a-f]{8}"
CATALOG_ROUTE = re.compile(rf"/v1/(?:roots|sessions|sessions/{WIDGET}/waits)")
# Tether reports a root's stored origin as its owner; web app roots are only read.
ROOT_OWNERS = ("aico", "a-term")
# Agent tool slugs, as Tether's registry spells them (src/tools.ts SLUG_RE).
TOOL_SLUG = r"[a-z0-9_-]{1,50}"
# A remote host’s name in the Aico fleet registry.
HOST_NAME = r"[a-z0-9][a-z0-9-]{0,31}"
TETHER_BIN = os.environ.get("AICO_TETHER_BIN") or str(Path.home() / ".local/lib/tether/bin/tether")
REMOTE_TMUX = "/usr/bin/tmux"
PGREP = "/usr/bin/pgrep"
# `--host auto`: Tether picks the host from live readings (packages/tether/src/hub/placement.ts).
AUTO_HOST = "auto"
# This computer by name: `--host local --needs` books a reservation here like a VM create does.
LOCAL_HOST = "local"
CAPABILITY = r"[a-z0-9][a-z0-9-]{0,31}"
MEMORY_UNITS = {"k": 1024, "m": 1024 ** 2, "g": 1024 ** 3, "t": 1024 ** 4}
# At most this many hosts' reasons in an at-capacity answer (Tether sends no more).
MAX_PLACEMENT_HOSTS = 16
MAX_RESERVATIONS = 500
# A placement pool from ~/.config/tether/placement.json `pools` (default: `order`).
POOL = r"[a-z0-9][a-z0-9-]{0,31}"
MAX_POOLS = 32
# Owner rejections that are definitive before any view or lifecycle effect.
OWNER_REFUSALS = {400: {"invalid_body", "invalid_generation", "invalid_text"}, 404: {"not_found"},
                  409: {"stale_generation", "workload_unavailable", "busy", "host_unavailable"},
                  410: {"ended"}, 503: {"unavailable"}}

# Tether's entries.json names and the per-launch argument (packages/session-engine/src/lifecycle/entries.ts).
ENTRY_NAME = r"[a-z0-9][a-z0-9-]{0,63}"
ENTRY_ARG = r"[a-z0-9][a-z0-9-]{0,79}"

# Agent shells may filter the environment (Codex inherit = "core" keeps only
# HOME, PATH and the like), so fall back to the nearest ancestor that has it.
PROC = Path("/proc")

ROOT_IDENTITY = ("owner", "requestId", "hostIdentity", "logicalSessionId", "surfaceLocator")
ISO_TIME = r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z"

# Tether API that takes inject `from` (general waits); an older one refuses the field.
SEND_FROM_API = 13
# Tether API that takes End `endedBy` (no lane "ended" line for the session that ended it).
END_BY_API = 21
# Tether API whose hub takes a forwarded End's asker in the Tether-Ended-By header (a session on another host).
END_BY_HEADER_API = 23
# Tether API that runs a root's `entry` for each tool: Claude Code since 15, Codex since 19, Pi since 20.
ENTRY_API = {"claude-code": 15, "codex": 19, "pi": 20}

NATIVE_ID = r"[0-9A-Za-z][0-9A-Za-z-]{7,99}"
RESUME_BUDGET = 2.0  # seconds for all the resume-id reads together
OUTPUT_RESERVE = 3.0  # seconds the collector keeps for the context read (2 s) and printing

WINDOWS_RETIRED = "Aico has no desktop windows any more; sessions show in Aico web. Nothing to arrange or show."


def parse_needs(text: str) -> dict:
    """`mem=6G,cpu=2,cap=live-ready` as Tether's `needs` ({memBytes, cpu, caps});
    memory takes K, M, G or T (binary, an optional i/iB/B), and cap may repeat."""
    needs: dict = {"memBytes": None, "cpu": 0, "caps": []}
    for part in text.split(","):
        key, sep, value = part.strip().partition("=")
        if not sep or not value:
            raise ValueError(f"expected key=value, got {part.strip()!r}")
        if key == "mem":
            match = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)\s*([KMGTkmgt])(?:i?B?)?", value)
            if not match:
                raise ValueError("mem takes a size like 6G or 512M")
            needs["memBytes"] = round(float(match[1]) * MEMORY_UNITS[match[2].lower()])
        elif key == "cpu":
            if not re.fullmatch(r"[0-9]{1,4}(?:\.[0-9]{1,2})?", value) or float(value) > 1024:
                raise ValueError("cpu takes a number of CPUs, up to 1024")
            needs["cpu"] = float(value) if "." in value else int(value)
        elif key == "cap":
            if not re.fullmatch(CAPABILITY, value):
                raise ValueError("cap takes a capability name such as live-ready")
            if value not in needs["caps"]:
                needs["caps"].append(value)
        else:
            raise ValueError(f"unknown need {key!r}; use mem, cpu and cap")
    if needs["memBytes"] is None:
        raise ValueError("needs must include mem")
    if len(needs["caps"]) > 8:
        raise ValueError("at most 8 capabilities")
    return needs


def placement_hosts(value: object) -> list[dict]:
    """Each host's reason from an at-capacity answer, checked and bounded."""
    if not isinstance(value, list):
        return []
    return [{"host": item["host"], "reason": item["reason"]} for item in value[:MAX_PLACEMENT_HOSTS]
            if isinstance(item, dict) and isinstance(item.get("host"), str)
            and re.fullmatch(HOST_NAME, item["host"]) and isinstance(item.get("reason"), str)
            and re.fullmatch(r"[\x20-\x7e\u2026]{1,300}", item["reason"])]


def pool_name(value: str) -> str:
    if not re.fullmatch(POOL, value):
        raise argparse.ArgumentTypeError("expected a pool name from ~/.config/tether/placement.json pools")
    return value


def entry_spec(value: str) -> dict:
    """`NAME:ARG` as Tether's root `entry` ({name, arg})."""
    name, sep, arg = value.partition(":")
    if not sep or not re.fullmatch(ENTRY_NAME, name) or not re.fullmatch(ENTRY_ARG, arg):
        raise argparse.ArgumentTypeError(
            "expected NAME:ARG: an entry name from the host's ~/.config/tether/entries.json and its argument "
            "(lowercase letters, digits and dashes)")
    return {"name": name, "arg": arg}


def pool_names(value: object) -> list[str]:
    """The pools an unknown_pool answer lists, checked and bounded."""
    if not isinstance(value, list):
        return []
    return [name for name in value[:MAX_POOLS] if isinstance(name, str) and re.fullmatch(POOL, name)]


def view_label(value: object) -> str | None:
    """Owner label contract; contracts/view-mutation-vectors.json pins it."""
    if not isinstance(value, str):
        return None
    label = value.strip(LABEL_TRIM)
    if not label or LABEL_INVALID.search(label) or len(label.encode("utf-8")) > 160:
        return None
    return label


def owner_reply(status: int, data: dict, unqualified: str) -> None:
    """Raise for any non-200 reply; only exact known rejections are definitive."""
    if status == 200:
        return
    reason = data.get("error")
    detail = reason_detail(data.get("reason"))
    if isinstance(reason, str) and reason in OWNER_REFUSALS.get(status, ()):
        raise Refused(reason, detail)
    raise Unavailable(reason if reason in ("outcome_uncertain", "blocked", "close_uncertain")
                      else unqualified)


@dataclasses.dataclass(frozen=True)
class Pin:
    requestId: str
    widgetId: str
    logicalSessionId: str
    generation: str
    sessionId: str
    tmuxSessionId: str
    paneId: str
    tmuxServerId: str

    @classmethod
    def parse(cls, value: str) -> Pin:
        data = json.loads(value)
        if not isinstance(data, dict) or set(data) != {f.name for f in dataclasses.fields(cls)}:
            raise ValueError("root must contain exactly the Pin fields listed in --help")
        patterns = {
            "requestId": KEY,
            "widgetId": WIDGET,
            "logicalSessionId": r"aico-root-[A-Za-z0-9-]{1,100}",
            "generation": GENERATION,
            "sessionId": KEY,
            "tmuxSessionId": r"\$\d+",
            "paneId": r"%\d+",
            "tmuxServerId": r"[0-9a-f]{8,64}",
        }
        if any(not isinstance(data[k], str) or not re.fullmatch(p, data[k])
               for k, p in patterns.items()):
            raise ValueError("invalid root identity")
        return cls(**data)


def socket_path(value: str) -> str:
    if (not isinstance(value, str) or not value.startswith("/") or len(value.encode()) > 107
            or any(p in ("", ".", "..") for p in value[1:].split("/"))
            or any(ord(c) < 32 or ord(c) == 127 for c in value)):
        raise argparse.ArgumentTypeError("socket must be an exact normalized absolute path")
    return value


def aico_read(args: list[str], timeout: float = 10) -> tuple[int, typing.Any] | None:
    """Read Aico's local command contract; never load legacy service credentials."""
    try:
        result = subprocess.run([os.environ.get("AICO_CLI", "aico"), *args], capture_output=True,
                                text=True, timeout=timeout, check=False)
        if result.returncode == 2:
            return 422, {"message": "Unknown work role or model"}
        if result.returncode != 0:
            return None
        return 200, json.loads(result.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None


def caller_widget_id() -> str | None:
    """The Aico widget this process runs in: AICO_WIDGET_ID, else an ancestor's."""
    value = os.environ.get("AICO_WIDGET_ID")
    if value:
        return value
    pid = os.getppid()
    for _ in range(64):
        if pid <= 1:
            return None
        try:
            environ = (PROC / str(pid) / "environ").read_bytes()
            stat = (PROC / str(pid) / "stat").read_text()
            parent = int(stat.rsplit(")", 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            return None
        for entry in environ.split(b"\0"):
            if entry.startswith(b"AICO_WIDGET_ID="):
                value = entry.split(b"=", 1)[1].decode("ascii", "replace")
                return value if re.fullmatch(WIDGET, value) else None
        pid = parent
    return None


def runtime_dir() -> str:
    return os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"


# Raw environment default; each command keeps its own validation and error path.
def tether_socket() -> str:
    """Tether's control socket: $TETHER_SOCKET, else $XDG_RUNTIME_DIR/tether/<instance>/control.sock."""
    configured = os.environ.get("TETHER_SOCKET", "").strip()
    if configured:
        return configured
    instance = os.environ.get("TETHER_INSTANCE", "").strip() or "default"
    return f"{runtime_dir()}/tether/{instance}/control.sock"


def owner_endpoint(root_socket: str | None) -> str:
    """An explicit --root-socket, else the validated environment default; raises ArgumentTypeError."""
    return root_socket or socket_path(tether_socket())


def tool_slug(value: str) -> str:
    """An agent tool slug as Tether's registry spells it; Tether decides support."""
    if not re.fullmatch(TOOL_SLUG, value):
        raise argparse.ArgumentTypeError("expected an agent tool slug such as claude-code")
    return value


def prompt_error(prompt: object) -> str | None:
    """Why `prompt` cannot be sent to an agent, else None. Never echoes the text."""
    if not isinstance(prompt, str) or not prompt.strip():
        return "missing prompt: pass PROMPT or --stdin"
    size = len(prompt.encode("utf-8"))
    if size > PROMPT_BYTES:
        return (f"prompt is {size} bytes; the limit is {PROMPT_BYTES}. Write the brief to a file and "
                "pass a short prompt naming its path (not \"$(cat FILE)\"): "
                "'Read /path/to/brief.md and do the work it describes.'")
    if re.search(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]", prompt):
        return "prompt contains control characters; only tab and newline are allowed"
    if PROMPT_SECRET.search(prompt):
        # Never echo the match: it may be the credential itself.
        return ("prompt looks like it contains a credential (e.g. password=..., Bearer ..., "
                "a token or private key); remove it or rephrase")
    return None


def surface_identity(owner: object, host: object, locator: object) -> bool:
    """Exact host/locator pairing for a root owner.

    Roots are 8-hex widget ids at ``aico://widget/<id>``. Stored roots with owner
    ``a-term`` are still read in both shapes: that same Tether shape and the
    pre-Tether pane UUID at ``a-term://pane/<uuid>``. Nothing creates or targets
    the web app surface any more."""
    if not isinstance(host, str) or not isinstance(locator, str):
        return False
    tether = bool(re.fullmatch(WIDGET, host)) and locator == f"aico://widget/{host}"
    if owner == "aico":
        return tether
    if owner != "a-term":
        return False
    legacy = bool(re.fullmatch(THREAD, host)) and bool(re.fullmatch("a-term://pane/" + THREAD, locator))
    return tether or legacy


def applied(sent: bool, error: Exception) -> bool | None:
    """False unless a mutation was sent; then only a qualified refusal is False."""
    return None if sent and not isinstance(error, Refused) else False


def launch_deferral(data: dict) -> dict:
    """Why a pending root has not started (host admission deferred it) and when Aico tries again."""
    launch = data.get("launch")
    if (data.get("status") not in ("pending", "uncertain") or not isinstance(launch, dict)
            or launch.get("state") != "deferred"
            or not isinstance(launch.get("reason"), str) or not re.fullmatch(r"[\x20-\x7e]{1,300}", launch["reason"])
            or not all(isinstance(launch.get(key), str) and re.fullmatch(ISO_TIME, launch[key])
                       for key in ("checkedAt", "nextRetryAt"))
            or type(launch.get("attempts")) is not int or not 0 < launch["attempts"] < 1_000_000):
        return {}
    return {"launch": {key: launch[key] for key in ("state", "reason", "checkedAt", "nextRetryAt", "attempts")}}
