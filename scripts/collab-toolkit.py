"""Pack approved team tools, verify a signed release's toolkit, or switch guest tools.

The enclosing Collab release authenticates this installer, its download pins
and manifest together. Standalone check detects damage, not authorship.
Only pack needs the publisher checkout and Git. Guest operations use stdlib.
"""

import argparse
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
import tomllib
import urllib.request
import zipfile
from pathlib import Path

SCRIPT = Path(__file__).resolve()
HOME = Path.home()
BASE = HOME / ".local/share/aico/collab-toolkit"
PROJECTS = HOME / ".summitflow/services/projects"
MACHINES = {"aarch64": "arm64", "x86_64": "x64"}
BROWSER = "browser-automation"
SEARCH = "code-intelligence"
PACKAGES = {BROWSER: "src/browser_automation", SEARCH: "code_intelligence", "uilint": "uilint"}
ENTRY = {BROWSER: ".venv/bin/browser-st", SEARCH: ".venv/bin/code-search", "uilint": "bin/uilint"}
CHROME = Path("/snap/bin/chromium")
RUNTIME = Path(f"/run/user/{os.getuid()}")
ENGINE = "node_modules/.bin/agent-browser"
VERSION = "aico.collab-toolkit.v1"
SKILLS = "agent-skills"
IGNORED = {
    "docs", "node_modules", "tests", "test", "dist", "out", "build", "target", "evidence",
    "fixtures", "test-fixtures", "test-stubs", "testtether", "coverage", "__pycache__",
    "secrets", "credentials", "backups", "profiles",
}
HARNESSES = {
    "claude": ("~/.claude/skills", "~/.claude/commands"),
    "codex": ("~/.codex/skills", ""),
    "gemini": ("~/.gemini/config/skills", ""),
    "antigravity-cli": ("~/.gemini/antigravity-cli/skills", ""),
    "pi": ("~/.pi/agent/skills", ""),
}


class Problem(Exception):
    """Safe to display even during unattended upgrades."""


def require(ok, message):
    if not ok:
        raise Problem(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def save(path, obj):
    with tempfile.TemporaryDirectory(dir=path.parent) as work:
        tmp = Path(work) / "new"
        tmp.write_text(json.dumps(obj, indent=2, sort_keys=True) + "\n")
        tmp.replace(path)


def run(*args, cwd, env, label):
    result = subprocess.run(args, env=env, cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True, check=False)
    require(result.returncode == 0, f"{label} failed (exit {result.returncode}).")
    return result.stdout


def git(repo, *args):
    return run("git", "--no-replace-objects", *args, cwd=repo, label=f"Read {repo.name} {args[0]}",
               env={"PATH": os.environ["PATH"], "GIT_CONFIG_GLOBAL": os.devnull,
                    "GIT_CONFIG_NOSYSTEM": "1", "GIT_ALLOW_PROTOCOL": "file"})


def usable(path):
    return (not path.is_absolute()
            and not any(part.startswith(".") or part.lower() in IGNORED for part in path.parts)
            and not re.search(r"^(?:test_|vitest\.|id_|aico-join-|secrets?\.|credentials?\.|auth\.)"
                              r"|\.test\.|\.spec\.|_test\.|\.(?:zip|bundle|bak|key|env|pem)$", path.name, re.IGNORECASE))


def accepted(repo, services):
    """Pin managed owners to their succeeded current build. CLI-only repos
    such as uilint use Aico's passing Git acceptance receipt on main."""
    current = services / repo.name / "current"
    if current.is_symlink() or current.exists():
        release = current.resolve(strict=True)
        require(release.parent == (current.parent / "releases").resolve()
                and re.fullmatch("[0-9a-f]{32,64}", release.name)
                and (release / "source").is_dir(), f"Invalid current {repo.name} release.")
        receipt = json.loads((current.parent / "receipts" / f"{release.name}.json").read_bytes())
        require(receipt["state"] == "succeeded" and receipt["project"] == repo.name
                and receipt["build_id"] == release.name, f"Unaccepted {repo.name} release.")
        commit = receipt["source"]["source_commit"]
        tree = receipt["source"]["source_tree"]
        build = release.name
    else:
        require(repo.name in {SKILLS, "uilint"}, f"Missing accepted {repo.name} runtime.")
        receipts = Path(git(repo, "rev-parse", "--absolute-git-dir").decode().strip()) / "aico-checks/receipts"
        for commit in git(repo, "rev-list", "--first-parent", "HEAD").decode().splitlines():
            record = receipts / f"publish-{commit}.json"
            if record.is_file():
                receipt = json.loads(record.read_bytes())
                if (receipt["lane"] == "acceptance" and receipt["passed"] is True
                        and receipt["sha"] == commit and not receipt["failed"]):
                    tree = receipt["tree"]
                    build = commit
                    break
        else:
            raise Problem(f"No accepted {repo.name} revision.")
    require(re.fullmatch("[0-9a-f]{40}", commit)
            and git(repo, "rev-parse", f"{commit}^{{tree}}").decode().strip() == tree,
            f"Unexpected accepted tree for {repo.name}.")
    return {"commit": commit, "release": build}


def export(repo, revision, dest, select):
    # Read blobs by id, never paths in a mutable checkout or a deployed venv.
    for row in git(repo, "ls-tree", "-rz", revision).split(b"\0"):
        if not row:
            continue
        meta, name = row.decode().split("\t", 1)
        mode, kind, oid = meta.split()
        path = Path(name)
        if kind != "blob" or mode not in {"100644", "100755"} or not usable(path) or not select(path):
            continue
        target = dest / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(git(repo, "cat-file", "blob", oid))
        target.chmod(0o755 if mode == "100755" else 0o644)


def skill_rows(data, allowed):
    # Same include, harness exclude and profile intersection as st skills.
    exclude = set(data["profile"]["general"]["exclude"]) | set(data["profile"]["default"]["exclude"])
    for name, config in data["harness"].items():
        if name not in HARNESSES:
            continue
        dirs = (config["skills_dir"], config.get("commands_dir", ""))
        require(dirs == HARNESSES[name], f"Review changed discovery paths for {name}.")
        selected = [item for item in config["include"]
                    if item in allowed and item not in exclude and item not in config.get("exclude", [])]
        yield name, dirs, selected


def pack_skills(repo, revision, dest, policy):
    data = tomllib.loads(git(repo, "show", f"{revision}:manifest.toml").decode())
    rows = ["[profile.default]", "exclude = []", "[profile.general]", "exclude = []"]
    names = {"_shared"}
    for name, (sd, cd), selected in skill_rows(data, policy["skills"]):
        rows.extend([f"\n[harness.{name}]", f'skills_dir = "{sd}"', f'commands_dir = "{cd}"',
                     f"include = {json.dumps(selected)}", "exclude = []"])
        names.update(selected)

    def select(p):
        if len(p.parts) == 2 and p.parts[0] == "commands":
            return p.name in policy["commands"]
        return (len(p.parts) >= 3 and p.parts[0] == "skills" and p.parts[1] in names
                and (p.suffix in {".md", ".yaml", ".sh", ".py"} or p.name == "LICENSE"))

    export(repo, revision, dest, select)
    (dest / "manifest.toml").write_text("\n".join(rows) + "\n")


def sdk_path(source):
    project = tomllib.loads((source / "pyproject.toml").read_text())
    wheel = project["tool"]["uv"]["sources"]["summitflow-st-sdk"]["path"]
    require(re.fullmatch(r"vendor/summitflow_st_sdk-[\w.]+-py3-none-any\.whl", wheel),
            "Expected the locked pure Python ST SDK wheel.")
    return wheel


def pack_project(repo, revision, dest):
    owner = repo.name
    files = {"pyproject.toml", "uv.lock", "NOTICE", "LICENSE"}
    if owner == BROWSER:
        files.add("st-extension.json")
    if owner == "uilint":
        files.add(ENTRY[owner])
    # Local checks need the browser Python modules, but neither the Chrome
    # extension for selected owner tabs nor the specialist API login map.
    def runtime(p):
        return str(p) in files or (
            p.is_relative_to(PACKAGES[owner]) and p.suffix in {".py", ".js", ".json", ".html"}
            and "selected-tabs" not in p.parts and p.name != "api-auth.json"
        )
    export(repo, revision, dest, runtime)
    if owner != "uilint":
        wheel = sdk_path(dest)
        export(repo, revision, dest, lambda p: str(p) == wheel)


def qualification(source):
    setup = (source / PACKAGES[BROWSER] / "host/setup.py").read_text()
    pins = dict(re.findall(r'^QUALIFIED_(VERSION|INTEGRITY) = "([^"]+)"$', setup, re.MULTILINE))
    require(re.fullmatch(r"\d+\.\d+\.\d+", pins["VERSION"]), "Missing browser qualification.")
    return pins


def inventory(root):
    files = {}
    require(root.is_dir() and not root.is_symlink(), "Expected a plain toolkit directory.")
    for path in root.rglob("*"):
        rel = path.relative_to(root)
        require(usable(rel) and not path.is_symlink(), "Unexpected path in toolkit.")
        if path.is_dir():
            continue
        require(path.is_file(), "Non-file in toolkit.")
        if str(rel) != "manifest.json":
            files[str(rel)] = [digest(path), bool(path.stat().st_mode & 0o111)]
    return files


def pack(out):
    policy = json.loads(SCRIPT.with_suffix(".json").read_bytes())
    repos = Path(os.environ.get("AICO_REPO_ROOT") or SCRIPT.parents[1]).resolve().parent
    services = Path(os.environ.get("SUMMITFLOW_SERVICE_STATE_ROOT", HOME / ".summitflow/services")) / "projects"
    require(not out.is_symlink() and (not out.exists() or (out.is_dir() and not any(out.iterdir()))),
            "Choose a new or empty toolkit output directory.")
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        root = Path(tmp) / "toolkit"
        root.mkdir()
        shutil.copyfile(SCRIPT, root / SCRIPT.name)
        sources = {name: accepted(repos / name, services) for name in [SKILLS, *PACKAGES]}
        pack_skills(repos / SKILLS, sources[SKILLS]["commit"], root / SKILLS, policy)
        for name in PACKAGES:
            pack_project(repos / name, sources[name]["commit"], root / "projects" / name / "source")
        pins = qualification(root / "projects" / BROWSER / "source")
        engine = HOME / ".local/share/agent-browser-releases" / pins["VERSION"]
        (root / "engine").mkdir()
        for name in ("package.json", "package-lock.json"):
            require(not (engine / name).is_symlink(), "Expected regular browser package files.")
            shutil.copyfile(engine / name, root / "engine" / name)
        save(root / "manifest.json", {"format": VERSION, "sources": sources, "files": inventory(root),
                                      "downloads": policy["downloads"]})
        check(root)
        run("gitleaks", "dir", "--redact=100", "--no-banner", "--ignore-gitleaks-allow", str(root),
            env={"PATH": os.environ["PATH"], "HOME": tmp}, cwd=tmp, label="Toolkit secret scan")
        root.replace(out)


def discovery(canon):
    """Return native per-item links relative to HOME. No global --adopt."""
    data = tomllib.loads((canon / "manifest.toml").read_text())
    names = {p.name for p in (canon / "skills").iterdir() if (p / "SKILL.md").is_file()}
    require(names and (canon / "skills/_shared/workflow.md").is_file(), "Incomplete team skills.")
    require(data["harness"].keys() <= HARNESSES.keys(), "Unexpected skill destination.")
    links = {}
    for name, (sd, cd), items in skill_rows(data, names):
        require(items == data["harness"][name]["include"], "Missing or excluded team skill.")
        for item in ["_shared", *items]:
            links[Path(sd[2:]) / item] = Path("skills") / item
        if cd:
            for command in (canon / "commands").glob("*.md"):
                links[Path(cd[2:]) / command.name] = Path("commands") / command.name
    require(links, "Missing native discovery links.")
    return links


def check(root):
    files = inventory(root)
    info = json.loads((root / "manifest.json").read_bytes())
    require(info["format"] == VERSION and files == info["files"] and SCRIPT.name in files,
            "Toolkit contents or executable bits differ from the release.")
    require(set(info["sources"]) == {SKILLS, *PACKAGES}, "Missing release information.")
    for name, record in info["sources"].items():
        require(re.fullmatch("[0-9a-f]{40}", record["commit"])
                and re.fullmatch("[0-9a-f]{32,64}", record["release"]), f"Bad {name} revision.")
    require(set(info["downloads"]) == {"node", "uv", "gitleaks"}, "Missing native tools.")
    for tool in info["downloads"].values():
        require(tool["url"].startswith("https://") and re.fullmatch(r"\d+\.\d+\.\d+", tool["version"])
                and all(re.fullmatch("[0-9a-f]{64}", tool["sha256"][m]) for m in MACHINES),
                "Missing native tool version or checksum.")
    require(info["downloads"]["node"]["version"].startswith("24."), "Expected Node 24.")
    discovery(root / SKILLS)
    for owner, package in PACKAGES.items():
        source = root / "projects" / owner / "source"
        require((source / package / "__init__.py").is_file(), f"Incomplete {owner} package.")
        project = tomllib.loads((source / "pyproject.toml").read_text())["project"]
        locked = tomllib.loads((source / "uv.lock").read_text())
        require(project["name"] == owner, f"Unexpected project for {owner}.")
        if owner == "uilint":
            require(files["projects/uilint/source/bin/uilint"][1] and (source / "uilint/capture.js").is_file(),
                    "Missing uilint launcher or capture script.")
            continue
        wheel = sdk_path(source)
        require(any(p["name"] == "summitflow-st-sdk" and p["source"].get("path") == wheel
                    for p in locked["package"]), f"Missing {owner} SDK lock.")
        with zipfile.ZipFile(source / wheel) as archive:
            require(archive.testzip() is None and "st_sdk/__init__.py" in archive.namelist(),
                    f"Damaged {owner} SDK.")
        require(Path(ENTRY[owner]).name in project["scripts"], f"Missing {owner} console script.")
    browser = root / "projects" / BROWSER / "source"
    require(json.loads((browser / "st-extension.json").read_bytes())["owner"] == BROWSER,
            "Unexpected browser extension.")
    pins = qualification(browser)
    pkg = json.loads((root / "engine/package.json").read_bytes())
    locked = json.loads((root / "engine/package-lock.json").read_bytes())["packages"]
    version = pins["VERSION"]
    require(pkg == {"dependencies": {"agent-browser": version}}
            and locked[""]["dependencies"] == pkg["dependencies"]
            and set(locked) == {"", "node_modules/agent-browser"}
            and locked["node_modules/agent-browser"]["version"] == version
            and locked["node_modules/agent-browser"]["integrity"] == pins["INTEGRITY"],
            "Browser engine is not the qualified release.")
    return info


# Guest builds are immutable once made visible. Keep venv paths stable:
# console scripts and editable installs refer to the absolute build directory.
def native_tool(name, spec, machine):
    version = spec["version"]
    checksum = spec["sha256"][machine]
    url = spec["url"].format(version=version, machine=machine, arch=MACHINES[machine])
    dest = BASE / "downloads" / checksum
    if not dest.exists():
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dest.parent) as work:
            archive = Path(work) / "archive"
            with urllib.request.urlopen(url) as response, archive.open("xb") as output:
                shutil.copyfileobj(response, output)
            require(digest(archive) == checksum, f"Incorrect {name} download checksum.")
            stage = Path(work) / "native"
            with tarfile.open(archive) as tar:
                tar.extractall(stage, filter="data")
            stage.rename(dest)
    if name == "node":
        return dest / f"node-v{version}-linux-{MACHINES[machine]}/bin/node"
    if name == "uv":
        return dest / f"uv-{machine}-unknown-linux-gnu/uv"
    return dest / "gitleaks"


def prepare_tools(downloads, machine, env):
    tools = {name: native_tool(name, spec, machine) for name, spec in downloads.items()}
    tools.update({name: tools["node"].with_name(name) for name in ("npm", "npx")})
    env["PATH"] = f"{tools['node'].parent}:/usr/bin:/bin"
    for name, prefix in (("uv", "uv "), ("node", "v"), ("gitleaks", "gitleaks version ")):
        actual = run(tools[name], "--version", cwd=BASE, env=env, label=f"Check {name}").decode().strip()
        require(actual.removeprefix(prefix).split()[0] == downloads[name]["version"], f"Wrong {name} version.")
    env["UV_PYTHON_INSTALL_DIR"] = str(BASE / "python" / downloads["uv"]["version"])
    run(tools["uv"], "python", "install", "--no-bin", "3.13", env=env, cwd=BASE, label="Install Python 3.13")
    python = run(tools["uv"], "python", "find", "--managed-python", "3.13", cwd=BASE,
                 env=env, label="Locate Python 3.13")
    tools["python3.13"] = Path(os.fsdecode(python).strip())
    return tools


def component(info, prefix, tool):
    # A skill edit should not require downloading npm packages or rebuilding
    # venvs. The signed files plus native tool pin identify each build.
    files = {k: v for k, v in info["files"].items() if k.startswith(prefix + "/")}
    inputs = json.dumps([files, info["downloads"][tool]], sort_keys=True)
    return hashlib.sha256(inputs.encode()).hexdigest()


def copy_once(source, dest):
    if dest.exists():
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        stage = Path(temp) / "copy"
        shutil.copytree(source, stage)
        stage.rename(dest)


def prepare(root, info, release, machine):
    # A private build HOME avoids reading user npm, uv, login and browser
    # configuration. Only the locked runtime inputs are installed.
    build_home = BASE / "build-home"
    build_home.mkdir(exist_ok=True)
    env = {"HOME": str(build_home), "LANG": "C.UTF-8", "ST_BROWSER_DISABLE_DEFAULT_VM_HOST": "1",
           "ST_BROWSER_LOCAL_CHROME": str(CHROME), "UV_NO_CONFIG": "1"}
    tools = prepare_tools(info["downloads"], machine, env)
    copy_once(root / SKILLS, release / SKILLS)
    engine = BASE / "engines" / component(info, "engine", "node")
    if not engine.exists():
        engine.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=engine.parent) as temp:
            stage = Path(temp) / "engine"
            shutil.copytree(root / "engine", stage)
            run(tools["npm"], "ci", "--no-audit", "--no-fund", cwd=stage,
                env=env, label="Install locked agent-browser")
            stage.rename(engine)
    tools["agent-browser"] = engine / ENGINE
    version = qualification(root / "projects" / BROWSER / "source")["VERSION"]
    actual = run(tools["agent-browser"], "--version", env=env, cwd=BASE, label="Check agent-browser")
    require(actual.decode().strip() == f"agent-browser {version}", "Wrong native browser engine version.")

    links = {HOME / ".local/bin" / name: tool for name, tool in tools.items()}
    links[HOME / ".local/share/agent-browser-managed"] = engine
    for owner in PACKAGES:
        project = PROJECTS / owner
        require(project.resolve() == project and not (project / "releases").is_symlink(),
                f"Linked {owner} installation directory.")
        build_id = component(info, f"projects/{owner}", "uv")
        build = project / "releases" / f"collab-{build_id}"
        source = build / "source"
        require(source.resolve() == source, f"Linked {owner} build.")
        copy_once(root / "projects" / owner / "source", source)
        if owner != "uilint" and not (build / "ready").exists():
            run(tools["uv"], "sync", "--frozen", "--no-dev", "--python", tools["python3.13"],
                cwd=source, env=env, label=f"Install {owner}")
        run(source / ENTRY[owner], "--version" if owner == "uilint" else "--help",
            env=env, cwd=source, label=f"Start {owner}")
        if not (build / "ready").exists():
            (build / "ready").touch()
        links[project / "current"] = build
    return links


TMPFILES = """d %t/snap.chromium 0700 - - -
d %t/snap.chromium/st-browser-checks 0700 - - -
L %t/st-browser-checks - - - - %t/snap.chromium/st-browser-checks
"""
ENVIRONMENT = """ST_BROWSER_DISABLE_DEFAULT_VM_HOST=1
ST_BROWSER_LOCAL_CHROME=/snap/bin/chromium
"""
PROFILE = ("\n# Aico Collab toolkit\n" + "".join(f"export {line}\n" for line in ENVIRONMENT.splitlines())).encode()
TMP_CONFIG = HOME / ".config/user-tmpfiles.d/aico-browser-checks.conf"
SYS_UNIT = Path("/usr/lib/systemd/user/systemd-tmpfiles-setup.service")


def system(*cmd):
    env = {k: os.environ[k] for k in ("HOME", "USER", "LOGNAME", "XDG_RUNTIME_DIR",
                                        "DBUS_SESSION_BUS_ADDRESS", "LANG", "PATH") if k in os.environ}
    run(*cmd, cwd=HOME, env=env, label=" ".join(map(str, cmd[:2])))


def browser_prerequisites(runtime):
    require(os.access(CHROME, os.X_OK), "Install the Chromium Snap in guest setup first.")
    require(runtime.is_dir() and not runtime.is_symlink() and runtime.stat().st_uid == os.getuid()
            and SYS_UNIT.is_file(), "A systemd user login is required for Chromium Snap checks.")
    for folder in [runtime / "snap.chromium", runtime / "snap.chromium/st-browser-checks"]:
        require(not folder.is_symlink(), "Unexpected Chromium Snap runtime link.")


def browser_links(release, runtime):
    (release / "browser.conf").write_text(ENVIRONMENT)
    (release / "tmpfiles.conf").write_text(TMPFILES)
    return {
        HOME / ".config/environment.d/80-aico-collab-browser.conf": release / "browser.conf",
        TMP_CONFIG: release / "tmpfiles.conf",
        HOME / ".config/systemd/user/basic.target.wants" / SYS_UNIT.name: SYS_UNIT,
        runtime / "st-browser-checks": runtime / "snap.chromium/st-browser-checks",
    }


def readlink(path):
    if path.is_symlink():
        return os.readlink(path)
    return False if path.exists() else None


def legacy_browser(path, target):
    # The December guest installer linked one particular unpacked release,
    # without a deployment receipt. Never adopt a managed host's current.
    owner = PROJECTS / BROWSER
    previous = "58e4d90759ba4481ae803e85e3f008b9"
    return (path == owner / "current" and target == str(owner / "releases" / previous)
            and not (owner / "receipts").exists() and (path / "source/st-extension.json").is_file())


def profile_change():
    path = HOME / ".profile"
    require(not path.is_symlink(), "Preserved linked login profile. Check browser settings.")
    if not path.exists():
        return "create"
    lines = path.read_text().splitlines()
    return None if all(f"export {line}" in lines for line in ENVIRONMENT.splitlines()) else "append"


def edit_profile(change, undo):
    if not change:
        return
    path = HOME / ".profile"
    require(not path.is_symlink(), "Login profile replaced since setup.")
    original = path.read_bytes() if path.exists() else b""
    if undo:
        if PROFILE not in original:
            return
        content = original.replace(PROFILE, b"", 1)
        if not content and change == "create":
            path.unlink()
            return
    else:
        if PROFILE in original:
            return
        content = original + PROFILE
    with tempfile.TemporaryDirectory(dir=HOME) as temp:
        new = Path(temp) / "profile"
        new.write_bytes(content)
        if path.exists():
            shutil.copymode(path, new)
        new.replace(path)


def plan(links, history, runtime, preserved):
    # Never adopt an arbitrary symlink, even a dangling one. Journal only
    # the original spelling of links we actually change, never file contents.
    owned = {}
    for record in history:
        for path, (_, target) in record["links"].items():
            if target is None:
                owned.pop(Path(path), None)
            else:
                owned[Path(path)] = target
    changes = {}
    for path in sorted(links.keys() | owned.keys()):
        target = str(links[path]) if path in links else None
        before = readlink(path)
        required = path in {BASE / "current", runtime / "st-browser-checks", TMP_CONFIG} or (
            path.parent == HOME / ".config/environment.d" or path.parent.parent == PROJECTS)
        safe_parent = path.parent.resolve() == path.parent
        if before == target and safe_parent:
            continue
        if not safe_parent or (before is not None and before != owned.get(path)
                               and not legacy_browser(path, before)):
            # Yesterday's snap settings are already correct and stay in place.
            if required:
                identical = (safe_parent and target and path.is_file()
                             and path in {TMP_CONFIG, HOME / ".config/environment.d/80-aico-collab-browser.conf"}
                             and path.read_bytes() == links[path].read_bytes())
                require(identical, f"Existing {path.name} conflicts with guest setup. Preserved.")
            preserved.append(str(path.relative_to(HOME)))
            continue
        changes[str(path)] = [before, target]
    return changes


def switch(record, undo=False):
    for item, pair in record["links"].items():
        path = Path(item)
        before, after = reversed(pair) if undo else pair
        # A local item may have superseded our link after installation.
        if path.parent.resolve() != path.parent or readlink(path) != before:
            continue
        if after is None:
            path.unlink()
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=path.parent) as temp:
                new = Path(temp) / "link"
                new.symlink_to(after)
                new.replace(path)
    edit_profile(record["profile"], undo)


def reload_browser(runtime, active):
    if active:
        system("systemd-tmpfiles", "--user", "--create", TMP_CONFIG)
        require((runtime / "st-browser-checks").resolve(strict=True) ==
                runtime / "snap.chromium/st-browser-checks", "Chromium Snap check directory unavailable.")
    system("systemctl", "--user", "--no-ask-password", "daemon-reload")


def guest_prerequisites():
    require(os.geteuid() != 0 and platform.system() == "Linux" and platform.machine() in MACHINES,
            "Run as a regular guest user on x86-64 or ARM64 Linux.")
    require(BASE.resolve() == BASE and PROJECTS.resolve() == PROJECTS, "Linked installation root.")


def history_at(state):
    return json.loads(state.read_bytes()) if state.is_file() else []


def install(action, root, info, key, preserved):
    guest_prerequisites()
    runtime = RUNTIME
    BASE.mkdir(parents=True, exist_ok=True)
    state = BASE / "installed.json"
    journal = BASE / "pending.json"
    with (BASE / "install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        history = history_at(state)
        if journal.exists():
            pending = json.loads(journal.read_bytes())
            if len(history) == pending["depth"]:
                switch(pending["record"], undo=not pending["rollback"])
                reload_browser(runtime, bool(history))
            journal.unlink()

        active = history[-1]["id"] if history else None
        rollback = action == "rollback"
        if rollback:
            if active != key:
                return False
            record = history[-1]
            updated = history[:-1]
        else:
            if active == key:
                return False
            browser_prerequisites(runtime)
            release = BASE / "releases" / key
            links = prepare(root, info, release, platform.machine())
            links.update(browser_links(release, runtime))
            canon = BASE / "current" / SKILLS
            links[BASE / "current"] = release
            links[HOME / SKILLS] = canon
            for dest, src in discovery(release / SKILLS).items():
                links[HOME / dest] = canon / src
            record = {"id": key, "links": plan(links, history, runtime, preserved),
                      "profile": profile_change()}
            updated = [*history, record]

        save(journal, {"depth": len(history), "record": record, "rollback": rollback})
        try:
            switch(record, undo=rollback)
            reload_browser(runtime, bool(updated))
            save(state, updated)
        except Exception:
            switch(record, undo=not rollback)
            reload_browser(runtime, bool(history))
            journal.unlink()
            raise
        journal.unlink()
        return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("pack").add_argument("--out", type=Path, required=True)
    for action in ("check", "preflight", "apply", "rollback"):
        commands.add_parser(action).add_argument("--source", type=Path, required=True)
    args = parser.parse_args()
    try:
        changed = args.action == "pack"
        preserved = []
        if changed:
            root = args.out.absolute()
            pack(root)
        else:
            root = args.source.absolute()
        info = check(root)
        key = digest(root / "manifest.json")
        result = {"status": "ok", "action": args.action, "id": key}
        if args.action == "preflight":
            guest_prerequisites()
            browser_prerequisites(RUNTIME)
            history = history_at(BASE / "installed.json")
            result["installed"] = history[-1]["id"] if history else None
        elif args.action in ("apply", "rollback"):
            changed = install(args.action, root, info, key, preserved)
        print(json.dumps(dict(result, changed=changed, preserved=preserved)))
        return 0
    except (Problem, OSError, ValueError, KeyError, TypeError, IndexError, tarfile.TarError, zipfile.BadZipFile) as exc:
        if isinstance(exc, Problem):
            message = str(exc)
        elif isinstance(exc, FileNotFoundError) and exc.filename:
            message = f"Missing prerequisite or file: {Path(exc.filename).name}."
        elif isinstance(exc, OSError):
            message = "Cannot access toolkit files, system tools or package downloads."
        else:
            message = "Invalid toolkit, build inputs or guest installation state."
        print(json.dumps({"status": "error", "action": args.action, "error": message}))
        return 1


if __name__ == "__main__":
    os.umask(0o077)
    sys.exit(main())
