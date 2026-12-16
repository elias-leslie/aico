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
STATE = HOME / ".local/state/aico/collab-release"
BASE = HOME / ".local/lib/aico/collab"
CURRENT = BASE / "current"
UNITS = HOME / ".config/systemd/user"
SERVICES = ("tether@default.service", "aico-web.service", "aico-jobs.service")
TRIGGERS = ("aico-collab-release.timer", "aico-collab-release.path")
MANIFEST = "collab-release.json"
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


def atomic(path, body):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(body)
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, path)


def write(path, value):
    atomic(path, (json.dumps(value, sort_keys=True) + "\n").encode())


def read(path):
    return json.loads(path.read_bytes()) if path.exists() else {}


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
        public_key(base64.b64decode(key, validate=True))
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


def systemctl(*args):
    return run("systemctl", "--user", "--no-ask-password", *args, error=f"User systemd {args[0]} failed.")


def busy():
    result = json.loads(run(HOME / ".local/bin/tether", "--json", "sessions", "list",
                            error="Cannot check live Tether sessions."))
    require(isinstance(result.get("items"), list), "Cannot check live Tether sessions.")
    # Fleet adds remote sessions with a host name. The local descriptor
    # carries host: null. Unknown local states count as busy.
    return any(not row.get("host") and row.get("status") != "ended" for row in result["items"])


def port():
    require((HOME / ".config/aico/users.json").is_file(), "This guest has not joined Collab Aico.")
    value = read(HOME / ".config/aico/identity.json").get("runtime", {}).get("backend_port")
    require(type(value) is int and 0 < value <= 65535, "Missing guest identity or web port.")
    return value


def restart():
    systemctl("daemon-reload")
    systemctl("restart", *SERVICES)
    health = json.loads(run(
        "curl", "--noproxy", "*", "--retry-connrefused", "--retry", "30", "--retry-delay", "1",
        "-fsS", f"http://127.0.0.1:{port()}/health", error="Web health check failed.",
    ))
    require(health.get("service") == "aico-web" and health.get("status") == "healthy"
            and health.get("tether", {}).get("status") == "healthy", "Aico or Tether is unhealthy.")
    for unit in SERVICES:
        systemctl("is-active", "--quiet", unit)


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


def activate(previous, updated):
    # Keep the accepted state as the recovery point until health and team
    # activation both pass. On a power loss recover it at the next run.
    pending = STATE / "pending.json"
    write(pending, updated)
    try:
        transition(previous.get("current"), updated["current"], undo="held" in updated)
        write(STATE / "active.json", updated)
    except ERRORS as exc:
        try:
            restore(previous, updated)
        except ERRORS:
            raise Fault("Update failed and the previous version could not restart. Check the user units.") from None
        pending.unlink()
        reason = str(exc) if isinstance(exc, Fault) else "Activation failed."
        raise Fault(f"{reason} Restored the previous installation.") from None
    pending.unlink()


def install_schedule(config):
    port()
    require(HOST in PLATFORMS, "Only native x86-64 and ARM64 Linux guests are supported.")
    validate(config)
    # Keep a bootstrap independent of the checkout and the first activation.
    if not CURRENT.is_symlink():
        atomic(BASE / "updater.py", Path(__file__).read_bytes())
    atomic(UNITS / "aico-collab-release.service", b"""[Unit]
Description=Check signed Collab Aico releases
After=network-online.target tether@default.service aico-web.service
[Service]
Type=oneshot
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/python3 %h/.local/lib/aico/collab/updater.py update
""")
    atomic(UNITS / TRIGGERS[0], b"""[Unit]
Description=Refresh the Collab Aico release at login and while online
[Timer]
OnStartupSec=1min
OnUnitInactiveSec=1h
[Install]
WantedBy=timers.target
""")
    atomic(UNITS / TRIGGERS[1], b"""[Unit]
Description=Refresh the Collab Aico release when network configuration changes
[Path]
PathChanged=/etc/resolv.conf
PathChanged=/run/systemd/netif/links
[Install]
WantedBy=default.target
""")
    systemctl("daemon-reload")
    systemctl("enable", "--now", *TRIGGERS)
    write(CONFIG, config)


def follow(action, active, temp):
    current = active.get("current")
    installed = current and current["id"]
    if action == "rollback":
        require(current and "previous" in active, "There is no earlier release to restore.")
        if busy():
            return "Ready to update", installed, "Close live Tether sessions before rollback."
        previous = active.get("previous")
        updated = dict(active, current=previous, held=installed)
        del updated["previous"]
        activate(active, updated)
        return "Ready to update", installed, "Previous version restored. Waiting for a newer release."
    config = validate(read(CONFIG))
    fetch = channel(config)
    fetch(MANIFEST, temp / MANIFEST)
    envelope = read(temp / MANIFEST)
    release = verify(envelope, config["keys"], temp)
    sequence = release["sequence"]
    sha = release["sha256"]
    candidate = f"{sequence}-{release['commit'][:12]}"
    require(sequence > active.get("sequence", 0)
            or (sequence == active.get("sequence") and sha == active.get("sha256")
                and candidate == active.get("id")), "Stale or conflicting release sequence.")
    if installed == candidate:
        require(CURRENT.resolve() == BASE / "releases" / current["folder"] and CURRENT.is_dir(),
                "The installed release pointer has changed.")
        return "Current", candidate, "The installed version matches the signed release."
    if candidate == active.get("held"):
        return "Ready to update", candidate, "Rolled back locally. Waiting for a newer release."
    if action == "check":
        return "Ready to update", candidate, "Verified a newer signed manifest."
    if busy():
        return "Ready to update", candidate, "Waiting for live Tether sessions to finish."
    asset = temp / "payload"
    fetch(f"{sha}.tar.gz", asset)
    require(asset.stat().st_size == release["size"] and digest(asset) == sha,
            "Downloaded release failed its size or SHA-256 check.")
    releases = BASE / "releases"
    releases.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(dir=releases, prefix=candidate + "-"))
    try:
        extract(asset, root)
        build(root, release, guest=True)
        write(root / MANIFEST, envelope)
        if busy():
            return "Ready to update", candidate, "A session started during the build. Update deferred."
        updated = {"current": {"id": candidate, "folder": root.name}, "previous": current,
                   "sequence": sequence, "sha256": sha, "id": candidate}
        activate(active, updated)
    finally:
        if root != CURRENT.resolve() and not (STATE / "pending.json").exists():
            shutil.rmtree(root)
    return "Current", candidate, "Installed and verified Aico, Tether and the native guard."


def enabled():
    return CONFIG.is_file() and not (STATE / "disabled").exists()


def status():
    result = read(STATE / "status.json")
    if not result or not enabled():
        result.update(state="Disabled", detail="Automatic updates are off.", available=None, checkedAt=None)
    current = read(STATE / "active.json").get("current")
    return dict(result, enabled=enabled(), platform=HOST, installed=current and current["id"])


def execute(args):
    if args.action == "status":
        return status()
    STATE.mkdir(parents=True, exist_ok=True)
    BASE.mkdir(parents=True, exist_ok=True)
    with (STATE / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        active = read(STATE / "active.json")
        try:
            if args.action == "disable":
                if enabled():
                    systemctl("disable", "--now", *TRIGGERS)
                    atomic(STATE / "disabled", b"")
                    write(STATE / "status.json", status())
                return status()
            if args.action == "enable":
                install_schedule(read(args.config))
                (STATE / "disabled").unlink(missing_ok=True)
            if not enabled():
                return status()
            port()
            pending = STATE / "pending.json"
            if pending.exists():
                if read(pending) != active:
                    require(args.action != "check", "Interrupted activation. Run the updater to recover.")
                    # An interrupted switch may have left Tether down. If it
                    # came back up, respect sessions started in the meantime.
                    service = systemctl("show", "--property=ActiveState", "--value", SERVICES[0]).strip()
                    if service not in (b"inactive", b"failed"):
                        require(not busy(), "Recovery deferred until live Tether sessions finish.")
                    restore(active, read(pending))
                    pending.unlink()
                    raise Fault("Recovered the previous installation after an interrupted update.")
                pending.unlink()
            with tempfile.TemporaryDirectory(dir=STATE) as work:
                state, available, detail = follow(args.action, active, Path(work))
        except Offline:
            state, available, detail = "Offline", None, "Release source offline. Keeping the local installation."
        except ERRORS as exc:
            state, available = "Fault", None
            detail = str(exc) if isinstance(exc, Fault) else "Invalid release data or missing guest tools."
        result = dict(status(), state=state, available=available, detail=detail,
                      checkedAt=datetime.datetime.now(datetime.UTC).isoformat())
        write(STATE / "status.json", result)
        return result


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    packer = actions.add_parser("pack", help="Sign a reviewed commit for both Linux guest architectures.")
    packer.add_argument("--commit", required=True)
    packer.add_argument("--sequence", required=True, type=int)
    packer.add_argument("--signing-key", type=Path, required=True)
    packer.add_argument("--out", type=Path, required=True)
    packer.add_argument("--team", type=Path)
    enable = actions.add_parser("enable", help="Opt in, install user triggers and update now.")
    enable.add_argument("--config", required=True, type=Path)
    for name in ("disable", "status", "check", "update", "rollback"):
        actions.add_parser(name)
    args = parser.parse_args()
    try:
        result = pack(args) if args.action == "pack" else execute(args)
    except ERRORS as exc:
        detail = str(exc) if isinstance(exc, Fault) else "Cannot read release inputs or local state."
        result = {"state": "Fault", "detail": detail}
    print(json.dumps(result))
    return 1 if result.get("state") == "Fault" and args.action != "status" else 0


if __name__ == "__main__":
    sys.exit(main())
