"""Provider readiness, launch policy table, prompt instructions, and host tool probes."""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import socket
import subprocess
import tomllib
import typing
from pathlib import Path
from urllib.parse import quote

from aico_cli.collector import Collector
from aico_cli.protocol import ENTRY_API, Unavailable, aico_read

PI_ENV_KEY_PROBE = """
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [modulePath, provider] = process.argv.slice(1);
const keys = await import(pathToFileURL(modulePath).href);
const everyVar = new Proxy({}, { get: () => "1", has: () => true });
process.stdout.write(JSON.stringify({
  known: !!keys.findEnvKeys(provider, everyVar),
  found: !!keys.getEnvApiKey(provider, process.env),
}));
"""

# Pi picks its provider from the model id, and no tool here has a default model.
PI_MODEL = r"[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}"
PI_MODEL_REASON = "pi needs --model provider/model"

INSTRUCTIONS_BYTES = 64 * 1024  # Tether's limit (packages/tether/src/lifecycle/tui/instructions.ts)

# Tools whose model, effort and Daybreak create fills from Aico's launch table.
LAUNCH_TOOLS = ("claude-code", "codex", "pi", "agy")
EFFORTS = ("none", "off", "minimal", "low", "medium", "high", "xhigh", "max")

# The safety floor that holds when Aico's launch rules can't be read (model-choice build plan,
# owner 2026-11-01): a Claude launch is refused for hunting and recon work in any project and for
# verification work in project neri-hunters, no wider than Aico's deny rows; every other launch
# goes ahead. With the rules readable, Aico alone answers allowed or denied.
CLAUDE_FLOOR_ROLES = ("hunting", "recon")
CLAUDE_FLOOR_PROJECT_ROLES = {"verification": "neri-hunters"}
CLAUDE_TOOL = "claude-code"  # always Claude
CLAUDE_MODEL_TOKENS = ("claude", "opus", "sonnet", "haiku")  # Aico's launch_policy name tokens for Claude


def opencode_go_quota_block(model: str | None) -> str | None:
    """`<window> resets <time>` while `aico usage show` reports an opencode-go window rate-limited, else None.

    Best effort: without a known reply, the launch goes ahead.
    """
    if not model or not model.startswith("opencode-go/"):
        return None
    answer = aico_read(["usage", "show", "--json"])
    data = answer[1] if answer is not None and answer[0] == 200 else {}
    facts = data.get("facts", {}) if isinstance(data, dict) else {}
    for window in facts.get("readings", []):
        if (isinstance(window, dict) and window.get("provider") == "opencode-go"
                and isinstance(window.get("used_percent"), (float, int)) and window["used_percent"] >= 100
                and isinstance(window.get("resets_at"), str) and window["resets_at"] > datetime.datetime.now(datetime.UTC).isoformat()):
            return f"{str(window.get('window_minutes', 'unknown')) + ' minutes'} window resets {window.get('resets_at') or 'later'}"
    return None


def codex_catalog() -> tuple[dict, list[dict]] | None:
    """Codex's config.toml and the model catalog it caches for this account, or None if unreadable."""
    codex = Path.home() / ".codex"
    try:
        config = tomllib.loads((codex / "config.toml").read_text())
        models = [entry for entry in json.loads((codex / "models_cache.json").read_text()).get("models") or []
                  if isinstance(entry, dict)]
    except (OSError, ValueError, AttributeError):
        return None
    return config, models


def codex_model_unavailable(model: str | None) -> str | None:
    """Why Codex's catalog for this account has no model by this name, else None.

    Codex sends the slug as given, so a name its ChatGPT login lacks
    (openai/gpt-6.1-sol for gpt-6.1-sol) fails the first turn with 400
    model_not_found and leaves an idle root. Best effort: no --model, an
    unreadable config/cache, an empty catalog, an API key login or a custom
    model provider launches.
    """
    catalog = codex_catalog()
    if not model or catalog is None or not catalog[1]:
        return None
    config, models = catalog
    profiles = config.get("profiles")
    profile = profiles.get(str(config.get("profile"))) if isinstance(profiles, dict) else None
    provider = (profile if isinstance(profile, dict) else {}).get("model_provider") or config.get("model_provider") or "openai"
    try:
        login = json.loads((Path.home() / ".codex" / "auth.json").read_text()).get("auth_mode")
    except (OSError, ValueError, AttributeError):
        login = None
    slugs = [str(entry.get("slug")) for entry in models if entry.get("slug")]
    if provider != "openai" or login != "chatgpt" or model in slugs:
        return None
    bare = model.rpartition("/")[2]
    if bare in slugs:
        return f"Codex takes bare model names: pass --model {bare}, not {model}"
    listed = ", ".join(str(entry.get("slug")) for entry in models if entry.get("slug") and entry.get("visibility") != "hide")
    return f"Codex's model catalog for this account has no {model}; pass --model with one of: {listed}"


def codex_daybreak_unavailable(model: str | None) -> str | None:
    """Why a Codex Daybreak launch on this model (or the configured default) cannot start, else None.

    Codex rejects a model its cache lists without Daybreak before the first turn,
    which leaves a TUI root idle with no turn. Best effort: an unreadable
    config/cache or an unknown model launches.
    """
    catalog = codex_catalog()
    if catalog is None:
        return None
    config, models = catalog
    model = model or config.get("model")

    def daybreak(entry: dict) -> bool | None:
        access = (entry.get("available_access_programs") or {}).get("cyber")
        return "daybreak_blue" in access if isinstance(access, list) else None

    if not any(entry.get("slug") == model and daybreak(entry) is False for entry in models):
        return None
    ready = ", ".join(str(entry.get("slug")) for entry in models if daybreak(entry) and entry.get("visibility") != "hide")
    return f"Codex's model catalog for this account does not offer Daybreak on {model}; pass --model {ready or '<a Daybreak model>'} or --daybreak off"


def credential_shims() -> Path:
    """Aico's credential shims, installed on agent hosts only (scripts/install-worker.sh)."""
    return Path.home() / ".local/lib/aico/auth-bin"


def through_credential_shim(command: str) -> bool:
    """Whether this host launches the command through Aico's credential shim, which
    fetches the tool's credential as it starts, so this host's own logins say nothing.
    st runs this script with its own PATH and env, so look at the install, not PATH."""
    return os.access(credential_shims() / command, os.X_OK)


def agent_host() -> str | None:
    """This agent host's name, or None on the workstation."""
    return (os.environ.get("ST_AGENT_HOST")
            or (socket.gethostname().partition(".")[0] if credential_shims().is_dir() else None))


def pi_provider_unavailable(model: str | None) -> str | None:
    """Why Pi cannot authenticate this model's provider, else None.

    Pi opens the session and only then fails "No API key found for <provider>",
    so a wrong alias (opencode for opencode-go) leaves an empty root. Mirrors Pi:
    an auth.json entry under the exact provider name, a models.json custom
    provider, or a key Pi's own env resolver finds in the launch env or
    ~/.env.local. Best effort: a bare model, a provider Pi has no key variable
    for, or a missing Pi install or node launches.
    """
    provider = model.partition("/")[0] if model and "/" in model else ""
    if not provider or through_credential_shim("pi"):
        return None
    agent_dir = Path(os.environ.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi" / "agent").expanduser()
    try:
        saved = json.loads((agent_dir / "auth.json").read_text())
    except FileNotFoundError:
        saved = {}
    except (OSError, ValueError):
        return None
    try:
        custom = json.loads((agent_dir / "models.json").read_text()).get("providers") or {}
    except FileNotFoundError:
        custom = {}
    except (OSError, ValueError, AttributeError):
        return None
    if not isinstance(saved, dict) or provider in saved or provider in custom:
        return None
    install = Path(os.environ.get("PI_MANAGED_INSTALL_ROOT") or agent_dir / "install")
    try:
        version = (install / "current-version").read_text().strip()
        env = dict(os.environ)
        env_local = Path.home() / ".env.local"
        for line in env_local.read_text().splitlines() if env_local.exists() else []:
            name, sep, value = line.partition("=")
            name = name.strip().removeprefix("export ").strip()
            if sep and name and not name.startswith("#"):
                env.setdefault(name, value.strip().strip("\"'"))
        module = install / "releases" / version / "node_modules/@earendil-works/pi-ai/dist/env-api-keys.js"
        probe = subprocess.run(["node", "--input-type=module", "-e", PI_ENV_KEY_PROBE, str(module), provider],
                               env=env, capture_output=True, text=True, timeout=5, check=True)
        result = json.loads(probe.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    if not result.get("known") or result.get("found"):
        return None
    logins = ", ".join(sorted(name for name in saved if isinstance(name, str))) or "none"
    # Provider names only: auth.json values are credentials.
    return (f"Pi has no credential for provider {provider} (--model {model}): no {provider} login in auth.json "
            f"and no key in the environment; saved logins: {logins}")


def blank_slate_workspace(request_id: str) -> str:
    """The Blank Slate workspace for this request: fixed per request ID so a retry
    sends the same body; Tether creates it (packages/tether/src/lifecycle/tui/blank-slate.ts)."""
    return str(Path.home() / ".local" / "share" / "aico" / "blank-slate" / request_id)


def st_prompt(*args: str) -> typing.Any:
    """`st prompt ...` as JSON: Aico's prompt store through ST's own client."""
    try:
        result = subprocess.run(["st", "--no-compact", "prompt", *args], capture_output=True, text=True,
                                timeout=30, check=False)
        if result.returncode == 0:
            return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    raise ValueError(f"st prompt {' '.join(args)} failed; check the prompt slug and that Aico is up")


def resolve_instructions(selection: str) -> dict:
    """The prompt revision `PROMPT[@REVISION]` names, as the snapshot
    Tether keeps for the session. REVISION is a revision id or a unique prefix
    of one; without it, the revision holding the prompt's current content."""
    slug, _, wanted = selection.partition("@")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}", slug) or (
            wanted and not re.fullmatch(r"[0-9a-f-]{4,36}", wanted)):
        raise ValueError("expected --instructions PROMPT or PROMPT@REVISION (see st prompt revisions PROMPT)")
    listing = st_prompt("revisions", slug, "--limit", "100")
    revisions = [r for r in (listing.get("revisions") if isinstance(listing, dict) else None) or []
                 if isinstance(r, dict) and isinstance(r.get("content"), str) and isinstance(r.get("id"), str)]
    if wanted:
        matches = [r for r in revisions if r["id"].startswith(wanted)]
        if len(matches) != 1:
            raise ValueError(f"{'more than one' if matches else 'no'} recent revision of {slug} starts with "
                             f"{wanted} (see st prompt revisions {slug})")
    else:
        current = st_prompt("get", slug)
        matches = [r for r in revisions if r["content"] == (current or {}).get("content")][:1]
        if not matches:
            raise ValueError(f"{slug} has no saved revision of its current content; pick one with "
                             f"--instructions {slug}@REVISION (see st prompt revisions {slug})")
    revision = matches[0]
    content = revision["content"]
    if (not content.strip() or len(content.encode("utf-8")) > INSTRUCTIONS_BYTES or "'''" in content
            or re.search(r"[\x00-\x08\x0b-\x1f\x7f]", content)):
        raise ValueError(f"revision {revision['id']} of {slug} can't be used as instructions: it is empty, over "
                         f"{INSTRUCTIONS_BYTES} bytes, or holds control characters or three single quotes")
    return {"prompt": slug, "name": revision.get("prompt_name") or slug, "revision": revision["id"],
            "contentHash": revision.get("content_hash"), "createdAt": revision.get("created_at"),
            "content": content}


def launch_row(role: str, tool: str, model: str | None = None, project: str | None = None) -> dict | None:
    """Aico's launch-table row for this work role and tool (GET /api/models/launch-defaults,
    what `st models route --role ROLE --tool TOOL` shows), judged for the explicit model and the
    project: the row carries Aico's `allowed` and `deny_reason`. None when the table can't be
    read. Raises ValueError when Aico has no such work role, so a typo such as `tester` fails
    here instead of launching as an unknown role with the full delivery."""
    args = ["models", "route", "--role", role, "--tool", tool, "--json"]
    if model:
        args += ["--model", model]
    if project:
        args += ["--project", project]
    answer = aico_read(args)
    if answer is None:
        return None
    status, data = answer
    if status == 422:
        # Aico's error envelope ({"error", "message"}), or FastAPI's own ({"detail"}).
        detail = (data.get("message") or data.get("detail")) if isinstance(data, dict) else None
        if not isinstance(detail, str) or "Unknown work role" not in detail:
            return None  # e.g. an unknown tool: Tether answers with its supportedTools
        detail = re.sub(r"[^\x20-\x7e]", "", detail)[:600]
        raise ValueError(f"--work-role {role} is not a work role Aico knows. {detail}".strip())
    try:
        rows, registered = data["rows"], data["work_roles"]
    except (KeyError, TypeError):
        return None
    if (status != 200 or not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], dict)
            or not isinstance(registered, list)):
        return None
    if role not in registered:
        roles = [str(r) for r in rows[0].get("work_roles") or []]
        raise ValueError(f"--work-role {role} is a job, not a work role: "
                         + (f"use --work-role {' or '.join(roles)}" if roles else
                            f"use one of {', '.join(str(r) for r in registered)}"))
    row = dict(rows[0])
    for key in ("allowed", "deny_reason"):  # on the row or beside it: either way it judges this one row
        if key not in row and key in data:
            row[key] = data[key]
    return row


def launch_refusal(role: str, tool: str, model: str | None, row: dict | None,
                   project: str | None = None) -> str | None:
    """Why this launch is refused under Aico's launch rules, else None. Without a readable
    answer (no row, or a row that does not say allowed) only the safety floor applies."""
    if row is None or not isinstance(row.get("allowed"), bool):
        is_claude = tool == CLAUDE_TOOL or any(token in (model or "").lower() for token in CLAUDE_MODEL_TOKENS)
        if is_claude and (role in CLAUDE_FLOOR_ROLES or (
                role in CLAUDE_FLOOR_PROJECT_ROLES and project == CLAUDE_FLOOR_PROJECT_ROLES[role])):
            return (f"Aico's launch rules could not be read, and Claude is never launched for {role} "
                    "work without them; use codex or pi, or retry once Aico answers")
        return None
    if row["allowed"]:
        return None
    reason = re.sub(r"[\x00-\x1f\x7f]", " ", str(row.get("deny_reason") or "Aico's launch rules deny it"))[:300]
    return (f"{tool}{f' --model {model}' if model else ''} is not allowed for {role} work: {reason.rstrip('.')}. "
            f"See the options: st models route --role {role}")


def no_plan_refusal(role: str, tool: str, row: dict | None) -> str | None:
    """Why a launch can't work: the table says its subscription has no plan, so the tool would
    sit on a login or error screen with nobody there. Another row of the table is the way on."""
    usage = row.get("usage") if row else None
    if not isinstance(usage, dict) or usage.get("status") != "no_plan":
        return None
    since = str(usage.get("plan_ended_at") or "")
    try:
        since = " since " + datetime.datetime.fromisoformat(since).astimezone().strftime("%b %-d, %-I:%M %p %Z")
    except ValueError:
        since = ""
    return (f"{tool} has no plan{since}, so it would only sit on a login or error screen. "
            f"Use another tool: st models route --role {role}. "
            "This lifts by itself once its use shows again, or with a new plan row in usage-plans.json.")


def apply_launch_defaults(args: argparse.Namespace, row: dict) -> dict:
    """Fill what the caller left out from the table row; explicit flags always win. Effort and
    Daybreak come with the table's model only. Returns what was filled."""
    applied: dict = {}
    if args.resume_session is not None:
        return applied
    if (row.get("context") == "blank-slate" and not args.blank_slate
            and args.project is None and args.project_root is None):
        args.blank_slate = True
        applied["context"] = "blank-slate"
    model = row.get("model")
    if (args.tool in LAUNCH_TOOLS and args.model is None and row.get("use", True) is True
            and isinstance(model, str) and model):
        args.model = applied["model"] = model
        if args.reasoning_effort is None and row.get("effort") in EFFORTS:
            args.reasoning_effort = applied["reasoningEffort"] = row["effort"]
    if (args.tool == "codex" and args.model == model and args.daybreak is None
            and isinstance(row.get("daybreak"), bool)):
        # Daybreak belongs to the table's model, also when the caller names that model itself.
        args.daybreak = "on" if row["daybreak"] else "off"
        applied["daybreak"] = row["daybreak"]
    return applied


def retry_flags(applied: dict) -> list[str]:
    """The flags that repeat what the launch table filled in."""
    flags = ["--blank-slate"] * (applied.get("context") == "blank-slate")
    for key, flag in (("model", "--model"), ("reasoningEffort", "--reasoning-effort")):
        if key in applied:
            flags += [flag, str(applied[key])]
    if "daybreak" in applied:
        flags += ["--daybreak", "on" if applied["daybreak"] else "off"]
    return flags


def host_tool_unavailable(collector: Collector, endpoint: str, host: str, tool: str) -> str | None:
    """Why the host's Tether cannot start a root with this tool, else None.

    Best effort, like the local catalog checks: a host that is off or still
    connecting can't answer, so the create goes ahead and the host's own Tether
    refuses an unsupported tool after it is up."""
    try:
        status, data = collector.receipt(endpoint, f"/v1/tools?host={quote(host)}", timeout=5)
    except Unavailable:
        return None
    if status == 400 and data.get("error") == "unknown_host":
        return f"no host named {host} in ~/.config/tether/hosts.json"
    items = data.get("items") if status == 200 else None
    if not isinstance(items, list):
        return None
    tools = [item for item in items if isinstance(item, dict)]
    match = next((item for item in tools if item.get("slug") == tool), None)
    if match and match.get("enabled") and match.get("rootCapable"):
        return None
    usable = ", ".join(str(item.get("slug")) for item in tools if item.get("enabled") and item.get("rootCapable"))
    return f"{host} cannot start --tool {tool}; tools it can start: {usable or 'none'}"


def entry_api_refusal(collector: Collector, endpoint: str, tool: str) -> str | None:
    """Why this computer's Tether cannot take an entry for `tool`, or None. An older one would
    refuse the body without saying that its version is why."""
    status, data = collector.receipt(endpoint, "/v1/version", timeout=5)
    version = data.get("apiVersion") if status == 200 else None
    needed = ENTRY_API[tool]
    if isinstance(version, int) and version >= needed:
        return None
    shown = f"API {version}" if isinstance(version, int) else "no API version"
    return f"--entry for {tool} needs Tether API {needed} or later; this computer's Tether answers {shown}"
