"""Rebuild a reviewed, text-only desktop handoff. Never copy project files into it."""
import argparse
import hashlib
import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs/desktop-recovery"
POLICY = json.loads((DOCS / "approved.json").read_bytes())


def require(condition):
    if not condition:
        raise ValueError("Unexpected handoff data")


def git(project, *args):
    require(not (project/".git").is_symlink())
    return subprocess.run(["git", "-C", str(project), *args], check=True, capture_output=True,
                          env={"PATH":os.environ["PATH"], "GIT_CONFIG_NOSYSTEM":"1",
                               "GIT_CONFIG_GLOBAL":os.devnull, "GIT_OPTIONAL_LOCKS":"0"},
                          stdin=subprocess.DEVNULL).stdout


def versions(project):
    commit = git(project, "rev-parse", "--verify", "HEAD").strip().decode("ascii")
    require(re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", commit))
    pkg = json.loads(git(project, "show", commit + ":web/package.json"))
    require(pkg["name"] == POLICY["project"] + "-web")
    manager = pkg["packageManager"]
    require(manager.startswith("pnpm@"))
    pins = {"node": pkg["engines"]["node"], "pnpm": manager[5:],
            "python": git(project, "show", commit + ":pipeline/.python-version").decode("ascii").strip()}
    for key, value in pins.items():
        pattern = r"[0-9]{1,3}\.(?:x|[0-9]{1,3}\.[0-9]{1,3})" if key == "node" else r"[0-9]{1,3}(?:\.[0-9]{1,3}){2}"
        require(re.fullmatch(pattern, value))
    return commit, pins


def build(project, docs=DOCS):
    commit, pins = versions(project)
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as package:
        for name in ("START-HERE.txt", "PROJECT-PRIMER.md", "CHECKS.txt"):
            if name == "PROJECT-PRIMER.md":
                text = git(project, "show", commit + ":docs/PROJECT-PRIMER.md")
            else:
                path = docs / name
                require(path.resolve() == path)
                text = path.read_bytes()
            require(hashlib.sha256(text).hexdigest() == POLICY["files"][name])
            member = zipfile.ZipInfo(name)
            member.external_attr = 0o100644 << 16
            package.writestr(member, text.decode("utf-8").format(**pins).encode("utf-8")
                             if name == "CHECKS.txt" else text)
    return data.getvalue()


def refresh(data, folder, file_id):
    # Pin both identities. No create, search fallback, public link or sharing operation.
    current = json.loads((Path.home()/".config/aico/team-drive.json").read_bytes())
    require(current["projects"][POLICY["project"]]["folderId"] == folder)
    require(all(re.fullmatch(r"[A-Za-z0-9_-]+", s) for s in (folder, file_id)))
    settings = json.loads((ROOT/"packages/ops/data/backups-import.json").read_bytes())
    drive = next(b["config"] for b in settings["backends"] if b["config"].get("engine") == "restic")
    remote = drive["restic_remote_repository"].split(":")
    require(remote[0] == "rclone" and re.fullmatch(r"[A-Za-z0-9_-]+", remote[1]))
    return sync(data, folder, file_id, remote[1] + ":", Path(drive["restic_rclone_config"]).expanduser())


def sync(data, folder, file_id, root, config):
    info = config.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077)
    with tempfile.TemporaryDirectory() as temp:
        copy = Path(temp) / "drive.conf"
        copy.touch(mode=0o600)
        shutil.copyfile(config, copy)
        env = {"HOME": str(Path.home()), "PATH": os.environ["PATH"], "RCLONE_CONFIG": str(copy)}
        return exchange(data, folder, file_id, root, env)


def exchange(data, folder, file_id, root, env):

    def run(*args):
        return subprocess.run(["rclone", *args, "--drive-root-folder-id", folder, "--drive-skip-shortcuts"],
                              env=env, check=True, capture_output=True, stdin=subprocess.DEVNULL).stdout

    name = POLICY["name"]
    require(re.fullmatch(r"[A-Za-z0-9_-]+\.zip", name))

    def read():
        rows = json.loads(run("lsjson", root, "--max-depth", "1", "--files-only", "--include", "/" + name))
        require(len(rows) == 1 and rows[0]["ID"] == file_id and rows[0]["Path"] == name)
        return run("cat", root + name, "--count", str(len(data) + 1))

    if read() == data:
        return "unchanged"
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / name
        path.write_bytes(data)
        run("copyto", str(path), root + name, "--ignore-times", "--no-traverse")
    require(read() == data)
    return "updated"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-root", type=Path, required=True)
    command = parser.add_mutually_exclusive_group(required=True)
    command.add_argument("--output", type=Path, help="create a new local ZIP")
    command.add_argument("--refresh", nargs=2, metavar=("FOLDER_ID", "FILE_ID"))
    args = parser.parse_args()
    data = build(args.project_root)
    if args.output:
        with args.output.open("xb") as out:
            out.write(data)
        print("Created desktop handoff.", hashlib.sha256(data).hexdigest())
    else:
        print("Desktop handoff", refresh(data, *args.refresh))


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (KeyError, OSError, ValueError, StopIteration, TypeError, subprocess.CalledProcessError):
        print("Desktop handoff unavailable. Check approved copy, tool pins and Team Drive file.", file=sys.stderr)
        sys.exit(1)
