"""scripts/install.sh: --dry-run reports every step and changes nothing."""

import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]
INSTALL = REPO / "scripts" / "install.sh"
REAL_HOST = Path("/usr/bin/tmux").exists() and Path("/sys/fs/cgroup/cgroup.controllers").exists()


def stub(bin_dir: Path, name: str, body: str) -> None:
    path = bin_dir / name
    path.write_text(f"#!/bin/sh\n{body}\n")
    path.chmod(0o755)


@pytest.fixture
def home(tmp_path: Path) -> Path:
    home = tmp_path / "home"
    home.mkdir()
    return home


@pytest.fixture
def env(tmp_path: Path, home: Path) -> dict[str, str]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    stub(bin_dir, "node", 'case "$1" in -p) echo 24 ;; *) echo v24.0.0 ;; esac')
    for name in ("npm", "git"):
        stub(bin_dir, name, f'echo "{name} must not run in a dry run" >&2; exit 99')
    stub(
        bin_dir,
        "systemctl",
        'case "$1" in --version) echo "systemd 255 (255)" ;; *) exit 99 ;; esac',
    )
    stub(bin_dir, "loginctl", "echo yes")
    return {
        "PATH": f"{bin_dir}:/usr/bin:/bin",
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "USER": "tester",
    }


def install(env: dict[str, str], *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(INSTALL), *args],
        check=False,
        capture_output=True,
        env=env,
        text=True,
        timeout=60,
    )


def files_under(path: Path) -> list[Path]:
    return [item for item in path.rglob("*") if not item.is_dir()]


def test_dry_run_prints_each_step_and_writes_nothing(env: dict[str, str], home: Path) -> None:
    result = install(env, "--dry-run", "--skip-systemd")
    assert result.returncode == 0, result.stderr
    out = result.stdout
    for line in (
        "would run: npm ci --no-audit --no-fund",
        "would run: npm run build",
        f"would run: env TETHER_LIB_DIR={home}/.local/lib/tether packages/tether/scripts/install-release.sh",
        f"would run: ln -sfn {home}/.local/lib/tether/bin/tether {home}/.local/bin/tether",
        "Dry run: nothing was changed.",
    ):
        assert line in out
    assert "systemd" not in out  # --skip-systemd: no units
    assert "aico.desktop" not in out  # no desktop app any more
    assert "st-coord" not in out  # no SummitFlow here
    assert files_under(home) == []


@pytest.mark.skipif(not REAL_HOST, reason="needs /usr/bin/tmux and cgroup v2")
def test_dry_run_lists_every_unit(env: dict[str, str], home: Path) -> None:
    result = install(env, "--dry-run", "--start")
    assert result.returncode == 0, result.stderr
    units = sorted(path.name for path in (REPO / "scripts" / "systemd").glob("*.service"))
    for unit in [*units, "tether@.service"]:
        assert f"would write {home}/.config/systemd/user/{unit}" in result.stdout
    assert "would run: systemctl --user daemon-reload" in result.stdout
    assert (
        "would run: systemctl --user restart tether@default.service aico-web.service"
        in result.stdout
    )
    assert "tether-link@" not in result.stdout
    assert files_under(home) == []


@pytest.mark.skipif(not REAL_HOST, reason="needs /usr/bin/tmux and cgroup v2")
def test_a_leftover_tether_link_unit_is_removed(env: dict[str, str], home: Path) -> None:
    leftover = home / ".config/systemd/user/tether-link@.service"
    leftover.parent.mkdir(parents=True)
    leftover.write_text("[Service]\nExecStart=tether link %i\n")
    result = install(env, "--dry-run", "--start")
    assert result.returncode == 0, result.stderr
    assert f"would run: rm -f {leftover}" in result.stdout


def test_pi_extension_links_only_when_summitflow_has_it(
    env: dict[str, str], home: Path, tmp_path: Path
) -> None:
    result = install(env, "--dry-run", "--skip-systemd")
    assert result.returncode == 0, result.stderr
    assert f"{home}/.pi/agent/extensions/model-guard.ts" in result.stdout
    assert "st-coord.ts" not in result.stdout


def test_an_existing_file_is_never_replaced_by_a_link(env: dict[str, str], home: Path) -> None:
    (home / ".local/bin").mkdir(parents=True)
    (home / ".local/bin/tether").write_text("someone else's tether\n")
    result = install(env, "--dry-run", "--skip-systemd")
    assert result.returncode == 1
    assert "is not a symlink; move it aside" in result.stderr


@pytest.mark.parametrize("args", [("--start", "--skip-systemd"), ("--bogus",)])
def test_bad_arguments_exit_2(env: dict[str, str], args: tuple[str, ...]) -> None:
    assert install(env, *args).returncode == 2


def test_old_node_is_refused(env: dict[str, str], tmp_path: Path) -> None:
    stub(tmp_path / "bin", "node", 'case "$1" in -p) echo 20 ;; *) echo v20.0.0 ;; esac')
    result = install(env, "--dry-run", "--skip-systemd")
    assert result.returncode == 1
    assert "Node.js 22+ required" in result.stderr


def test_prebuilt_install_does_not_run_dependency_or_build_commands(env, home):
    result = install(env, '--prebuilt', '--dry-run', '--skip-systemd')
    assert result.returncode == 0, result.stderr
    assert 'npm ci' not in result.stdout
    assert 'npm run build' not in result.stdout
    assert 'Using prebuilt Aico artifacts' in result.stdout


def test_hosted_install_moves_signed_web_and_timer_links_with_ops(env, home):
    base = home / ".local/lib/aico"
    signed = base / "collab/current"
    signed.parent.mkdir(parents=True)
    signed.symlink_to(base / "collab/releases/old")
    (base / "web").mkdir()
    (base / "web/current").symlink_to(signed / "packages/web-frontend/out")
    (base / "collab/updater.py").symlink_to(signed / "scripts/collab-release.py")
    (base / "ops").symlink_to(signed)
    state = home / ".local/state/aico/collab-release"
    tether = home / ".local/lib/tether/bin/tether"
    tether.parent.mkdir(parents=True)
    tether.write_text("#!/bin/sh\nexit 99\n")
    tether.chmod(0o755)
    sha = "a" * 40
    release = base / "releases" / sha
    (release / "scripts").mkdir(parents=True)
    (release / "node_modules").mkdir()
    script = release / "scripts/install.sh"
    script.write_text(INSTALL.read_text())
    for artifact in ("packages/cli/dist/aico-cli.mjs", "packages/ops/dist/aico-ops.mjs",
                     "packages/jobs/dist/aico-jobs.mjs", "packages/web-server/dist/aico-web.mjs",
                     "packages/web-server/dist/aico-web-cli.mjs", "packages/web-server/dist/aico-caretaker.mjs",
                     "scripts/collab-release.py", "packages/web-frontend/out/index.html"):
        file = release / artifact
        file.parent.mkdir(parents=True, exist_ok=True)
        file.touch()
    command = ["bash", str(script), "--prebuilt", "--keep-tether", "--skip-systemd"]
    env["AICO_INSTALL_SOURCE_SHA"] = sha
    subprocess.run(command, env=env, check=True)
    assert (state / "disabled").is_file()
    assert (base / "ops").resolve() == release
    assert (base / "web/current").resolve() == release / "packages/web-frontend/out"
    assert (base / "collab/updater.py").resolve() == release / "scripts/collab-release.py"
    assert signed.readlink() == base / "collab/releases/old"
    (base / "web/current").unlink()
    (base / "web/current").symlink_to(home / "custom")
    subprocess.run(command, env=env, check=True)
    assert (base / "web/current").readlink() == home / "custom"
    # Even before the first activation has created current, share its lock.
    signed.unlink()
    (state / "disabled").unlink()
    (state / "lock").unlink()
    subprocess.run(command, env=env, check=True)
    assert (state / "lock").is_file()
    assert not (state / "disabled").exists()
    # Enrollment writes a config and a standalone bootstrap before a first
    # signed activation. Its deferred timer must not take over after install.
    updater = base / "collab/updater.py"
    updater.unlink()
    updater.write_text("# enrolled bootstrap")
    config = home / ".config/aico/collab-release.json"
    config.parent.mkdir(parents=True, exist_ok=True)
    config.write_text("{}")
    (state / "mode.json").write_text('{"mode":"manual"}')
    subprocess.run(command, env=env, check=True)
    assert (state / "disabled").is_file()
    assert updater.read_text() == "# enrolled bootstrap"
    assert (state / "mode.json").read_text() == '{"mode":"manual"}'
    (state / "disabled").unlink()
    (state / "pending.json").write_text("{}")
    (base / "ops").unlink()
    result = subprocess.run(command, env=env, check=False)
    assert result.returncode != 0
    assert not (base / "ops").is_symlink()
    assert not (state / "disabled").exists()


def test_prebuilt_install_refuses_incomplete_artifacts_before_writing(env, home, tmp_path):
    release = tmp_path / 'release'
    scripts = release / 'scripts'
    scripts.mkdir(parents=True)
    script = scripts / 'install.sh'
    script.write_text(INSTALL.read_text())
    result = subprocess.run(['bash', str(script), '--prebuilt', '--skip-systemd'],
                            env=env, capture_output=True, text=True, check=False)
    assert result.returncode == 1
    assert 'prebuilt artifact is missing' in result.stderr
    assert files_under(home) == []


def test_prebuilt_install_requires_jobs_bundle_before_writing(env, home, tmp_path):
    release = tmp_path / 'release-without-jobs'
    scripts = release / 'scripts'
    scripts.mkdir(parents=True)
    script = scripts / 'install.sh'
    script.write_text(INSTALL.read_text())
    for artifact in ['packages/cli/dist/aico-cli.mjs', 'packages/ops/dist/aico-ops.mjs',
                     'packages/tether/dist/tether.mjs', 'packages/web-server/dist/aico-web.mjs',
                     'packages/web-frontend/out/index.html']:
        path = release / artifact
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('fixture\n')
    (release / 'node_modules').mkdir()
    result = subprocess.run(['bash', str(script), '--prebuilt', '--skip-systemd'],
                            env=env, capture_output=True, text=True, check=False)
    assert result.returncode == 1
    assert 'prebuilt artifact is missing: packages/jobs/dist/aico-jobs.mjs' in result.stderr
    assert files_under(home) == []
