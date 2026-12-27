#!/usr/bin/env python3
"""Sign reviewed portable Aico releases, or follow one pinned private channel."""

import argparse
import base64
import datetime
import fcntl
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

HOME = Path.home()
CONFIG = HOME / ".config/aico/collab-release.json"
PIN_FILE = HOME / ".config/aico/release-pin.json"
STATE = HOME / ".local/state/aico/collab-release"
MODE_FILE = STATE / "mode.json"
OP_FILE = STATE / "op.json"
QUEUED_INSTALL = STATE / "queued-install.json"
QUEUED_ASSET = STATE / "queued-install.tar.gz"
BASE = HOME / ".local/lib/aico/collab"
CURRENT = BASE / "current"
UNITS = HOME / ".config/systemd/user"
SERVICES = ("tether@default.service", "aico-web.service", "aico-jobs.service")
TRIGGERS = ("aico-collab-release.timer", "aico-collab-release.path")
MANIFEST = "collab-release.json"
VALID_MODES = ("auto", "manual", "pinned")
MAX_PIN_REASON_LEN = 160
SECRET_REASON_RE = re.compile(
    r"(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|"
    r"sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|"
    r"\bBearer\s+[A-Za-z0-9._-]{16,})",
    re.IGNORECASE,
)
SERVICE_UNIT = b"""[Unit]
Description=Check signed Collab Aico releases
After=network-online.target tether@default.service aico-web.service
[Service]
Type=oneshot
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/python3 %h/.local/lib/aico/collab/updater.py timer
"""
DOMAIN = b"aico-collab-release-v1\n"
# DER SubjectPublicKeyInfo for RFC 8410 id-Ed25519 and a 32-byte public key.
ED25519 = bytes.fromhex("302a300506032b6570032100")
PLATFORMS = ["linux-x64", "linux-arm64"]
ARCH = {"x86_64": "x64", "aarch64": "arm64"}.get(platform.machine(), platform.machine())
HOST = f"{platform.system().lower()}-{ARCH}"
ENV = {k: os.environ[k] for k in ("HOME", "USER", "LOGNAME", "PATH", "LANG", "XDG_RUNTIME_DIR",
                                  "DBUS_SESSION_BUS_ADDRESS", "ST_HEAVY_LEASE") if k in os.environ}
# One migration of the standalone installer layout. All paths then traverse
# one pointer, including the systemd units, shims, UI, guard and CLI.
LINKS = {
    ".local/bin/st": "packages/cli/scripts/aico",
    ".local/bin/aico": "packages/cli/scripts/aico",
    ".local/bin/tether": ".home/.local/lib/tether/bin/tether",
    ".local/lib/tether": ".home/.local/lib/tether",
    ".local/bin/aico-hook": ".home/.local/lib/aico/hook/current/aico-hook",
    ".local/lib/aico/hook/current": ".home/.local/lib/aico/hook/current",
    ".local/lib/aico/web/current": "packages/web-frontend/out",
    ".local/lib/aico/ops": ".",
    ".pi/agent/extensions/model-guard.ts": "packages/tether/integrations/pi/model-guard.ts",
    ".local/lib/aico/collab/updater.py": "scripts/collab-release.py",
    **{f".config/systemd/user/{u}": f"units/{u}" for u in SERVICES},
}


class Fault(Exception):
    """A safe diagnostic. Never print arbitrary subprocess errors or raw JSON."""


class Offline(Exception):
    pass


class Recovering(Exception):
    """Tether owns a pending restore. Never trigger another restart."""


ERRORS = (Fault, OSError, ValueError, KeyError, AttributeError, IndexError, TypeError,
          OverflowError, tarfile.TarError, subprocess.SubprocessError, EOFError)


def require(condition, message):
    if not condition:
        raise Fault(message)


def run(*args, error, env=ENV, data=b"", cwd=HOME):
    try:
        result = subprocess.run(args, check=False, cwd=cwd, env=env, input=data, capture_output=True)
    except OSError:
        raise Fault(error) from None
    require(result.returncode == 0, error)
    return result.stdout


def atomic(path, body, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(body)
        out.flush()
        os.fsync(out.fileno())
    os.chmod(out.name, mode)
    os.replace(out.name, path)


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write(path, value, mode=0o600):
    atomic(path, (json.dumps(value, sort_keys=True) + "\n").encode(), mode=mode)


def read(path):
    return json.loads(path.read_bytes()) if path.exists() else {}


def utc_now():
    return datetime.datetime.now(datetime.UTC).isoformat()


def validate_reason(raw):
    if raw is None:
        return None
    require(isinstance(raw, str), "Pin reason must be plain text.")
    cleaned = raw.strip()
    if not cleaned:
        return None
    require(len(cleaned) <= MAX_PIN_REASON_LEN,
            f"Pin reason must be at most {MAX_PIN_REASON_LEN} characters.")
    require(all(32 <= ord(ch) != 127 for ch in cleaned),
            "Pin reason must be single-line plain text without control characters.")
    require(not SECRET_REASON_RE.search(cleaned),
            "Pin reason must not contain tokens or private keys.")
    return cleaned


def parse_sequence(release_id):
    if not isinstance(release_id, str):
        return None
    match = re.match(r"^(\d+)-[0-9a-f]{12}$", release_id)
    return int(match[1]) if match else None


def hosted_commit(active):
    # A first enrollment can migrate a standalone installation. After enrollment
    # ops normally resolves through collab/current. A direct managed release in
    # its place belongs to the workstation, regardless of signed sequence.
    # On first activation CURRENT moves before ops. A pending migration
    # must still be recoverable if power failed between those two links.
    signed = isinstance(active, dict) and active.get("current")
    if not signed and (not CURRENT.is_symlink() or (STATE / "pending.json").exists()):
        return None
    ops = BASE.parent / "ops"
    if not ops.is_symlink():
        return None
    ops = ops.resolve()
    if (ops.parent == (BASE.parent / "releases").resolve()
            and re.fullmatch(r"[0-9a-f]{40}", ops.name) and ops.is_dir()):
        return ops.name
    return None


def installed_meta(active, hosted):
    if hosted:
        return None, hosted, None, False
    current = active.get("current") if isinstance(active, dict) else None
    if not isinstance(current, dict):
        current = None
    installed = current.get("id") if current and isinstance(current.get("id"), str) else None
    commit = current.get("commit") if current and isinstance(current.get("commit"), str) else None
    if commit and not re.fullmatch(r"[0-9a-f]{40}", commit):
        commit = None
    if not commit:
        meta_file = CURRENT / "release-meta.json"
        try:
            if meta_file.is_file():
                meta = json.loads(meta_file.read_bytes())
                candidate = meta.get("sourceCommit")
                if isinstance(candidate, str) and re.fullmatch(r"[0-9a-f]{40}", candidate):
                    commit = candidate
        except (OSError, ValueError, TypeError):
            pass
    if not commit:
        ops = HOME / ".local/lib/aico/ops"
        try:
            if ops.exists():
                name = ops.resolve().name
                if re.fullmatch(r"[0-9a-f]{40}", name):
                    commit = name
        except OSError:
            pass
    seq = current.get("sequence") if current and type(current.get("sequence")) is int else None
    if seq is None:
        seq = parse_sequence(installed)
    can_rollback = bool(current and isinstance(active, dict) and "previous" in active)
    return installed, commit, seq, can_rollback


def read_pin_state():
    """Read mode.json and release-pin.json. Fail closed if either exists and is malformed/unreadable."""
    pin_corrupt = False
    pin_active = False
    pin_reason = None
    pinned_version = None

    if PIN_FILE.exists() or PIN_FILE.is_symlink():
        try:
            if PIN_FILE.is_symlink() or not PIN_FILE.is_file():
                pin_corrupt = True
            else:
                doc = json.loads(PIN_FILE.read_bytes())
                if not isinstance(doc, dict) or type(doc.get("pinned")) is not bool:
                    pin_corrupt = True
                elif doc["pinned"] is True:
                    pin_active = True
                    reason = doc.get("reason")
                    if isinstance(reason, str):
                        pin_reason = reason.strip()[:MAX_PIN_REASON_LEN] or None
                    version = doc.get("version")
                    if isinstance(version, str) and version.strip():
                        pinned_version = version.strip()[:64]
        except (OSError, ValueError, TypeError):
            pin_corrupt = True

    mode_doc = None
    mode_corrupt = False
    if MODE_FILE.exists() or MODE_FILE.is_symlink():
        try:
            if MODE_FILE.is_symlink() or not MODE_FILE.is_file():
                mode_corrupt = True
            else:
                doc = json.loads(MODE_FILE.read_bytes())
                if not isinstance(doc, dict) or doc.get("mode") not in VALID_MODES:
                    mode_corrupt = True
                else:
                    mode_doc = doc
        except (OSError, ValueError, TypeError):
            mode_corrupt = True

    corrupt = pin_corrupt or mode_corrupt
    if mode_doc and mode_doc["mode"] == "pinned":
        pin_active = True
        if pin_reason is None and isinstance(mode_doc.get("pinReason"), str):
            pin_reason = mode_doc["pinReason"].strip()[:MAX_PIN_REASON_LEN] or None
        if pinned_version is None and isinstance(mode_doc.get("pinnedVersion"), str):
            pinned_version = mode_doc["pinnedVersion"].strip()[:64] or None

    if corrupt or pin_active:
        mode = "pinned"
    elif not enabled():
        mode = "disabled"
    elif mode_doc:
        mode = mode_doc["mode"]
    else:
        # Migration compatibility: already-enrolled guest without mode.json preserves auto mode.
        mode = "auto"

    return {
        "mode": mode,
        "pinned": pin_active or corrupt,
        "corrupt": corrupt,
        "pinReason": pin_reason,
        "pinnedVersion": pinned_version,
    }


def ensure_timer_unit(*, reload_daemon=True):
    """Ensure aico-collab-release.service invokes `updater.py timer` (not `update`)."""
    service = UNITS / "aico-collab-release.service"
    changed = True
    try:
        if service.is_file() and service.read_bytes() == SERVICE_UNIT:
            changed = False
    except OSError:
        changed = True
    if changed:
        atomic(service, SERVICE_UNIT, mode=0o644)
        if reload_daemon:
            systemctl("daemon-reload")
    return changed


def resolve_op_file(op_file):
    if op_file is None:
        return None
    STATE.mkdir(parents=True, exist_ok=True)
    expected = (STATE / "op.json").resolve()
    require(not op_file.is_symlink(), "Invalid operation state file.")
    parent = op_file.parent.resolve()
    require(parent == expected.parent and op_file.name == expected.name,
            "Operation state file must be ~/.local/state/aico/collab-release/op.json.")
    return expected


def write_op_state(path, record):
    if path is None:
        return
    write(path, record, mode=0o600)


def digest(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def public_key(raw):
    require(len(raw) == len(ED25519) + 32 and raw.startswith(ED25519),
            "Expected an Ed25519 public key.")
    return raw


def validate(config):
    keys = config["keys"]
    require(isinstance(keys, list) and 1 <= len(keys) <= 4 and len(keys) == len(set(keys)),
            "Pin one to four distinct release signing keys.")
    for key in keys:
        raw = public_key(base64.b64decode(key, validate=True))
        require(base64.b64encode(raw).decode() == key, "Use canonical base64 signing keys.")
    if "directory" in config:
        require(set(config) == {"keys", "directory"} and Path(config["directory"]).is_absolute(),
                "Use an absolute local channel directory.")
    else:
        require(set(config) == {"keys", "repository", "ghConfigDir"}
                and re.fullmatch(r"[\w-]+/[\w-][\w.-]*", config["repository"], re.ASCII)
                and Path(config["ghConfigDir"]).is_absolute(),
                "Provide a private owner/repository and a dedicated absolute ghConfigDir.")
    return config


def pack(args):
    from collab_release_pack import archive, export

    require(args.sequence > 0, "Release sequence must be positive.")
    key = args.signing_key.absolute()
    require(key.is_file() and not key.is_symlink() and not (key.stat().st_mode & 0o077),
            "Use a private signing key readable only by its owner.")
    public_key(run("openssl", "pkey", "-in", key, "-pubout", "-outform", "DER",
                   error="Cannot read release signing key."))
    args.out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.out) as work:
        root = Path(work) / "source"
        root.mkdir()
        try:
            export(args.commit, root, args.team)
        except ValueError as exc:
            # Parser exceptions can include fragments of the offending input.
            raise Fault(str(exc) if type(exc) is ValueError else "Invalid release source.") from None
        go = re.search(r"^go (\d+\.\d+)", (root / "native/hook/go.mod").read_text(), re.MULTILINE)
        if not go:
            raise Fault("Missing hook Go requirement.")
        asset = Path(work) / "source.tar.gz"
        archive(root, asset)
        sha = digest(asset)
        payload = {
            "format": "aico-collab-release-v1", "commit": args.commit, "sequence": args.sequence,
            "platforms": PLATFORMS, "requirements": {"node": "22.19", "go": go[1], "python": "3.11"},
            "sha256": sha, "size": asset.stat().st_size, "team": bool(args.team),
        }
        body = json.dumps(payload, sort_keys=True, separators=(",", ":"))
        message = Path(work) / "message"
        message.write_bytes(DOMAIN + body.encode())
        signature = run("openssl", "pkeyutl", "-sign", "-rawin", "-inkey", key, "-in", message,
                        error="Could not sign the manifest.")
        asset.replace(args.out / f"{sha}.tar.gz")
        write(args.out / MANIFEST, {"payload": body, "signature": base64.b64encode(signature).decode()})
        return payload


def verify(envelope, keys, temp):
    payload = envelope["payload"]
    signature = temp / "signature"
    signature.write_bytes(base64.b64decode(envelope["signature"], validate=True))
    message = temp / "message"
    message.write_bytes(DOMAIN + payload.encode())
    public = temp / "public.der"
    for key in keys:
        public.write_bytes(public_key(base64.b64decode(key, validate=True)))
        result = subprocess.run(
            ["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-keyform", "DER",
             "-inkey", public, "-in", message, "-sigfile", signature],
            check=False, capture_output=True, env=ENV,
        )
        if result.returncode == 0:
            break
    else:
        raise Fault("Release signature does not match any approved key.")
    data = json.loads(payload)
    require(data["format"] == "aico-collab-release-v1"
            and re.fullmatch("[0-9a-f]{40}", data["commit"])
            and re.fullmatch("[0-9a-f]{64}", data["sha256"])
            and all(type(data[k]) is int and data[k] > 0 for k in ("sequence", "size"))
            and type(data["team"]) is bool,
            "Invalid signed release manifest.")
    require(HOST in PLATFORMS and HOST in data["platforms"], "Unsupported guest platform.")
    req = data["requirements"]
    require(all(re.fullmatch(r"\d+\.\d+", req[k]) for k in ("node", "python", "go")),
            "Unknown runtime requirements.")
    return data


def channel(config):
    """Resolve the stable release once. Download both assets by immutable id."""
    if "directory" in config:
        directory = Path(config["directory"])
        if not directory.is_dir():
            raise Offline()

        def copy(name, target):
            source = directory / name
            require(source.is_file() and not source.is_symlink(), "Release asset missing or invalid.")
            shutil.copyfile(source, target)

        return copy

    repo = config["repository"]
    # Never inherit ambient token overrides, a project remote, or GH_HOST.
    env = dict(ENV, GH_CONFIG_DIR=config["ghConfigDir"], GH_PROMPT_DISABLED="1", GH_NO_UPDATE_NOTIFIER="1")
    require(Path(env["GH_CONFIG_DIR"]).is_dir(), "Missing release channel GitHub login directory.")

    def api(endpoint, output=subprocess.PIPE):
        args = ["gh", "api", "--hostname", "github.com", f"repos/{repo}{endpoint}"]
        if output != subprocess.PIPE:
            args += ["-H", "Accept: application/octet-stream"]
        result = subprocess.run(args, check=False, cwd=HOME, env=env, stdin=subprocess.DEVNULL,
                                stdout=output, stderr=subprocess.PIPE)
        if result.returncode:
            if re.search(rb"(?i)(connect|timeout|network|no such host|name resolution|offline)", result.stderr):
                raise Offline()
            raise Fault("GitHub refused the release request. Check the scoped login and stable release.")
        return result.stdout

    info = json.loads(api(""))
    require(info["private"] is True and info["full_name"].lower() == repo.lower(),
            "Release repository is public or has moved.")
    release = json.loads(api("/releases/latest"))
    require(release["draft"] is False and release["prerelease"] is False, "Expected a stable release.")

    def download(name, target):
        ids = [a["id"] for a in release["assets"] if a["name"] == name]
        require(len(ids) == 1 and type(ids[0]) is int, "Missing stable release asset.")
        with target.open("xb") as out:
            api(f"/releases/assets/{ids[0]}", out)

    return download


def extract(asset, root):
    # No extractall, links, devices, setuid bits, owner restoration or overwrites.
    with tarfile.open(asset, mode="r:gz") as tar:
        for member in tar:
            name = Path(member.name)
            require(member.isfile() and not name.is_absolute() and ".." not in name.parts
                    and name.as_posix() == member.name and member.mode in (0o644, 0o755)
                    and not name.parts[0].startswith("."),
                    "Unsafe file in the signed release.")
            dest = root / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            stream = tar.extractfile(member)
            require(stream is not None, "Invalid archive file.")
            with dest.open("xb") as out:
                shutil.copyfileobj(stream, out)
            dest.chmod(member.mode)


def systemctl(*args, error=None):
    return run("systemctl", "--user", "--no-ask-password", *args,
               error=error or f"User systemd {args[0]} failed.")


def tether(*args):
    return json.loads(run(HOME / ".local/bin/tether", "--json", *args,
                          error="Cannot verify Tether session continuity."))


def independent_pane(row):
    # Capture only identity evidence. The native conversation and all content
    # stay with Tether. No shell commands or prompts are saved for replay.
    sid = row["id"]
    full = tether("sessions", "get", sid)
    target = full["tmux"]
    info = tether("sessions", "diagnostics", sid)
    pane, owner = info["tmux"], info["ownership"]
    server = pane["server"]
    scopes = [server["scopeUnit"], owner["scopeUnit"]]
    require(row["status"] == full["status"] == "running" and not full.get("host")
            and sid == full["id"] == owner["widgetId"] and owner["sessionId"] == full["ownershipId"]
            and row["lifecycleVersion"] == full["lifecycleVersion"] == owner["lifecycleVersion"] >= 1
            and all(full.get(k) and row.get(k) == full[k] for k in ("generation", "ownershipId", "tool"))
            and all(target.get(k) and row["tmux"].get(k) == target[k] for k in ("serverId", "sessionId", "paneId"))
            and pane["state"] == "present" and pane["session"] == target["sessionId"]
            and pane["paneCount"] == 1 and pane["pid"] > 0 and owner["paneId"] == target["paneId"]
            and (full["tool"] == "shell" or info["supervisor"] in ("python", "legacy"))
            and server["kind"] == "managed" and server["runtimeState"] == "reachable"
            and server["phase"] == "active" and server["pid"] > 0
            and server["id"] == target["serverId"] and owner["launchState"] == "dispatched"
            and re.fullmatch(r"[a-f0-9]{8,64}", server["id"])
            and scopes[0] in (f"aico-tmux-server-{server['id']}.service", f"aico-tmux-server-{server['id']}.scope")
            and re.fullmatch(r"tmux-spawn-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.scope", scopes[1], re.IGNORECASE)
            and all(re.fullmatch(r"[0-9a-f]{32}", value, re.IGNORECASE)
                    for value in (server["invocationId"], owner["scopeInvocationId"])),
            "Cannot confirm independent ownership of a running session.")
    native = full.get("resumeId")
    return {"owner": full["ownershipId"], "tool": full["tool"], "generation": full["generation"],
            "pane": [*scopes, target["serverId"], target["sessionId"], target["paneId"], pane["pid"],
                     server["pid"], server["invocationId"], owner["scopeInvocationId"]],
            "conversation": hashlib.sha256(native.encode()).hexdigest() if native else None}


def live_panes(allow_tmux):
    rows = tether("sessions", "list")["items"]
    require(isinstance(rows, list), "Cannot check live Tether sessions.")
    active = [r for r in rows if not r.get("host") and r.get("status") != "ended"]
    if active and not allow_tmux:
        return None
    try:
        panes = {row["id"]: independent_pane(row) for row in active}
        conversations = [pane["conversation"] for pane in panes.values() if pane["conversation"]]
        if len(panes) == len(active) and len(set(conversations)) == len(conversations):
            return panes
    except ERRORS:
        pass
    return None


def busy():
    return live_panes(False) is None


def recovering(expected=None):
    report = tether("reboot", "status")
    recovery = tether("recovery", "status")
    return (any(expected is None or row["id"] in expected for row in report["pending"])
            or any((row["state"] in ("waiting", "recovering") if expected is None
                    else row["id"] in expected and row["state"] != "recovered")
                   for row in recovery["sessions"]))


def verify_panes(expected):
    if not expected:
        return
    actual = live_panes(True)
    problem = ("Cannot confirm all previous Tether sessions. Check their recovery status. "
               "If they have ended, rollback can restore the previous installation when idle.")
    if recovering(expected):
        raise Recovering
    require(actual is not None, problem)
    for sid, old in expected.items():
        current = actual.get(sid)
        require(current and current["owner"] == old["owner"] and current["tool"] == old["tool"], problem)
        if old["conversation"]:
            require(old["conversation"] == current["conversation"], problem)
        # Earlier updaters recorded only the first six fields.
        identity = current["pane"][:6] if len(old["pane"]) == 6 else current["pane"]
        if identity == old["pane"] and current["generation"] == old["generation"]:
            continue
        # Tether alone resumes a missing pane. An unrelated new process, a
        # plain shell, an old restore report or a fresh conversation won't do.
        report = tether("reboot", "status")
        require(old["conversation"] and report.get("boot_id")
                and report["boot_id"] == report.get("restore_boot_id")
                and (report.get("restore_started_at") or 0) > (old.get("previousRestore") or 0)
                and (report.get("restore_finished_at") or 0) >= report["restore_started_at"]
                and report.get("failed") == [] and report.get("pending") == []
                and any(r.get("id") == sid and r.get("resumed") is True for r in report.get("restored", [])),
                problem)


def port():
    require((HOME / ".config/aico/users.json").is_file(), "This guest has not joined Collab Aico.")
    value = read(HOME / ".config/aico/identity.json").get("runtime", {}).get("backend_port")
    require(type(value) is int and 0 < value <= 65535, "Missing guest identity or web port.")
    return value


def restart():
    systemctl("daemon-reload")
    systemctl("restart", *SERVICES)
    verify_health()


def verify_health():
    health = json.loads(run(
        "curl", "--noproxy", "*", "--retry-connrefused", "--retry", "30", "--retry-delay", "1",
        "-fsS", f"http://127.0.0.1:{port()}/health", error="Web health check failed.",
    ))
    require(health.get("service") == "aico-web" and health.get("status") == "healthy"
            and health.get("tether", {}).get("status") == "healthy", "Aico or Tether is unhealthy.")
    for unit in SERVICES:
        systemctl("is-active", "--quiet", unit, error=f"User systemd is-active failed for {unit}.")


def team_action(root, action):
    if (root / "team").is_dir():
        hint = (" Check guest Chromium Snap, systemd login and agent settings."
                if action == "--preflight" else "")
        run("bash", root / "scripts/collab-team.sh", action, root / "team", "--root", root,
            cwd=root, error=f"Team tools and standards failed {action}.{hint}")


def runtime(req):
    def version(value):
        return tuple(map(int, value.split(".")[:2]))

    require(sys.version_info[:2] >= version(req["python"]), "Upgrade guest Python before updating.")
    node = run("node", "-p", "process.versions.node", error="Missing Node.js runtime.")
    require(version(node.decode()) >= version(req["node"]), f"Node.js {req['node']} or newer required.")
    go = Path(f"/usr/lib/go-{req['go']}/bin/go")
    if not go.is_file():
        go = shutil.which("go")
    require(go, f"Go {req['go']} required for the native guard.")
    actual = run(go, "env", "GOVERSION", env=dict(ENV, GOTOOLCHAIN="local"),
                 error="Cannot verify guest Go runtime.")
    require(version(actual.decode().removeprefix("go")) >= version(req["go"]),
            f"Go {req['go']} required for the native guard.")
    return go


def build(root, release, *, guest=False):
    go = runtime(release["requirements"])
    require((root / "team").is_dir() == release["team"], "Team payload mismatch.")
    # Next.js refuses a workspace that contains HOME. Use an empty sibling
    # and keep just the installed libraries, never npm or Go build caches.
    with tempfile.TemporaryDirectory(dir=root.parent) as isolated:
        for name, script, flag in (
            ("Aico", "scripts/install.sh", "--skip-systemd"),
            ("guard", "native/hook/install.sh", "--binary-only"),
        ):
            run(sys.executable, "native/st-sdk/tools_run.py", "--label", f"Build portable {name}", "--",
                "env", f"HOME={isolated}", f"AICO_HOOK_GO={go}", f"AICO_HOOK_REL={release['commit']}",
                "NEXT_TELEMETRY_DISABLED=1", "bash", script, flag, cwd=root,
                error=f"Native {name} build failed. Check guest dependencies and registry connectivity.")
        (root / ".home/.local").mkdir(parents=True)
        (Path(isolated) / ".local/lib").rename(root / ".home/.local/lib")
    # Use the standalone Tether unit. Its managed counterpart re-installs
    # Tether in ExecStartPre, which would mutate an accepted release.
    (root / "units").mkdir()
    for unit in SERVICES:
        source = (root / "packages/tether/deploy/tether@.service" if unit == SERVICES[0]
                  else root / "scripts/systemd" / unit)
        rendered = source.read_text().replace("__PROJECT_ROOT__", "%h/.local/lib/aico/collab/current")
        if release["team"] and unit in SERVICES[:2]:
            # Guests upgrading from the pre-toolkit installer have no browser
            # drop-in yet. The first restart precedes profile activation.
            rendered += ("\n[Service]\nEnvironment=ST_BROWSER_DISABLE_DEFAULT_VM_HOST=1\n"
                         "Environment=ST_BROWSER_LOCAL_CHROME=/snap/bin/chromium\n")
        (root / "units" / unit).write_text(rendered)
    for target in (*LINKS.values(), "packages/cli/dist/aico-cli.mjs", "packages/web-server/dist/aico-web.mjs",
                   "packages/web-server/dist/aico-web-cli.mjs", "packages/web-server/dist/aico-caretaker.mjs",
                   "packages/web-frontend/out/index.html", "packages/jobs/dist/aico-jobs.mjs",
                   "packages/ops/dist/aico-ops.mjs", ".home/.local/lib/tether/dist/tether.mjs"):
        require((root / target).exists(), f"Build missing {target}.")
    guard = root / ".home/.local/lib/aico/hook/current/aico-hook"
    for command, refuse in (("pwd", False), ("git push", True)):
        sample = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}}).encode()
        answer = json.loads(run(guard, "guard", data=sample, cwd=root, env=dict(ENV, HOME=str(root / ".home")),
                                error="The native guard cannot run."))
        denied = answer.get("hookSpecificOutput", {}).get("permissionDecision") == "deny"
        require(denied == refuse, "The installed guard failed its policy check.")
    team_action(root, "--preflight" if guest else "--check")


def replace_link(path, target):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as temp:
        link = Path(temp) / "new"
        link.symlink_to(target)
        link.replace(path)


def switch(target):
    if target:
        root = BASE / "releases" / target["folder"]
        require(root.is_dir(), "Missing local release. Cannot switch versions.")
        replace_link(CURRENT, root)
    # The initial migration is reversible even if power fails halfway through.
    # Preserve the original objects, including relative links, without copying
    # or deleting an existing install. Later releases only switch CURRENT.
    for name, relative in LINKS.items():
        path = HOME / name
        old = BASE / "original" / name
        link = CURRENT / relative
        managed = path.is_symlink() and path.readlink() == link
        if target and not managed:
            if path.exists() or path.is_symlink():
                require(not (old.exists() or old.is_symlink()), "A managed installation path was replaced.")
                old.parent.mkdir(parents=True, exist_ok=True)
                path.rename(old)
            replace_link(path, link)
        elif not target:
            if managed:
                path.unlink()
            if old.exists() or old.is_symlink():
                require(not (path.exists() or path.is_symlink()), "Cannot restore over an unrelated file.")
                old.rename(path)
    if not target:
        CURRENT.unlink(missing_ok=True)
    restart()


def transition(outgoing, target, *, undo):
    # Reversing an activation must use the outgoing release's own undo
    # receipts, even when rolling back to an unversioned installation. The
    # earlier baseline is intentionally not valid as a forward update.
    if undo and outgoing and outgoing.get("folder"):
        team_action(BASE / "releases" / outgoing["folder"], "--rollback")
    switch(target)
    if target and not undo:
        team_action(CURRENT.resolve(), "--apply")


def restore(active, interrupted):
    # A failed rollback must itself be reversed by reapplying the newer release.
    transition(interrupted.get("current"), active.get("current"), undo="held" not in interrupted)


def activation_record(root, release, previous):
    sequence, commit = release["sequence"], release["commit"]
    candidate = f"{sequence}-{commit[:12]}"
    return {
        "current": {"id": candidate, "folder": root.name, "commit": commit, "sequence": sequence},
        "previous": previous,
        "sequence": sequence,
        "sha256": release["sha256"],
        "id": candidate,
    }


def commit_activation(updated, pending, queued=False):
    write(STATE / "active.json", updated)
    sync_dir(STATE)
    if "held" not in updated and CONFIG.is_file():
        try:
            ensure_timer_unit(reload_daemon=True)
        except ERRORS:
            pass
    if queued or "held" in updated:
        clear_queued_install()
    pending.unlink()
    sync_dir(STATE)


def activate(previous, updated, panes=None, queued_digest=None):
    # Keep the accepted state as the recovery point until health and team
    # activation both pass. On a power loss recover it at the next run.
    pending = STATE / "pending.json"
    receipt = dict(updated)
    if queued_digest:
        receipt["queuedDigest"] = queued_digest
    if panes:
        prior = tether("reboot", "status").get("restore_started_at")
        receipt["panes"] = {sid: dict(pane, previousRestore=prior) for sid, pane in panes.items()}
    write(pending, receipt)
    sync_dir(STATE)
    try:
        transition(previous.get("current"), updated["current"], undo="held" in updated)
    except ERRORS as exc:
        # Another restart while a workload is running or being recovered
        # could interrupt it twice. Keep the prior installation as the
        # recovery point and leave this transaction pending instead.
        try:
            require(not panes and not busy() and not recovering(), "Tether is still in use.")
            restore(previous, updated)
        except ERRORS:
            raise Fault("Update failed. Check Tether recovery and the user units before restoring.") from None
        pending.unlink()
        reason = str(exc) if isinstance(exc, Fault) else "Activation failed."
        raise Fault(f"{reason} Restored the previous installation.") from None
    if panes:
        # Health can come up before Tether has finished recovery. From here
        # another invocation only verifies the switch, never repeats it.
        write(pending, dict(receipt, checkingPanes=True))
        sync_dir(STATE)
        verify_panes(receipt["panes"])
    commit_activation(updated, pending, queued=bool(queued_digest))


def install_schedule(config):
    port()
    require(HOST in PLATFORMS, "Only native x86-64 and ARM64 Linux guests are supported.")
    validate(config)
    # Keep a bootstrap independent of the checkout and the first activation.
    if not CURRENT.is_symlink():
        atomic(BASE / "updater.py", Path(__file__).read_bytes(), mode=0o755)
    atomic(UNITS / "aico-collab-release.service", SERVICE_UNIT, mode=0o644)
    atomic(UNITS / TRIGGERS[0], b"""[Unit]
Description=Refresh the Collab Aico release at login and while online
[Timer]
OnStartupSec=1min
OnUnitInactiveSec=1h
[Install]
WantedBy=timers.target
""", mode=0o644)
    atomic(UNITS / TRIGGERS[1], b"""[Unit]
Description=Refresh the Collab Aico release when network configuration changes
[Path]
PathChanged=/etc/resolv.conf
PathChanged=/run/systemd/netif/links
[Install]
WantedBy=default.target
""", mode=0o644)
    systemctl("daemon-reload")
    systemctl("enable", "--now", *TRIGGERS)
    write(CONFIG, config)


def enforce_pin_unlocked(action):
    """Fail-closed pin check called under flock before mutating or activating releases."""
    pin = read_pin_state()
    if pin["corrupt"]:
        raise Fault("Release pin or mode state is unreadable or malformed. Run 'mode manual' or 'mode auto' to reset.")
    if pin["pinned"]:
        if action == "rollback":
            raise Fault("Updates are pinned. Unpin with 'mode manual' or 'mode auto' before rolling back.")
        return pin
    return None


def queued_install():
    row = read(QUEUED_INSTALL)
    if not row:
        return None
    require(isinstance(row, dict) and parse_sequence(row.get("id")) is not None
            and isinstance(row.get("digest"), str) and re.fullmatch(r"[0-9a-f]{64}", row["digest"]),
            "The queued install receipt is invalid. Cancel it and check for updates again.")
    return row


def clear_queued_install():
    QUEUED_INSTALL.unlink(missing_ok=True)
    QUEUED_ASSET.unlink(missing_ok=True)
    sync_dir(STATE)


def clear_interrupted_queue(recorded, selected):
    # A partially written or unrelated selection must not prevent recovery.
    try:
        queued = queued_install()
    except ERRORS:
        return
    if queued and queued["id"] == recorded.get("id") and (not selected or queued["digest"] == selected):
        clear_queued_install()


def verified_asset(asset, release):
    require(asset.is_file() and not asset.is_symlink() and asset.stat().st_size == release["size"]
            and digest(asset) == release["sha256"], "Downloaded release failed its size or SHA-256 check.")


def follow(action, active, temp, selected_digest=None, interrupted=None):
    current = active.get("current")
    installed = current and current["id"]
    if action == "rollback":
        enforce_pin_unlocked("rollback")
        require(current and "previous" in active, "There is no earlier release to restore.")
        if busy() or recovering():
            return "Deferred", {"available": installed}, "Close live Tether sessions before rollback."
        previous = active.get("previous")
        updated = dict(active, current=previous, held=installed)
        del updated["previous"]
        activate(active, updated)
        return ("Ready to update", {"available": installed, "availableCommit": current.get("commit")},
                "Previous version restored. Waiting for a newer release.")
    if action != "check" and enforce_pin_unlocked("update") is not None:
        prior = status()
        available = {k: prior[k] for k in ("available", "availableCommit", "availableDigest")}
        return "Pinned", available, prior["detail"]
    config = validate(read(CONFIG))
    queued = (queued_install() or {}) if action != "check" else {}
    resume = action == "install-queued"
    if resume:
        require(queued, "There is no queued install.")
        envelope = queued["envelope"]
        selected_digest = queued["digest"]
    else:
        fetch = channel(config)
        fetch(MANIFEST, temp / MANIFEST)
        envelope = read(temp / MANIFEST)
    release = verify(envelope, config["keys"], temp)
    sequence = release["sequence"]
    sha = release["sha256"]
    commit = release["commit"]
    candidate = f"{sequence}-{commit[:12]}"
    payload_digest = hashlib.sha256(envelope["payload"].encode()).hexdigest()
    require(selected_digest is None or payload_digest == selected_digest,
            "The signed release changed. Check for updates and select the release again.")
    require(not resume or queued["id"] == candidate, "The queued install receipt does not match the signed release.")
    require(sequence > active.get("sequence", 0)
            or (sequence == active.get("sequence") and sha == active.get("sha256")
                and candidate == active.get("id")), "Stale or conflicting release sequence.")
    available = {"available": candidate, "availableCommit": commit}
    pin_state = read_pin_state()
    if interrupted is not None:
        # Only finish the build already switched into place. The selected digest
        # and the freshly verified channel manifest must still name that build.
        root = CURRENT.resolve(strict=True)
        require(sequence > active.get("sequence", 0) and CURRENT.is_symlink()
                and root.parent == BASE / "releases" and root.name.startswith(candidate + "-")
                and read(root / MANIFEST) == envelope,
                "The interrupted installation does not match the selected signed release.")
    if installed == candidate:
        require(CURRENT.resolve() == BASE / "releases" / current["folder"] and CURRENT.is_dir(),
                "The installed release pointer has changed.")
        if queued and queued["digest"] == payload_digest:
            clear_queued_install()
        if pin_state["pinned"] and not pin_state["corrupt"]:
            detail = (f"Pinned: {pin_state['pinReason']}"
                      if pin_state["pinReason"] else "Updates are pinned.")
            return "Pinned", available, detail
        return "Current", available, "The installed version matches the signed release."
    if candidate == active.get("held"):
        if resume:
            clear_queued_install()
        if pin_state["pinned"] and not pin_state["corrupt"]:
            detail = (f"Pinned: {pin_state['pinReason']}"
                      if pin_state["pinReason"] else "Updates are pinned.")
            return "Pinned", available, detail
        return "Ready to update", available, "Rolled back locally. Waiting for a newer release."
    available["availableDigest"] = payload_digest
    if action == "check":
        if pin_state["corrupt"]:
            raise Fault("Release pin or mode state is unreadable or malformed. Run 'mode manual' or 'mode auto' to reset.")
        if pin_state["pinned"]:
            detail = (f"Pinned: {pin_state['pinReason']}"
                      if pin_state["pinReason"] else "Updates are pinned; newer release verified.")
            return "Pinned", available, detail
        return "Ready to update", available, "Verified a newer signed manifest."
    if action == "install-when-idle":
        require(not queued or queued["digest"] == payload_digest,
                "Cancel the existing queued install before selecting another release.")
        if not queued:
            asset = temp / "payload"
            fetch(f"{sha}.tar.gz", asset)
            verified_asset(asset, release)
            with asset.open("rb") as archive:
                os.fsync(archive.fileno())
            asset.replace(QUEUED_ASSET)
            write(QUEUED_INSTALL, {"id": candidate, "digest": payload_digest, "envelope": envelope})
            sync_dir(STATE)
        resume = True
    if action == "update" and queued:
        require(queued["digest"] == payload_digest, "Cancel the queued install before selecting a different release.")
        resume = True
    # First activation moves launch links, not the managed tmux or pane
    # units. A queued idle install always keeps its original promise.
    live_update = action == "update" and not resume
    panes = live_panes(live_update)
    if panes is None or recovering():
        return "Deferred", available, ("Aico could not confirm every terminal can reconnect safely."
                                       if live_update else "Waiting for live Tether sessions to finish.")
    if interrupted is None:
        asset = QUEUED_ASSET if resume else temp / "payload"
        if not resume:
            fetch(f"{sha}.tar.gz", asset)
        verified_asset(asset, release)
        releases = BASE / "releases"
        releases.mkdir(parents=True, exist_ok=True)
        root = Path(tempfile.mkdtemp(dir=releases, prefix=candidate + "-"))
        try:
            extract(asset, root)
            build(root, release, guest=True)
            write(root / MANIFEST, envelope)
        except ERRORS:
            shutil.rmtree(root)
            raise
    try:
        latest = live_panes(live_update)
        # A newly started agent may acquire its first native conversation ID
        # while building, without changing its pane or identity.
        if (latest is None or latest.keys() != panes.keys() or recovering()
                or any(dict(old, conversation=old["conversation"] or latest[sid]["conversation"])
                       != latest[sid] for sid, old in panes.items())):
            return "Deferred", available, "A session changed during the build. Update deferred."
        # Re-check pin right before activation under the lock.
        if enforce_pin_unlocked("update") is not None:
            return "Pinned", available, "Updates were pinned during the build. Activation skipped."
        updated = activation_record(root, release, current)
        require(interrupted is None or interrupted == updated,
                "The interrupted activation receipt does not match this update.")
        try:
            activate(active, updated, latest, payload_digest if resume else None)
        except ERRORS:
            if resume and not (STATE / "pending.json").exists():
                clear_queued_install()
            raise
    finally:
        if interrupted is None and root != CURRENT.resolve() and not (STATE / "pending.json").exists():
            shutil.rmtree(root)
    del available["availableDigest"]
    return "Current", available, "Installed and verified Aico, Tether and the native guard."


def enabled():
    return CONFIG.is_file() and not (STATE / "disabled").exists()


def source_info():
    if not CONFIG.is_file():
        return "unconfigured", None
    try:
        raw = CONFIG.read_bytes()
        config = validate(json.loads(raw))
        return ("directory" if "directory" in config else "github"), hashlib.sha256(raw).hexdigest()
    except ERRORS:
        return "unknown", None


def save_status(result, checked_source=None):
    # Keep the channel fingerprint on disk only. Neither a path nor a hash of
    # the machine's configuration belongs in a release report.
    current = source_info()
    if checked_source is not None and current != checked_source:
        result.update(state="Fault", available=None, availableCommit=None, availableDigest=None,
                      checkedAt=None, detail="The update source changed. Check for updates again.")
    write(STATE / "status.json", dict(result, sourceDigest=current[1]))


def status():
    result = {}
    try:
        raw = read(STATE / "status.json")
        if isinstance(raw, dict):
            result = raw
    except (OSError, ValueError):
        result = {}
    try:
        active = read(STATE / "active.json")
    except (OSError, ValueError):
        active = {}
    hosted = hosted_commit(active)
    installed, installed_commit, installed_sequence, can_rollback = installed_meta(active, hosted)
    pin = read_pin_state()
    is_enabled = enabled() and not hosted
    source, fingerprint = source_info()
    if hosted or not fingerprint or result.get("sourceDigest") != fingerprint:
        result = {}
    available = result.get("available") if isinstance(result.get("available"), str) else None
    raw_avail_commit = result.get("availableCommit")
    available_commit = (
        raw_avail_commit
        if isinstance(raw_avail_commit, str) and re.fullmatch(r"[0-9a-f]{40}", raw_avail_commit)
        else None
    )
    raw_avail_digest = result.get("availableDigest")
    available_digest = (
        raw_avail_digest
        if isinstance(raw_avail_digest, str) and re.fullmatch(r"[0-9a-f]{64}", raw_avail_digest)
        else None
    )
    try:
        queued = queued_install() if is_enabled else None
    except ERRORS:
        queued = None
    checked_at = result.get("checkedAt") if isinstance(result.get("checkedAt"), str) else None
    state = result.get("state") if isinstance(result.get("state"), str) else None
    detail = result.get("detail") if isinstance(result.get("detail"), str) else ""

    if pin["corrupt"]:
        state = "Fault"
        detail = "Release pin or mode state is unreadable or malformed."
    elif is_enabled and source == "unknown":
        state = "Fault"
        detail = "The signed Aico update source is invalid."
    elif pin["pinned"]:
        state = "Pinned"
        if not detail or detail == "Automatic updates are off.":
            detail = (f"Pinned: {pin['pinReason']}"
                      if pin["pinReason"] else "Updates are pinned.")
    elif hosted:
        state = "Disabled"
        detail = "The workstation manages Aico updates on this VM."
    elif not is_enabled:
        state = "Disabled"
        detail = ("No signed Aico update source is configured on this machine."
                  if source == "unconfigured" else "Automatic updates are off.")
        available = None
        available_commit = None
        available_digest = None
        checked_at = None
    elif (not state or result.get("installed") != installed or
          (state == "Current" and (not installed or available != installed))):
        state = "Fault"
        detail = "Run check to verify the latest signed release."
        available = None
        available_commit = None
        available_digest = None
        checked_at = None

    return {
        "platform": HOST,
        "source": source,
        "enabled": is_enabled,
        "mode": "disabled" if hosted and not pin["pinned"] else pin["mode"],
        **({"managedByWorkstation": True} if hosted else {}),
        "state": state,
        "installed": installed,
        "installedCommit": installed_commit,
        "installedSequence": installed_sequence,
        "available": available,
        "availableCommit": available_commit,
        "availableDigest": available_digest,
        "queuedInstall": {k: queued[k] for k in ("id", "digest")}
        if queued and queued["id"] != installed else None,
        "pinReason": pin["pinReason"],
        "pinnedVersion": pin["pinnedVersion"],
        "canRollback": can_rollback,
        "detail": detail,
        "checkedAt": checked_at,
    }


def apply_mode(mode_value, reason_raw, active):
    require(mode_value in VALID_MODES, "Mode must be auto, manual, or pinned.")
    reason = validate_reason(reason_raw) if mode_value == "pinned" else None
    now = utc_now()
    hosted = hosted_commit(active)
    installed, installed_commit, _, _ = installed_meta(active, hosted)
    if mode_value == "pinned":
        pinned_version = installed or installed_commit
        write(PIN_FILE, {
            "pinned": True,
            "version": pinned_version,
            "reason": reason,
            "updatedAt": now,
        })
        if CONFIG.is_file() or MODE_FILE.exists() or STATE.is_dir():
            write(MODE_FILE, {
                "mode": "pinned",
                "pinnedVersion": pinned_version,
                "pinReason": reason,
                "updatedAt": now,
            })
        if CONFIG.is_file() and (UNITS / "aico-collab-release.service").exists():
            try:
                ensure_timer_unit(reload_daemon=True)
            except ERRORS:
                pass
        detail = f"Pinned: {reason}" if reason else "Updates are pinned."
        base = status()
        result = dict(base, mode="pinned", state="Pinned", pinReason=reason,
                      pinnedVersion=pinned_version, detail=detail)
        if CONFIG.is_file():
            save_status(result)
        return result

    if hosted:
        require(mode_value == "manual" and read_pin_state()["pinned"],
                "The workstation manages Aico updates on this VM.")
        PIN_FILE.unlink(missing_ok=True)
        MODE_FILE.unlink(missing_ok=True)
        return status()
    require(enabled(), "No signed release channel is enabled on this host.")
    PIN_FILE.unlink(missing_ok=True)
    write(MODE_FILE, {
        "mode": mode_value,
        "pinnedVersion": None,
        "pinReason": None,
        "updatedAt": now,
    })
    ensure_timer_unit(reload_daemon=True)
    base = status()
    prior_state = base.get("state")
    available = base.get("available")
    available_commit = base.get("availableCommit")
    if prior_state in ("Pinned", "Fault", "Disabled", None):
        if available and available != installed:
            next_state = "Ready to update"
            next_detail = (
                "Switched to manual mode. Newer release is ready to install."
                if mode_value == "manual"
                else "Switched to automatic mode. Newer release is ready to install."
            )
        elif installed and installed == available:
            next_state = "Current"
            next_detail = (
                "Switched to manual mode."
                if mode_value == "manual"
                else "Switched to automatic mode."
            )
        else:
            next_state = "Ready to update" if available else "Fault"
            next_detail = "Run check to verify the latest signed release."
    else:
        next_state = prior_state
        next_detail = base.get("detail") or (
            "Switched to manual mode." if mode_value == "manual" else "Switched to automatic mode."
        )
    result = dict(base, mode=mode_value, state=next_state, available=available,
                  availableCommit=available_commit, pinReason=None, pinnedVersion=None,
                  detail=next_detail)
    save_status(result)
    return result


def execute(args):
    if args.action == "status":
        return status()
    STATE.mkdir(parents=True, exist_ok=True)
    BASE.mkdir(parents=True, exist_ok=True)
    with (STATE / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return execute_locked(args)


def execute_locked(args):
    op_path = resolve_op_file(getattr(args, "op_file", None))
    op_record = None
    if op_path is not None:
        try:
            existing_op = read(op_path)
        except (OSError, ValueError):
            existing_op = {}
        if (isinstance(existing_op, dict) and isinstance(existing_op.get("id"), str)
                and existing_op.get("action") == args.action
                and isinstance(existing_op.get("startedAt"), str)):
            op_record = dict(existing_op, status="running", finishedAt=None)
        else:
            op_record = {
                "id": hashlib.sha256(utc_now().encode()).hexdigest()[:16],
                "action": args.action,
                "startedAt": utc_now(),
                "finishedAt": None,
                "status": "running",
                "detail": f"Running {args.action}...",
            }
        write_op_state(op_path, op_record)

    result = None
    try:
        active = read(STATE / "active.json")
        checked_source = None
        try:
            # Check under the updater lock, before queued work, rollback or
            # interrupted activation can replace a hosted installation.
            if hosted_commit(active) and args.action not in ("cancel-install", "disable", "mode"):
                if args.action in ("check", "timer"):
                    result = status()
                    return result
                raise Fault("The workstation manages Aico updates on this VM.")
            if args.action == "disable":
                if enabled():
                    systemctl("disable", "--now", *TRIGGERS)
                    atomic(STATE / "disabled", b"")
                    clear_queued_install()
                    save_status(status())
                result = status()
                return result
            if args.action == "mode":
                try:
                    result = apply_mode(args.value, args.reason, active)
                except Fault as exc:
                    result = {"state": "Fault", "detail": str(exc)}
                return result
            if args.action == "rollback":
                pin = read_pin_state()
                if pin["pinned"] and not pin["corrupt"]:
                    result = {
                        "state": "Fault",
                        "detail": "Updates are pinned. Unpin with 'mode manual' or 'mode auto' before rolling back.",
                    }
                    return result
            effective_action = args.action
            selected_digest = getattr(args, "digest", None)
            if args.action == "cancel-install":
                require(QUEUED_INSTALL.is_file(), "There is no queued install to cancel.")
                if selected_digest:
                    queued = queued_install() or {}
                    require(queued.get("digest") == selected_digest,
                            "The queued install changed. Refresh its status before canceling.")
                clear_queued_install()
                result = status()
                if result["state"] == "Deferred" and result["availableDigest"]:
                    result["state"] = "Ready to update"
                    result["detail"] = "Verified a newer signed manifest."
                save_status(result)
                result = dict(result, canceled=True, detail="Scheduled install canceled.")
                return result
            if args.action == "install-when-idle":
                selected_digest = selected_digest or status()["availableDigest"]
                require(selected_digest, "Run check to select a signed release first.")
            if args.action == "enable":
                enable_mode = getattr(args, "mode", "manual") or "manual"
                require(enable_mode in ("manual", "auto"), "Enable mode must be manual or auto.")
                pinned = enforce_pin_unlocked("enable")
                install_schedule(read(args.config))
                clear_queued_install()
                (STATE / "disabled").unlink(missing_ok=True)
                # Enrollment can change the channel. Only an explicit mode change can unpin.
                if pinned is None:
                    write(MODE_FILE, {
                        "mode": enable_mode,
                        "pinnedVersion": None,
                        "pinReason": None,
                        "updatedAt": utc_now(),
                    })
                effective_action = "update" if pinned is None and enable_mode == "auto" else "check"
            elif args.action == "timer":
                if not enabled():
                    result = status()
                    return result
                pin = read_pin_state()
                if pin["corrupt"]:
                    raise Fault("Release pin or mode state is unreadable or malformed.")
                if pin["pinned"] or pin["mode"] in ("pinned", "disabled"):
                    result = status()
                    return result
                if QUEUED_INSTALL.exists():
                    effective_action = "install-queued"
                else:
                    effective_action = "check" if pin["mode"] == "manual" else "update"

            if not enabled():
                result = status()
                return result
            port()
            pending = STATE / "pending.json"
            interrupted = None
            if pending.exists():
                recorded = read(pending)
                previous_panes = recorded.pop("panes", None)
                checking_panes = recorded.pop("checkingPanes", False)
                queued_digest = recorded.pop("queuedDigest", None)
                if recorded == active:
                    # active.json is committed only after verification. A
                    # session ending later cannot invalidate that commit.
                    pending.unlink()
                    if "held" in recorded or queued_digest:
                        clear_queued_install()
                        if effective_action == "install-queued":
                            effective_action = "check"
                elif checking_panes and args.action != "rollback":
                    # Re-verify the switched release locally. The channel may
                    # have moved on since this exact activation was selected.
                    root = CURRENT.resolve(strict=True)
                    require(previous_panes and CURRENT.is_symlink() and root.parent == BASE / "releases",
                            "Cannot confirm the interrupted installation.")
                    envelope = read(root / MANIFEST)
                    with tempfile.TemporaryDirectory(dir=STATE) as work:
                        release = verify(envelope, validate(read(CONFIG))["keys"], Path(work))
                    require(release["sequence"] > active.get("sequence", 0)
                            and recorded == activation_record(root, release, active.get("current"))
                            and root.name.startswith(recorded["id"] + "-")
                            and (not selected_digest or selected_digest == hashlib.sha256(envelope["payload"].encode()).hexdigest()),
                            "The interrupted installation does not match the selected signed release.")
                    verify_health()
                    verify_panes(previous_panes)
                    commit_activation(recorded, pending)
                    result = dict(status(), state="Current", available=recorded["id"],
                                  availableCommit=recorded["current"]["commit"], availableDigest=None,
                                  checkedAt=utc_now(), detail="Verified the installed release and Tether sessions.")
                    save_status(result)
                    return result
                elif (args.action == "update" and selected_digest and (active.get("current") or previous_panes)
                      and "held" not in recorded and not QUEUED_INSTALL.exists()
                      and CURRENT.resolve().name == recorded["current"].get("folder")):
                    verify_panes(previous_panes)
                    interrupted = recorded
                else:
                    require(effective_action != "check" or args.action == "timer",
                            "Interrupted activation. Run the updater to recover.")
                    # An interrupted switch may have left Tether down. If it
                    # came back up, respect sessions started in the meantime.
                    # A first switch may stop between backing up the
                    # bootstrap CLI and installing its replacement.
                    for name in LINKS:
                        path, old = HOME / name, BASE / "original" / name
                        if not path.exists() and not path.is_symlink() and (old.exists() or old.is_symlink()):
                            old.rename(path)
                    service = systemctl("show", "--property=ActiveState", "--value", SERVICES[0]).strip()
                    if previous_panes or service not in (b"inactive", b"failed"):
                        require(not busy() and not recovering(), "Recovery deferred until live Tether sessions finish.")
                    restore(active, recorded)
                    # Recovery required an idle machine. Requiring old panes
                    # to still exist here would make rollback impossible.
                    if "held" not in recorded:
                        clear_interrupted_queue(recorded, queued_digest)
                    pending.unlink()
                    raise Fault("Recovered the previous installation after an interrupted update.")
            checked_source = source_info()
            with tempfile.TemporaryDirectory(dir=STATE) as work:
                state, available, detail = follow(effective_action, active, Path(work), selected_digest, interrupted)
        except Recovering:
            state, available, detail = (
                "Deferred", {}, "Waiting for Tether to finish recovering sessions. The installation will be verified without restarting."
            )
        except Offline:
            state, available, detail = (
                "Offline", {}, "Release source offline. Keeping the local installation."
            )
        except ERRORS as exc:
            state, available = "Fault", {}
            detail = str(exc) if isinstance(exc, Fault) else "Invalid release data or missing guest tools."
        result = dict(
            status(),
            state=state,
            detail=detail,
            checkedAt=utc_now(),
        )
        result.update({"available": None, "availableCommit": None, "availableDigest": None})
        result.update(available)
        save_status(result, checked_source)
        return result
    finally:
        if op_path is not None and op_record is not None:
            res_state = result.get("state") if isinstance(result, dict) else "Fault"
            raw_detail = result.get("detail") if isinstance(result, dict) else None
            res_detail = raw_detail if isinstance(raw_detail, str) else "Operation failed."
            failed = res_state in ("Fault", "Offline", "Disabled") or (
                args.action in ("update", "rollback", "install-when-idle") and res_state == "Pinned"
            )
            if result and result.get("canceled"):
                failed = False
            clean_detail = re.sub(r"[\x00-\x1f\x7f]+", " ", res_detail).strip()[:240]
            op_record.update(
                finishedAt=utc_now(),
                status="failed" if failed else "done",
                detail=clean_detail,
            )
            write_op_state(op_path, op_record)


def cli_action(args, cgroup):
    if args.action == "pack":
        return pack(args)
    # Fleet exec is a child of Tether. An activation would kill its own
    # updater on restart. A transient user service survives the disconnect.
    if (args.action in ("update", "rollback", "install-when-idle")
            or (args.action == "enable" and args.mode == "auto")):
        groups = cgroup.read_text().splitlines()
        if any(unit in line.split("/") for line in groups for unit in SERVICES):
            require(not hosted_commit(read(STATE / "active.json")),
                    "The workstation manages Aico updates on this VM.")
            command = ["/usr/bin/python3", Path(__file__).resolve(), args.action]
            if args.action == "enable":
                command.extend(["--mode", args.mode, "--config", args.config.resolve(strict=True)])
            if getattr(args, "op_file", None):
                command.extend(["--op-file", resolve_op_file(args.op_file)])
            selected = getattr(args, "digest", None)
            if args.action == "install-when-idle" and selected is None:
                selected = status()["availableDigest"]
                require(selected, "Run check to select a signed release first.")
            if selected is not None:
                require(re.fullmatch("[0-9a-f]{64}", selected), "Choose a verified signed release.")
                command.extend(["--digest", selected])
            run("systemd-run", "--user", "--no-ask-password", "--collect", "--service-type=exec",
                "--", *command, error="Could not start a separate Aico update service.")
            return {"state": "Started", "detail": "Check st collab-release status after Aico reconnects."}
    return execute(args)


def main(cgroup=Path("/proc/self/cgroup")):
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    packer = actions.add_parser("pack", help="Sign a reviewed commit for both Linux guest architectures.")
    packer.add_argument("--commit", required=True)
    packer.add_argument("--sequence", required=True, type=int)
    packer.add_argument("--signing-key", type=Path, required=True)
    packer.add_argument("--out", type=Path, required=True)
    packer.add_argument("--team", type=Path)
    enable = actions.add_parser("enable", help="Opt in and install user triggers (defaults to manual mode).")
    enable.add_argument("--config", required=True, type=Path)
    enable.add_argument("--mode", choices=("manual", "auto"), default="manual",
                        help="Defaults to manual. An existing local pin stays in effect until changed with 'mode'.")
    mode_cmd = actions.add_parser("mode", help="Switch update mode (auto, manual, or pinned).")
    mode_cmd.add_argument("value", choices=VALID_MODES)
    mode_cmd.add_argument("--reason", default=None)
    for name in ("disable", "status", "timer"):
        actions.add_parser(name)
    for name in ("check", "update", "rollback", "install-when-idle", "cancel-install"):
        sub = actions.add_parser(name)
        sub.add_argument("--op-file", type=Path, default=None)
        if name in ("update", "install-when-idle", "cancel-install"):
            sub.add_argument("--digest", help="Fingerprint of the selected signed manifest.")
    args = parser.parse_args()
    try:
        result = cli_action(args, cgroup)
    except ERRORS as exc:
        detail = str(exc) if isinstance(exc, Fault) else "Cannot read release inputs or local state."
        result = {"state": "Fault", "detail": detail}
    print(json.dumps(result))
    return 1 if result.get("state") == "Fault" and args.action != "status" and not result.get("canceled") else 0


if __name__ == "__main__":
    sys.exit(main())
