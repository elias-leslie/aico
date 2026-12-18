"""Export one reviewed Git tree, never an installed release or working copy."""

import gzip
import hashlib
import io
import json
import os
import re
import shutil
import stat
import subprocess
import tarfile
from pathlib import Path

# Only the portable catalog and its own manifests. In particular, do not ship
# private projects just because the workstation has their ST commands.
EXTENSIONS = {"browser", "github-delivery", "cloudflare", "search", "uilint"}
TEAM_SCRIPTS = {
    "scripts/collab-team.sh", "scripts/collab-adapters.sh",
    "scripts/collab-toolkit.json", "scripts/collab-toolkit.py",
}
TEAM_PRESETS = {Path(name + ".json") for name in ("review-sites", "team-drive", "team-relay")}
PUBLIC_ORIGIN = re.compile(r"https://([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?")
DNS_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
PRIVATE_DOMAIN = re.compile(r"(?:^|\.)(?:example|internal|invalid|lan|local|localhost|onion|test|home\.arpa)$")
REVIEW_LABEL = re.compile(r"[\w ./(),&+'’–—-]+")
ROOT_FILES = {
    "LICENSE", "NOTICE", "package-lock.json", "package.json", "project.identity.json",
    "tsconfig.base.json", "tsconfig.json", "ui-spec.json",
    "native/host-steward/aico-root-watch.py", "native/host-steward/aico-due.py", "scripts/install.sh",
    "scripts/collab-release.py", "scripts/collab_release_pack.py", "scripts/collab-clis.py",
    "scripts/collab-maintenance.py", "scripts/collab_primer.py",
    "scripts/systemd/aico-web.service", "scripts/systemd/aico-jobs.service",
}
BOOTSTRAP = {
    "docs/collab/lima-collab.yaml", "scripts/collab-join.sh", "scripts/collab-guest.sh",
    "native/lima-host/aico-vm.5s.sh", "native/lima-host/com.aico.lima-host.plist.example",
    "native/lima-host/lima-host.mjs", "native/lima-host/server.mjs",
    "native/lima-host/AicoMenu.swift", "native/lima-host/install-menu.sh",
}
PREFIXES = (
    "packages/", "native/host-steward/aico_cli/", "native/cloudflare/", "native/st-sdk/",
    "native/service-tools/", "native/git-outgoing/", "native/hook/",
)
REQUIRED = {
    "package-lock.json", "package.json", "scripts/install.sh", "scripts/collab-release.py",
    "native/hook/go.mod", "native/hook/install.sh", "native/hook/main.go",
    "native/host-steward/aico_cli/bundle.py", "native/st-sdk/tools_run.py",
    "packages/cli/scripts/aico", "packages/tether/scripts/install-release.sh",
    "packages/tether/integrations/pi/model-guard.ts", "packages/tether/bin/tether",
    "packages/tether/deploy/tether@.service", "scripts/systemd/aico-web.service",
    "scripts/systemd/aico-jobs.service", "packages/web-frontend/scripts/ui-kit-assets.mjs",
}
EXCLUDED = {
    "docs", "evidence", "node_modules", "dist", "out", "build", "target", "tests",
    "testtether", "fixtures", "test-fixtures", "test-stubs", "coverage", "__pycache__",
    "secrets", "credentials", "backups",
}
PRIVATE = re.compile(
    r"(^id_(?:rsa|ed25519)|^aico-join-|^secrets?\.|^credentials?\.|^auth\.json$|"
    r"\.(?:sqlite.*|db.*|pem|key|age|pfx|jks|p12|gpg|crt|log|zip|bundle|jsonl|mp4|env|bak)$)",
    re.IGNORECASE,
)


def safe(path):
    return (
        not path.is_absolute()
        and not EXCLUDED.intersection(path.parts)
        and not any(part.startswith(".") for part in path.parts)
        and not PRIVATE.search(path.name)
    )


def include(name):
    # Code implementing these features is needed by the static bundler.
    # Keep the private-data filter strict for every other file and team export.
    if name in {
        "native/st-sdk/st_sdk/credentials.py", "packages/fleet/src/secrets.ts",
        "packages/shared/src/secrets.ts", "packages/web-frontend/app/backups/layout.tsx",
        "packages/web-frontend/app/backups/page.tsx", "packages/web-frontend/app/backups/restore/page.tsx",
    }:
        return True
    path = Path(name)
    if not safe(path) or re.search(r"^test_|^vitest\.|\.test\.|\.spec\.|_test\.", path.name):
        return False
    if name.startswith("packages/cli/data/extensions/"):
        return name in {f"packages/cli/data/extensions/{ext}.json" for ext in EXTENSIONS}
    if path.suffix == ".md":
        return name == "packages/ui-kit/fonts/README.md"
    return name in ROOT_FILES or name in TEAM_SCRIPTS or name.startswith(PREFIXES)


def portable(name, raw):
    """Keep source unchanged. Remove the workstation's deployment inputs."""
    if not name.endswith(".json"):
        return raw
    if name == "project.identity.json":
        data = json.loads(raw)
        data.pop("access", None)
    elif name == "packages/cli/data/extensions.json":
        data = json.loads(raw)
        data["bindings"] = [b for b in data["bindings"] if b["namespace"] in EXTENSIONS]
    elif name == "native/service-tools/aico_service/lib/migration-env.json":
        data = json.loads(raw)
        data["projects"] = {}
    elif name == "native/service-tools/aico_service/lib/service-policy.json":
        data = json.loads(raw)
        data["status_projects"] = {}
    elif name == "packages/context/data/cost.json":
        data = json.loads(raw)
        data["excludedProjects"] = []
    elif name == "packages/jobs/data/jobs.json":
        data = {"jobs": []}
    elif name == "packages/jobs/data/systemd-timers.json":
        data = {"hosts": {}, "timers": []}
    elif name == "packages/ops/data/backups-import.json":
        data = {"sources": [], "external": [], "backends": []}
    elif name == "packages/ops/data/backups.json":
        data = json.loads(raw)
        for key in ("sourceProjects", "displayNames", "driveClients", "appendClients", "prepare", "externalProbes"):
            data[key] = {}
        data.update(workstation="unconfigured", nativeSources=[], nativeDriveUuid="", bootPaths=[], workSnapshotDisposable=[])
        data["pve"].update(address="unconfigured.invalid", alias="", appendGuest=0)
        for item in data["subvolumes"].values():
            item["paths"] = []
        data["sqlite"].update(machines=[], standbyWork=[])
        data["remoteSqlite"].update(machine="unconfigured", source="", snapshotCommand=[], timeCommand=[])
    elif name == "packages/ops/data/ops.json":
        data = json.loads(raw)
        data["plug"]["plugs"] = []
        data["power"].update(hosts={}, units=[])
        data["away"].update(enabled=False, hosts={}, peers=[])
    elif name == "packages/ops/data/cloudflare-guard.json":
        data = json.loads(raw)
        data.update(publicPages=[], fleetTcp=[], externalScopes=[])
        data["tls"]["hosts"] = []
        data["baseline"] = {key: type(val)() for key, val in data["baseline"].items()}
    elif name == "packages/ops/data/context-sync.json":
        data = json.loads(raw)
        data.update(appRowProjects=[], peerAico="")
    elif name == "packages/fleet/data/proxmox.json":
        data = json.loads(raw)
        data.update(apiUrl="https://unconfigured.invalid", node="unconfigured", machineLogins={})
        data["reaper"].update(machine="unconfigured", guests=[])
    elif name == "packages/ops/data/wip-mirror.json":
        data = json.loads(raw)
        data["pinned"] = []
        data["standby"].update({"from": [], "aico": ""})
    elif name == "packages/ops/data/session-copies.json":
        data = json.loads(raw)
        data.update(copiesDir={"*": data["copiesDir"]["*"]}, peerAico="")
    elif name == "packages/ops/data/recovery.json":
        data = json.loads(raw)
        data.update(workstation="unconfigured", machines={})
    elif name == "packages/web-server/data/caretaker.json":
        data = json.loads(raw)
        data.update(actions=[], ignore=[])
    elif name == "packages/web-server/data/service-apps.json":
        data = json.loads(raw)
        data["apps"] = {}
    elif name == "packages/web-server/data/sync-cursor-hosts.json":
        data = {}
    elif name == "packages/web-server/data/invoice-work.json":
        data = json.loads(raw)
        data.update(reviewers={"entry": [], "summary": []}, internalTerms=[], launchTerms=[],
                    launchTitle="", launchDescription="")
        data["journal"]["privateTerms"] = []
    elif name == "native/cloudflare/profiles.json":
        data = json.loads(raw)
        data.update(named=[], personal={"login": "", "file": "", "scopes": ""})
    else:
        return raw
    return (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode()


def team_json(path):
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise ValueError()
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise ValueError("Use an owner-controlled regular JSON file for Team settings.") from None


def known_token(value):
    # Share the server's token formats. The JS-only variable-width lookbehind
    # for URL passwords cannot apply to a folder ID or a plain DNS origin.
    registry = Path(__file__).resolve().parents[1] / "packages/shared/data/secret-shapes.json"
    shapes = json.loads(registry.read_bytes())["shapes"]
    return any(re.search(row["pattern"], value, re.ASCII) for row in shapes if "://" not in row["pattern"])


def public_origin(origin):
    match = PUBLIC_ORIGIN.fullmatch(origin) if isinstance(origin, str) else None
    if not match:
        return False
    host, port = match.groups()
    return (len(host) <= 253 and "." in host and not re.fullmatch(r"[0-9.]+", host)
            and not PRIVATE_DOMAIN.search(host) and all(DNS_LABEL.fullmatch(part) for part in host.split("."))
            and (not port or (int(port) <= 65535 and port != "443")) and not known_token(origin))


def team_preset_bytes(path, context, kind, *, packaged=False):
    selected = team_json(context)
    project = selected.get("project") if isinstance(selected, dict) else None
    if not isinstance(project, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", project):
        raise ValueError("Choose a project from the reviewed Team context.")
    data = team_json(path)
    projects = data.get("projects") if isinstance(data, dict) and set(data) == {"projects"} else None
    if not isinstance(projects, dict) or project not in projects or (packaged and set(projects) != {project}):
        raise ValueError("Use settings for the selected Team project.")
    item = projects[project]
    if kind == "review-sites":
        check_review_sites(item)
    elif kind == "team-drive":
        folder = item.get("folderId") if isinstance(item, dict) and set(item) == {"folderId"} else None
        if (not isinstance(folder, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", folder)
                or folder == "root" or known_token(folder)):
            raise ValueError("Use only the selected project's Drive folder ID.")
    elif kind == "team-relay":
        if not isinstance(item, dict) or set(item) != {"origin", "repoId"} or not public_origin(item["origin"]):
            raise ValueError("Use a public HTTPS relay origin and repository ID.")
        if type(item["repoId"]) is not int or not 1 <= item["repoId"] < 2**53:
            raise ValueError("Use a positive, safe integer for the relay repository ID.")
    else:
        raise ValueError("Unknown Team setting.")
    return (json.dumps({"projects": {project: item}}, indent=2, ensure_ascii=False) + "\n").encode()


def check_review_sites(sites):
    if not isinstance(sites, list) or any(not isinstance(site, dict) for site in sites):
        raise ValueError("Team review sites must be a list of entries for the selected project.")
    for site in sites:
        if not {"name", "origin"} <= site.keys() <= {"name", "origin", "branch"}:
            raise ValueError("Team review sites require a name and origin, with an optional branch.")
        if not public_origin(site["origin"]):
            raise ValueError("Use public HTTPS origins without credentials or extra URL parts for Team review sites.")
        labels = [site["name"], site["branch"]] if "branch" in site else [site["name"]]
        for label in labels:
            if (not isinstance(label, str) or label != label.strip() or not REVIEW_LABEL.fullmatch(label)
                    or label.startswith("/") or re.search(r"(?:^|[\s/])\.env(?:\b|$)", label, re.IGNORECASE)):
                raise ValueError("Use plain labels and branch names for Team review sites.")


def export(commit, root, team, *, bootstrap=False):
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("A full reviewed Git commit is required.")
    env = {
        "PATH": os.environ["PATH"], "HOME": str(root.parent), "LC_ALL": "C",
        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_TERMINAL_PROMPT": "0", "GIT_ALLOW_PROTOCOL": "file", "GIT_NO_REPLACE_OBJECTS": "1",
    }

    def git(*args):
        return subprocess.check_output(["git", *args], env=env, stderr=subprocess.DEVNULL)

    if git("cat-file", "-t", commit).strip() != b"commit":
        raise ValueError("Expected a commit.")
    from collab_primer import POLICY, pin, verified

    files = {}
    policy = None
    for row in git("ls-tree", "-rz", commit).split(b"\0"):
        if not row:
            continue
        info, raw_name = row.split(b"\t", 1)
        name = raw_name.decode()
        if name == POLICY and team:
            policy = json.loads(git("cat-file", "blob", commit + ":" + POLICY))
        if not include(name) and not (bootstrap and name in BOOTSTRAP):
            continue
        mode, kind, oid = info.decode().split()
        if kind != "blob" or mode not in ("100644", "100755"):
            raise ValueError("Non-regular source file.")
        files[name] = mode, oid
    required = REQUIRED | BOOTSTRAP if bootstrap else REQUIRED
    if required.difference(files) or (team and TEAM_SCRIPTS.difference(files)):
        raise ValueError("Missing portable installer, runtime or team integration.")
    has_importer = "scripts/collab_primer.py" in files
    raw = git("archive", "--format=tar", commit, "--", *sorted(files))
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
        for member in archive:
            name = member.name
            if name not in files:
                continue
            mode, oid = files.pop(name)
            stream = archive.extractfile(member)
            if not member.isfile() or stream is None:
                raise ValueError("Unsafe source archive member.")
            body = stream.read()
            if hashlib.sha1(b"blob %d\0" % len(body) + body).hexdigest() != oid:
                raise ValueError("Git changed source bytes during export.")
            dest = root / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(portable(name, body))
            dest.chmod(0o755 if mode == "100755" else 0o644)
    if files:
        raise ValueError("The archive omitted required files.")
    for name in json.loads((root / "package-lock.json").read_bytes())["packages"]:
        if name.startswith("packages/") and "/node_modules/" not in name and not (root / name / "package.json").is_file():
            raise ValueError("Missing locked package.")
    if team:
        if not team.is_dir() or team.is_symlink():
            raise ValueError("Expected the prepared team export directory.")
        if not (team / "context.json").is_file() or not (team / "toolkit/manifest.json").is_file():
            raise ValueError("Use the context and toolkit from the reviewed team export.")
        # Keep earlier release trees unchanged. For a primer-aware release,
        # check the prepared bytes against the *release's* committed review.
        expected = None
        if has_importer and policy:
            selected = team_json(team / "context.json")
            project = selected.get("project") if isinstance(selected, dict) else None
            expected = pin(policy, project)
            if expected and not (team / "primer.json").is_file():
                raise ValueError("Rebuild the Team export with the reviewed project primer.")
        for path in team.rglob("*"):
            relative = path.relative_to(team)
            if relative == Path("primer.json") and expected:
                dest = root / "team" / relative
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(verified(path, project, expected))
                dest.chmod(0o644)
                continue
            if (path.is_symlink() or not safe(relative) or
                    (relative not in TEAM_PRESETS and relative != Path("context.json") and relative.parts[0] != "toolkit")):
                raise ValueError("Remove links, local data and private files from the team export.")
            if path.is_dir() and relative not in TEAM_PRESETS:
                continue
            if not path.is_file():
                raise ValueError("Unsupported team file.")
            dest = root / "team" / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            if relative in TEAM_PRESETS:
                dest.write_bytes(team_preset_bytes(path, team / "context.json", relative.stem, packaged=True))
                dest.chmod(0o644)
            else:
                shutil.copyfile(path, dest)
                dest.chmod(0o755 if path.stat().st_mode & 0o111 else 0o644)
        if not (root / "team").is_dir():
            raise ValueError("Team export is empty.")
    # Display metadata only (never authenticity proof).
    meta = root / "release-meta.json"
    meta.write_bytes(
        (json.dumps({"sourceCommit": commit, "team": bool(team)}, sort_keys=True) + "\n").encode()
    )
    meta.chmod(0o644)
    scan = subprocess.run(
        ["gitleaks", "dir", "--no-banner", "--redact=100", "--ignore-gitleaks-allow",
         "--log-level", "error", str(root)],
        cwd=root.parent, env=env, capture_output=True, check=False,
    )
    if scan.returncode:
        raise ValueError("The release did not pass its secret scan.")


def archive(root, target):
    # Canonical gzip and tar headers let two exports of the same input agree.
    with (
        target.open("xb") as output,
        gzip.GzipFile(filename="", fileobj=output, mode="wb", mtime=0) as gz,
        tarfile.open(fileobj=gz, mode="w|") as dest,
    ):
        for path in sorted(root.rglob("*")):
            if not path.is_file():
                continue
            meta = tarfile.TarInfo(path.relative_to(root).as_posix())
            meta.size = path.stat().st_size
            meta.mode = 0o755 if path.stat().st_mode & 0o111 else 0o644
            with path.open("rb") as stream:
                dest.addfile(meta, stream)


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Prepare the selected project's Team settings.")
    parser.add_argument("--kind", choices=sorted(path.stem for path in TEAM_PRESETS), default="review-sites")
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--context", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    try:
        data = team_preset_bytes(args.source, args.context, args.kind)
        with args.out.open("xb") as output:
            output.write(data)
    except ValueError as error:
        parser.error(str(error))
    except OSError:
        parser.error("Could not prepare the Team settings export.")
