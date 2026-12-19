"""Distribute only the committed reference approved for the public handoff.

The publisher checks the pin again from the selected Aico commit. The release
signature authenticates the resulting file. Guests need neither Git nor Drive.
"""

import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

POLICY = "docs/desktop-recovery/approved.json"
IMPORTER = "scripts/collab_primer.py"
LIMIT = 64 * 1024


def require(condition):
    if not condition:
        raise ValueError("Check the reviewed project primer and its release pin.")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def pin(policy, project):
    require(isinstance(policy, dict) and isinstance(policy.get("files"), dict))
    if policy.get("project") != project:
        return None
    require(isinstance(project, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", project))
    sha = policy["files"].get("PROJECT-PRIMER.md")
    require(isinstance(sha, str) and re.fullmatch("[0-9a-f]{64}", sha))
    return sha


def encode(project, body, sha):
    require(0 < len(body) <= LIMIT and digest(body) == sha)
    text = body.decode()
    require(not re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]", text))
    item = {"project": project, "sha256": sha, "text": text}
    return (json.dumps(item, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def blob(git, rev, name):
    row = git("ls-tree", rev, "--", name)
    require(row.startswith(b"100644 blob "))
    oid = row.split()[2].decode()
    require(int(git("cat-file", "-s", oid)) <= LIMIT)
    return git("cat-file", "blob", oid)


def release_pin(git, commit, project):
    # Desktop handoffs predate guest primer support. Only the selected Git
    # tree counts, even if a newer installer is running from the checkout.
    importer = git("ls-tree", commit, "--", IMPORTER)
    if not importer:
        return None
    require(importer.startswith((b"100644 blob ", b"100755 blob ")))
    return pin(json.loads(blob(git, commit, POLICY)), project)


def checkout(root):
    require(root.resolve() == root and (root / ".git").exists() and not (root / ".git").is_symlink())
    env = {"PATH": os.environ["PATH"], "GIT_CONFIG_GLOBAL": os.devnull,
           "GIT_CONFIG_NOSYSTEM": "1", "GIT_ALLOW_PROTOCOL": "file", "GIT_NO_REPLACE_OBJECTS": "1"}

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=root, env=env, stderr=subprocess.DEVNULL)

    return git


def pack(team, project, repo, revision):
    require(re.fullmatch("HEAD|[0-9a-f]{40}", revision))
    git = checkout(repo)
    commit = git("rev-parse", "--verify", revision).strip().decode()
    require(git("cat-file", "-t", commit).strip() == b"commit")
    sha = release_pin(git, commit, project)
    if sha:
        # Like the Team toolkit, read a sibling Git object, never a working
        # tree file or the publisher's private overview fallback.
        data = encode(project, blob(checkout(repo.parent / project), "HEAD", "docs/PROJECT-PRIMER.md"), sha)
        with (team / "primer.json").open("xb") as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(data)


def verified(path, project, expected=None):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o022
            and info.st_size <= 3 * LIMIT + 256)
    raw = path.read_bytes()
    item = json.loads(raw)
    require(isinstance(project, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", project))
    require(isinstance(item, dict) and item.get("project") == project and isinstance(item.get("text"), str))
    sha = item.get("sha256")
    require(expected is None or expected == sha)
    require(raw == encode(project, item["text"].encode(), sha))
    return raw


def replace(path, data):
    with tempfile.TemporaryDirectory(dir=path.parent) as temp:
        new = Path(temp) / "file"
        with new.open("xb") as output:
            os.fchmod(output.fileno(), 0o600)
            output.write(data)
        new.replace(path)


def guest(action, data, project, markers):
    undo = markers / "primer"
    if action == "--check" or (action == "--rollback" and not undo.exists()):
        return
    home = Path.home()
    folder = home / ".config/aico/team-primers"
    path = folder / (project + ".md")
    # Match st overview's protection against redirected config directories.
    require(path.resolve() == path and markers.resolve() == markers)
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        mount = Path(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), line.split()[4]))
        require(not (home in mount.parents and (mount in path.parents or mount == path)))
    for directory in (home, home / ".config", folder.parent, folder):
        if action == "--preflight" and not directory.exists():
            return
        directory.mkdir(mode=0o700, exist_ok=True)
        info = directory.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
                and not info.st_mode & (0o077 if directory == folder else 0o002))
    active = folder / ("." + project + ".sha256")
    require(not active.is_symlink() and not undo.is_symlink())
    require(not active.exists() or active.is_file())
    before = b""
    if path.exists():
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                and not info.st_mode & 0o077 and info.st_nlink == 1 and info.st_size <= LIMIT)
        before = path.read_bytes()
    if action == "--preflight":
        return
    if action == "--rollback":
        if before == data:
            previous = undo.read_bytes()
            if previous:
                replace(path, previous)
                replace(active, digest(previous).encode())
            else:
                path.unlink()
                active.unlink(missing_ok=True)
        undo.unlink()
        return
    managed = active.read_bytes() if active.exists() else None
    if before != data:
        if path.exists() and managed != digest(before).encode():
            print("Preserved a local Team primer edit.", file=sys.stderr)
            return
        replace(undo, before)
        replace(path, data)
    if managed != digest(data).encode():
        replace(active, digest(data).encode())


if __name__ == "__main__":
    problem = "Check the project in team/context.json."
    try:
        action, location, root, *options = sys.argv[1:]
        team = Path(location)
        project = json.loads((team / "context.json").read_bytes())["project"]
        if action == "--pack":
            problem = "Check the project checkout and the approved Team primer revision."
            pack(team, project, Path(root), *options)
        else:
            require(action in ("--check", "--preflight", "--apply", "--rollback"))
            problem = "Check team/primer.json in the signed release for project, integrity, ownership and permissions."
            data = json.loads(verified(team / "primer.json", project))["text"].encode()
            problem = "Check the guest's Aico configuration and state directories for links, mounts and permissions."
            guest(action, data, project, Path(root))
    except (KeyError, TypeError, AttributeError, OSError, ValueError, subprocess.CalledProcessError):
        sys.exit(problem)
