"""Packaging and modularization contracts for aico-root-watch.py and aico_cli/."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

from aico_cli_fixtures import admin

from aico_cli import bundle, protocol

STEWARD_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = STEWARD_DIR.parents[1]
INSTALL_RELEASE = REPO_ROOT / "packages" / "tether" / "scripts" / "install-release.sh"
INSTALL_SHIMS = REPO_ROOT / "packages" / "tether" / "scripts" / "install-shims.sh"


def test_facade_monkeypatch_propagates_and_restores(monkeypatch) -> None:
    original_proc = protocol.PROC
    fake_proc = Path("/nonexistent-proc-fixture")
    with monkeypatch.context() as scoped:
        scoped.setattr(admin, "PROC", fake_proc)
        assert admin.PROC == fake_proc
        assert protocol.PROC == fake_proc
    assert admin.PROC == original_proc
    assert protocol.PROC == original_proc


def test_bundle_is_deterministic_and_runs_standalone(tmp_path: Path) -> None:
    first = bundle.build_zipapp_bytes(STEWARD_DIR)
    second = bundle.build_zipapp_bytes(STEWARD_DIR)
    assert first == second
    assert first.startswith(b"#!/usr/bin/env python3\n")

    target = tmp_path / "isolated" / "aico-root-watch.py"
    bundle.write_zipapp(STEWARD_DIR, target)
    assert os.access(target, os.X_OK)

    env = {"PATH": "/usr/bin:/bin", "HOME": str(tmp_path)}
    help_run = subprocess.run(
        [sys.executable, str(target), "--help"],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    assert help_run.returncode == 0, help_run.stderr
    assert "Bounded owner root control and observation." in help_run.stdout

    direct_run = subprocess.run(
        [str(target), "create", "--help"],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    assert direct_run.returncode == 0, direct_run.stderr
    assert "st aico create" in direct_run.stdout

    retired_run = subprocess.run(
        [sys.executable, str(target), "layout"],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    assert retired_run.returncode == 2
    assert retired_run.stderr.strip() == admin.WINDOWS_RETIRED


def _make_tether_tree(root: Path) -> Path:
    (root / "dist").mkdir(parents=True)
    (root / "bin").mkdir(parents=True)
    (root / "scripts" / "shims").mkdir(parents=True)
    (root / "dist" / "tether.mjs").write_text("// bundle\n")
    (root / "bin" / "tether").write_text("#!/bin/sh\nexit 0\n")
    (root / "bin" / "tether").chmod(0o755)
    (root / "scripts" / "aico-blank-slate").write_text("#!/bin/sh\nexit 0\n")
    (root / "scripts" / "shims" / "tether-shim").write_text("#!/bin/sh\nexit 0\n")
    (root / "scripts" / "shims" / "shims.list").write_text("")
    shutil.copy2(INSTALL_RELEASE, root / "scripts" / "install-release.sh")
    shutil.copy2(INSTALL_SHIMS, root / "scripts" / "install-shims.sh")
    return root


def test_install_release_bundles_from_checkout_and_copies_prebuilt(tmp_path: Path) -> None:
    # 1. Source checkout layout: <root>/packages/tether and <root>/native/host-steward.
    checkout = tmp_path / "checkout"
    tether = _make_tether_tree(checkout / "packages" / "tether")
    (checkout / "native").mkdir(parents=True)
    (checkout / "native" / "host-steward").symlink_to(STEWARD_DIR)

    lib_dir = tmp_path / "lib"
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": str(tmp_path / "home"),
        "TETHER_LIB_DIR": str(lib_dir),
    }
    first = subprocess.run(
        ["bash", str(tether / "scripts" / "install-release.sh")],
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert first.returncode == 0, first.stderr
    installed = lib_dir / "scripts" / "aico-root-watch.py"
    assert installed.is_file() and os.access(installed, os.X_OK)
    expected_bytes = bundle.build_zipapp_bytes(STEWARD_DIR)
    assert installed.read_bytes() == expected_bytes

    # Idempotent: a second install sees identical bytes and does not rewrite.
    second = subprocess.run(
        ["bash", str(tether / "scripts" / "install-release.sh")],
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert second.returncode == 0, second.stderr
    assert "aico-root-watch.py" not in second.stdout

    # Installed artifact runs standalone with zero checkout access.
    run = subprocess.run(
        [sys.executable, str(installed), "wait", "--help"],
        cwd=tmp_path,
        env={"PATH": env["PATH"], "HOME": env["HOME"]},
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    assert run.returncode == 0, run.stderr
    assert "st aico wait KIND" in run.stdout

    # 2. Prebuilt/signed release layout (no native/host-steward sibling): copies zipapp verbatim.
    staged = _make_tether_tree(tmp_path / "staged-release")
    shutil.copy2(installed, staged / "scripts" / "aico-root-watch.py")
    remote_lib = tmp_path / "remote-lib"
    remote_install = subprocess.run(
        ["bash", str(staged / "scripts" / "install-release.sh")],
        env={**env, "TETHER_LIB_DIR": str(remote_lib)},
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert remote_install.returncode == 0, remote_install.stderr
    remote_installed = remote_lib / "scripts" / "aico-root-watch.py"
    assert remote_installed.read_bytes() == expected_bytes
