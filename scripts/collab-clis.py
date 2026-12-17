"""Optional CLI setup for the existing Ubuntu collaboration guest. Preview by default."""
import argparse
import http.client
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
from pathlib import Path

PACKAGES = json.loads(Path(__file__).with_name("collab-toolkit.json").read_bytes())["guestClis"]


class Problem(Exception):
    pass


def roster(port):
    # Include disabled rows. A missing launcher and a disabled one are different.
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        connection.request("GET", "/api/agent-tools?availability=1")
        response = connection.getresponse()
        if response.status != 200:
            raise Problem("Aico could not report its tools.")
        rows = json.load(response)
        if not isinstance(rows, list) or not all(isinstance(r, dict) and
                isinstance(r.get("slug"), str) for r in rows):
            raise Problem("Aico returned an unexpected tool list.")
        return {r["slug"]: r for r in rows}
    finally:
        connection.close()


def run(command, work, env, label):
    result = subprocess.run(command, cwd=work, env=env, stdin=subprocess.DEVNULL,
                            capture_output=True, check=False)
    if result.returncode:
        raise Problem(f"{label} failed (exit {result.returncode}).")
    return result.stdout.decode(errors="replace").strip()


def setup(home, apply, port, selected):
    if not selected or not set(selected).issubset(PACKAGES):
        raise Problem("Select at least one supported tool.")
    packages = {k: v for k, v in PACKAGES.items() if k in selected}
    # Same order as the guest's tether@default.service. Preserve shell-only tools too.
    prefix = home / ".local"
    path = ":".join(str(home / part) for part in
                    (".claude/bin", ".codex/bin", "bin", ".local/bin", ".cargo/bin"))
    path += ":/usr/local/bin:/usr/bin:/bin"
    before = roster(port)
    missing = []
    for slug, spec in packages.items():
        found = shutil.which(slug, path=path)
        if found:
            print("Keep existing", slug)
            continue
        package = prefix / "lib/node_modules" / spec.rsplit("@", 1)[0]
        if (shutil.which(slug) or os.path.lexists(prefix / "bin" / slug) or
                os.path.lexists(package) or before.get(slug, {}).get("launchable")):
            raise Problem(f"Existing {slug} installation outside the expected path or incomplete. Preserved.")
        print("Install" if apply else "Would install", spec)
        missing.append(spec)

    add_gemini = "gemini" in selected and "gemini" not in before and not any(
        "gemini" in (row.get("aliases") or []) for row in before.values())
    if add_gemini:
        print("Add Gemini CLI to Tether." if apply else "Would add Gemini CLI to Tether.")
    if not apply:
        print("Preview only. No software or settings changed.")
        return True

    with tempfile.TemporaryDirectory(dir="/tmp") as work:
        # The package manager and version probes get a blank home, no credentials
        # or shell configuration, and no project files in their working directory.
        env = {"HOME": work, "PATH": path, "LANG": "C.UTF-8"}
        if missing:
            version = run(["node", "--version"], work, env, "Node version")
            parts = re.fullmatch(r"v(\d+)\.(\d+)\.\d+", version)
            if not parts or tuple(map(int, parts.groups())) < (22, 19):
                raise Problem("Installations require Node 22.19 or later in the guest.")
            run(["npm", "install", "--global", "--prefix", str(prefix),
                 "--registry=https://registry.npmjs.org/", "--ignore-scripts",
                 "--no-audit", "--no-fund", "--globalconfig", work + "/global.npmrc",
                 "--userconfig", work + "/user.npmrc", *missing], work, env, "npm install")
        for slug, spec in packages.items():
            binary = shutil.which(slug, path=path)
            if not binary:
                raise Problem(f"{slug} is missing from the Tether service path.")
            output = run([binary, "--version"], work, env, slug + " version")
            version = re.search(r"\b(?:v)?(\d+\.\d+\.\d+)\b", output)
            if not version or (spec in missing and version[1] != spec.rsplit("@", 1)[1]):
                raise Problem(f"Could not verify {slug} version.")
            print(slug, version[1])
        if add_gemini:
            run([prefix / "bin/tether", "tools", "add", "gemini", "Gemini CLI", "--", "gemini"],
                work, dict(env, HOME=str(home), XDG_RUNTIME_DIR=f"/run/user/{os.getuid()}"),
                "Tether Gemini registration")

    after = roster(port)
    if {s for s in before if before[s].get("is_default")} != {
            s for s in after if after[s].get("is_default")}:
        raise Problem("The default launcher changed during setup. Check Aico.")
    complete = True
    for slug in packages:
        row = after.get(slug)
        if not row:
            status = "launcher missing"
        elif row.get("enabled") is not True:
            status = "disabled, left unchanged"
        elif row.get("launchable") is not True:
            status = "launchability unverified"
        elif not row.get("argv") or row["argv"][0] not in (slug, shutil.which(slug, path=path)):
            status = "custom launcher, left unchanged"
        else:
            status = "ready"
        print("Aico", slug, status)
        complete &= status == "ready"
    return complete


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="preview only (default)")
    mode.add_argument("--install", action="store_true", help="install missing CLIs and verify them")
    parser.add_argument("--only", nargs="+", choices=tuple(PACKAGES), default=list(PACKAGES))
    parser.add_argument("--guest", required=True, help="expected collaboration VM name")
    args = parser.parse_args()
    name = args.guest
    if (sys.platform != "linux" or os.geteuid() == 0 or
            not re.fullmatch(r"collab-[a-z0-9][a-z0-9-]{0,24}", name) or
            socket.gethostname().split(".")[0] not in (name, "lima-" + name)):
        raise Problem("Run as the regular user on the selected collaboration VM.")
    os.umask(0o077)
    identity = Path.home() / ".config/aico/identity.json"
    port = json.loads(identity.read_bytes()).get("runtime", {}).get("backend_port")
    if type(port) is not int or not 0 < port < 65536:
        raise Problem("Check the Aico port in the guest identity.")
    return 0 if setup(Path.home(), args.install, port, args.only) else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Problem as problem:
        sys.exit(str(problem))
    except (OSError, http.client.HTTPException, ValueError):
        sys.exit("Check local Aico, Tether, Node and npm in the running Ubuntu VM.")
