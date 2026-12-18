"""Maintain the private project primer catalogue from the active Aico registry."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

CONVENTIONAL = ("README.md", "CONTRIBUTING.md", "docs/PROJECT-PRIMER.md", "docs/setup.md",
                "docs/development.md", "docs/deployment.md", "ops/backups.md")
MANIFESTS = ("package.json", "pyproject.toml", "Cargo.toml", "go.mod", "Makefile", "project.identity.json")
NAME = re.compile(r"[a-z0-9][a-z0-9._-]{0,99}")


def require(ok):
    if not ok:
        raise ValueError("Invalid primer data")


def private(path):
    require(path.is_absolute() and path.resolve() == path)
    path.mkdir(parents=True, mode=0o700, exist_ok=True)
    info = path.lstat()
    require(info.st_uid == os.getuid() and not info.st_mode & 0o077)


def read(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid()
            and not info.st_mode & 0o077)
    return path.read_bytes()


def unchanged(path, data, prior):
    if os.path.lexists(path):
        current = read(path)
        return current == data or digest(current) == prior
    return True


def update(path, data, prior=None):
    if os.path.lexists(path):
        if read(path) == data:
            return False
        require(prior is None or unchanged(path, data, prior))
    with tempfile.TemporaryDirectory(dir=path.parent) as folder:
        temp = Path(folder) / "out"
        with temp.open("xb") as out:
            os.fchmod(out.fileno(), 0o600)
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        temp.replace(path)
    return True


def digest(data):
    return hashlib.sha256(data).hexdigest()


def catalogue(all_rows, active, library, local):
    private(library)
    private(local)
    with os.fdopen(os.open(library / "refresh.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "r+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return refresh(all_rows, active, library, local)


def refresh(all_rows, active, library, local):
    guides = json.loads(read(library / "guides.json"))
    output = library / "guides"
    private(output)
    state_file = library / "inventory.json"
    state = json.loads(read(state_file)) if os.path.lexists(state_file) else {}
    names = {row["id"] for row in all_rows}
    require(active and active.issubset(names) and len(names) == len(all_rows))
    changed = 0
    flagged = []
    for row in all_rows:
        name = row["id"]
        require(NAME.fullmatch(name) and name not in (".", ".."))
        root = Path(row["root_path"]) if row.get("root_path") else None
        entry = guides.get(name, {})
        paths = list(dict.fromkeys([*entry.get("docs", []), *CONVENTIONAL, *MANIFESTS]))
        for path in paths:
            require(re.fullmatch(r"[A-Za-z0-9_./ -]+", path) and not Path(path).is_absolute()
                    and ".." not in Path(path).parts and not any(part.startswith(".") for part in Path(path).parts))
        # Read object IDs only. Never export README text, workspace changes,
        # remote URLs, credentials, memory, or filenames outside the known list.
        present = []
        inspected = False
        stamp = None
        if (name in active and root and root.is_absolute() and root.resolve() == root
                and not (root/".git").is_symlink() and (root/".git").exists()):
            tree = subprocess.run(["git", "-C", str(root), "ls-tree", "-z", "HEAD", "--", *paths],
                                  env={"PATH": os.environ["PATH"], "GIT_CONFIG_NOSYSTEM":"1",
                                       "GIT_CONFIG_GLOBAL":os.devnull, "GIT_OPTIONAL_LOCKS":"0"},
                                  stdin=subprocess.DEVNULL, capture_output=True, check=False)
            if tree.returncode == 0:
                inspected = True
                stamp = digest(tree.stdout)
                found = {line.split(b"\t", 1)[1].decode() for line in tree.stdout.split(b"\x00")
                         if line.startswith(b"100") and b"\t" in line}
                present = [p for p in paths if p in found]
        prior = state.get(name, {})
        guide_id = digest(json.dumps(entry, sort_keys=True).encode())
        baseline = prior.get("baseline") if prior.get("guide") == guide_id else None
        if not baseline and inspected:
            baseline = stamp
        stale = inspected and baseline != stamp
        if name in active and (stale or not entry):
            flagged.append(name)
        body = [f"# {name}", entry.get("purpose", "New project. Read its setup documents before making changes.")]
        if name not in active:
            body.insert(1, "**Retired.** Historical reference only. Leave services and publication disabled.")
        else:
            if stale:
                body.insert(1, "**Setup files changed.** Check current instructions before relying on this summary.")
            if not inspected:
                body.append("Checkout details unverified. Use the current project documentation.")
            body.append(entry.get("work", "Check the current work and select the right checkout."))
            body.append(f"Start with `st -P {name} pulse --brief` and `st -P {name} plan show`.")
        body.append("<!-- overview-end -->")
        if present:
            body.append("## Setup and reference\n\n" + "\n".join(f"- `{path}`" for path in present))
        if name in active:
            body += ["## Access and environments",
                     entry.get("access", "Check the project README for the source of truth and approved environments."),
                     (f"Use `st projects show {name}` locally for registration details. Keep account information "
                      "out of chat. Confirm your checkout, audience and permissions before making changes."),
                     "## Checks", entry.get("checks", "Inspect the project's test configuration."),
                     "## Operations", entry.get("operations", "Confirm the destination and recovery path before delivery."),
                     "## Recovery",
                     entry.get("recovery", "Check the project recovery guide and restore a separate copy before handback."),
                     ("Confirm the latest independent copy for each required data source. A primer only "
                      "describes the workflow. It cannot restore source, accounts or live data."),
                     (f"Check `st -P {name} team work list` where available. Search project decisions with "
                      f"`st memory search QUERY -s project --scope-id {name}`.")]
        data = ("\n\n".join(body) + "\n").encode()
        require(len(data) <= 65536 and not re.search(rb"[\x00-\x08\x0b-\x1f\x7f]", data))
        old_hash = prior.get("content", "")
        paths_to_write = [directory / (name + ".md") for directory in (output, local)]
        # Check both before replacing either. Persist progress across unrelated
        # local overrides, interrupted runs or an unavailable destination.
        try:
            if not all(unchanged(path, data, old_hash) for path in paths_to_write):
                raise ValueError("Local override")
            edited, installed = [update(path, data, old_hash) for path in paths_to_write]
        except (OSError, ValueError):
            if name not in flagged:
                flagged.append(name)
            continue
        changed += int(edited or installed)
        state[name] = {"active": name in active, "guide": guide_id, "baseline": baseline,
                       "observed": stamp, "content": digest(data)}
        update(state_file, (json.dumps(state, sort_keys=True, indent=2) + "\n").encode())
    return {"active": len(active), "archived": len(names - active), "changed": changed, "review": flagged}


def registry(*flags):
    return json.loads(subprocess.run(["st", "projects", "list", *flags], check=True,
                                     stdin=subprocess.DEVNULL, capture_output=True).stdout)


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--library", type=Path, required=True)
    os.umask(0o077)
    try:
        result = catalogue(registry("--all"), {p["id"] for p in registry()}, args.parse_args().library,
                           Path.home()/".config/aico/project-primers")
        print(json.dumps(result, sort_keys=True))
    except (ValueError, OSError, KeyError, TypeError, subprocess.CalledProcessError):
        print("Check the project registry, private guide inventory and local changes.", file=sys.stderr)
        sys.exit(1)
