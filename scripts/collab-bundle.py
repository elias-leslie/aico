#!/usr/bin/env python3
"""Build a private, history-free Mac bootstrap bundle using the signed channel's source selection."""

import argparse
import os
import subprocess
import tempfile
from pathlib import Path

from collab_release_pack import export


def bundle(commit: str, team: Path, output: Path) -> None:
    if output.exists() or output.is_symlink():
        raise ValueError("Use a new output filename.")
    with tempfile.TemporaryDirectory(dir=output.parent) as name:
        work = Path(name)
        tree = work / "source"
        tree.mkdir()
        export(commit, tree, team, bootstrap=True)
        env = {
            "PATH": os.environ["PATH"], "HOME": name, "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_ALLOW_PROTOCOL": "file",
            "GIT_TERMINAL_PROMPT": "0", "GIT_NO_REPLACE_OBJECTS": "1",
        }

        def git(path: Path, *args: str) -> str:
            return subprocess.check_output(["git", *args], cwd=path, env=env).decode().strip()

        date = git(Path.cwd(), "show", "-s", "--format=%ct", commit)
        for role in ("AUTHOR", "COMMITTER"):
            env[f"GIT_{role}_NAME"] = "Aico installer"
            env[f"GIT_{role}_EMAIL"] = "aico@example.invalid"
            env[f"GIT_{role}_DATE"] = f"{date} +0000"
        git(tree, "init", "-q", "--template=", "-b", "main")
        git(tree, "add", "-f", "--", ".")
        snapshot = git(tree, "commit-tree", git(tree, "write-tree"), "-m", f"Portable Aico from {commit}")
        git(tree, "update-ref", "refs/heads/main", snapshot)
        asset = work / "Aico.bundle"
        git(tree, "-c", "pack.threads=1", "bundle", "create", str(asset), "refs/heads/main", "HEAD")
        git(work, "clone", "--quiet", "--template=", str(asset), "verify")
        clone = work / "verify"
        git(clone, "fsck", "--strict", "--no-dangling")
        if (git(clone, "rev-parse", "HEAD") != snapshot or git(clone, "rev-list", "--count", "--all") != "1"
                or git(clone, "status", "--porcelain")):
            raise ValueError("The standalone bundle did not reproduce the selected release.")
        for script in ("collab-join", "collab-team", "collab-guest", "collab-adapters"):
            subprocess.run(["bash", "-n", f"scripts/{script}.sh"], check=True, cwd=clone, env=env)
        os.link(asset, output)
        print(f"Verified one installation snapshot of {commit} ({asset.stat().st_size} bytes).")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--team", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    bundle(args.commit, args.team, args.out.absolute())
