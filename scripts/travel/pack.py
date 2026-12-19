"""Stage a credential-free, offline travel hub from an accepted Linux release."""

import hashlib
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path


def write_plan(source: Path, out: Path) -> None:
    """Pin only the browser route and owner digests. No provider or user credentials."""
    identity = json.loads((source / "project.identity.json").read_text())
    baseline = json.loads((source / "packages/ops/data/cloudflare-guard.json").read_text())["baseline"]
    users = json.loads((Path.home() / ".config/aico/users.json").read_text())["users"]
    host = identity["hosts"]["browser_frontend"]
    route = baseline["proxiedCnames"][host]
    owners = [hashlib.sha256(row["email"].strip().lower().encode()).hexdigest()
              for row in users if row["role"] == "owner"]
    if host != "aico.summitflow.dev" or not route.endswith(".cfargotunnel.com") or not owners:
        raise ValueError("Cannot establish the home route and owners")
    plan = {
        "hosts": {"browser_frontend": host},
        "access": {"team_domain": identity["access"]["team_domain"],
                   "audiences": {host: identity["access"]["audiences"][host]}},
        "office": route.removesuffix(".cfargotunnel.com"),
        "zone": baseline["zone"]["id"],
        "account": baseline["account"],
        "owners": owners,
    }
    (out / "recovery.json").write_text(json.dumps(plan) + "\n")


def copy(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if source.is_dir():
        shutil.copytree(
            source,
            target,
            symlinks=True,
            ignore=shutil.ignore_patterns(".env*", ".git", ".npmrc", "__pycache__", "*.map"),
        )
    else:
        shutil.copy2(source, target)


def runtime_modules(root: Path, out: Path) -> None:
    """Copy installed production dependencies for the web bundle's external imports."""
    remaining = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai",
                 "@earendil-works/pi-agent-core", "ajv"]
    copied = set()
    while remaining:
        name = remaining.pop()
        if name in copied:
            continue
        module = root / name
        if module.is_symlink() or not (module / "package.json").is_file():
            raise ValueError(f"Missing release module: {name}")
        copied.add(name)
        copy(module, out / name)
        # Nested packages are already copied with their parents. Include the
        # hoisted dependencies they resolve from the root as well.
        manifests = [module / "package.json", *module.glob("**/node_modules/*/package.json"),
                     *module.glob("**/node_modules/@*/*/package.json")]
        for manifest in manifests:
            info = json.loads(manifest.read_text())
            for key in ("dependencies", "optionalDependencies", "peerDependencies"):
                for dep in info.get(key, {}):
                    if (root / dep / "package.json").is_file():
                        remaining.append(dep)


def stage(out: Path) -> None:
    releases = Path.home() / ".local/lib/aico/releases"
    version = (releases / ".accepted").read_text().strip()
    if not re.fullmatch("[0-9a-f]{40}", version):
        raise ValueError("No accepted release")
    source = releases / version
    if json.loads((source / ".aico-release.json").read_text())["sha"] != version:
        raise ValueError("Release metadata does not match")
    out.mkdir(mode=0o755)
    repo = out / version
    repo.mkdir()
    (out / "build-id").write_text(version + "\n")
    # Use the standard installer and only the web and terminal units. Never
    # package a HOME, working tree, host database, jobs or deployment identity.
    for path in [
        "LICENSE", "NOTICE", "package.json", ".aico-release.json",
        "scripts/install.sh", "scripts/systemd/aico-web.service",
        "packages/web-server/scripts/aico", "packages/web-server/scripts/lib/aico-web.sh",
        "scripts/systemd/tether@default.service", "packages/cli/scripts/aico",
        "packages/tether/bin/tether", "packages/tether/scripts/install-release.sh",
        "packages/tether/scripts/install-shims.sh", "packages/tether/scripts/shims",
        "packages/tether/scripts/aico-blank-slate", "packages/tether/integrations/pi",
        "packages/web-frontend/out", "packages/tether/deploy/tether@.service",
    ]:
        copy(source / path, repo / path)
    for pattern in ("packages/*/dist", "packages/*/data", "packages/*/package.json"):
        for path in source.glob(pattern):
            copy(path, repo / path.relative_to(source))
    steward = source / "native/host-steward"
    subprocess.run([sys.executable, "-B", str(steward / "aico_cli/bundle.py"), str(steward),
                    str(repo / "packages/tether/scripts/aico-root-watch.py")], check=True)
    runtime_modules(source / "node_modules", repo / "node_modules")
    node = Path(shutil.which("node") or "/usr/bin/node").resolve().parents[1]
    for path in ["bin/node", "LICENSE", "lib/node_modules/npm", "lib/node_modules/@openai/codex"]:
        copy(node / path, out / "node" / path)
    for command in ["npm", "npx", "codex"]:
        target = (node / "bin" / command).resolve().relative_to(node)
        (out / "node/bin" / command).symlink_to(Path("..") / target)
    copy(Path("/usr/bin/cloudflared"), out / "node/bin/cloudflared")
    write_plan(source, out)
    for path in ["start", "check", "takeover"]:
        copy(Path(__file__).parent / path, out / path)
        (out / path).chmod(0o755)
    for path in out.rglob("*"):
        if path.is_symlink() and (path.readlink().is_absolute() or not path.resolve().is_relative_to(out)):
            raise ValueError(f"Non-portable link: {path.relative_to(out)}")
    subprocess.run(["chmod", "-R", "a+rX,go-w", str(out)], check=True)
    print(f"Staged {version} in {out}")


if __name__ == "__main__":
    stage(Path(sys.argv[1]).absolute())
