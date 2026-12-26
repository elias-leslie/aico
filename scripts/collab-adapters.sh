#!/usr/bin/env bash
# Configure the guest user's default profiles. No agent installation, login or profile import.
# --claude-startup on an owner peer adds only the two context hooks to an installed Claude CLI.
# Check after the binary-only build. Apply after switching the release links.
# Status exits 1 for missing/drifted adapters. Optional CLIs are reported separately.
set -euo pipefail
if [[ $# != 3 || ! $1 =~ ^--(check|apply|status|claude-startup)$ || $2 != --root || $3 != /* || ${HOME:-} != /* ]]; then
  echo 'Usage: bash scripts/collab-adapters.sh --check|--apply|--status|--claude-startup --root ABS_STAGED_AICO_ROOT' >&2
  exit 2
fi
umask 077
exec python3 -I - "$1" "$3" <<'PY'
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

mode, root = sys.argv[1], Path(sys.argv[2])
home = Path.home()
ops = home / ".local/lib/aico/ops"
bin_dir = home / ".local/bin"
release_hook = root / ".home/.local/lib/aico/hook/current/aico-hook"
staged = mode == "--check" and (root / ".home").is_dir()
binary = release_hook if staged else bin_dir / "aico-hook"
path = os.pathsep.join(map(str, [home / ".claude/bin", home / ".codex/bin", home / "bin",
                                bin_dir, os.environ.get("PATH", os.defpath)]))
changes = {}
native = '"$HOME"/.local/bin/aico-hook '
push = home / ".config/git/hooks/pre-push"
push_adapter = b'#!/usr/bin/env bash\nexec bash "$HOME/.local/lib/aico/ops/native/git-outgoing/publication-pre-push" "$@"\n'


def require(ok, message):
    if not ok:
        raise ValueError(message)


def command(name):
    return shutil.which(name, path=path)


def destination(name):
    # Never follow a redirected profile directory or replace a link to a dotfiles repo.
    dest = home / name
    parent = dest.parent
    while parent != home:
        require(not parent.is_symlink() and (not parent.exists() or parent.is_dir()),
                f"conflict at {parent.relative_to(home)}")
        parent = parent.parent
    return dest


def link(name, target):
    dest = destination(name)
    if dest.is_symlink():
        # A standalone install links straight to the source before ops exists.
        source = root / target.relative_to(ops) if ops in changes and ops in target.parents else target
        require(dest.readlink() == target or dest.resolve() == source.resolve(), f"conflict at {name}")
    else:
        require(not dest.exists(), f"conflict at {name}")
        changes[dest] = (None, target)


def read(dest):
    require(not dest.is_symlink(), f"linked config {dest.relative_to(home)}")
    if not dest.exists():
        return None
    require(dest.is_file() and dest.stat().st_nlink == 1, f"conflict at {dest.relative_to(home)}")
    return dest.read_bytes()


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "duplicate keys")
    return obj


def append_hooks(groups, wanted):
    # Append only. Codex keys trust by event, group and handler index. Recognize
    # the unquoted $HOME spelling in existing profiles without editing the entry.
    expected = {(g.get("matcher", ""), g["hooks"][0]["command"]): g for g in wanted}
    commands = {cmd for _, cmd in expected}
    if not isinstance(groups, list):
        raise ValueError
    for group in groups:
        if not isinstance(group.get("hooks"), list):
            raise ValueError
        for handler in group["hooks"]:
            cmd = handler.get("command", "")
            if not isinstance(cmd, str):
                raise ValueError
            for prefix in ("$HOME/.local/bin/aico-hook ", str(bin_dir / "aico-hook") + " "):
                if cmd.startswith(prefix):
                    cmd = native + cmd[len(prefix):]
            if cmd in commands:
                entry = expected.pop((group.get("matcher", ""), cmd), None)
                if not entry or dict(handler, command=cmd) != entry["hooks"][0]:
                    raise ValueError
    groups.extend(expected.values())


def merge(name, template):
    dest = destination(name)
    old = read(dest)
    try:
        obj = {} if old is None else json.loads(old, object_pairs_hook=unique)
        if not isinstance(obj, dict):
            raise ValueError
        if "aico" in template:  # agy's named profiles
            if obj.setdefault("aico", template["aico"]) != template["aico"]:
                raise ValueError
        else:
            hooks = obj.setdefault("hooks", {})
            for event, wanted in template["hooks"].items():
                append_hooks(hooks.setdefault(event, []), wanted)
        if old is None or obj != json.loads(old):
            changes[dest] = (old, (json.dumps(obj, indent=2, allow_nan=False) + "\n").encode())
        return obj
    except (AttributeError, ValueError, TypeError, RecursionError):
        raise ValueError(f"invalid or conflicting hooks in {name}") from None


def write_changes():
    for dest, (old, new) in changes.items():
        destination(dest.relative_to(home))
        dest.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(new, Path):
            dest.symlink_to(new)
            continue
        with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
            file = Path(temp) / "new"
            file.write_bytes(new)
            require(read(dest) == old, f"{dest.relative_to(home)} changed during setup")
            if old is not None:
                file.chmod(dest.stat().st_mode & 0o777)
            elif dest == push:
                file.chmod(0o700)
            file.replace(dest)


def git_config(*args):
    # Do not inherit a checkout's local hook path or a build's Git environment.
    return subprocess.run(["git", "config", *args], cwd="/", capture_output=True,
                          env={"HOME": str(home), "PATH": os.defpath})


def prepare_git():
    # The verifier chains the repository's own pre-push hook. Never displace a
    # custom hook directory or activate other scripts left in the default one.
    source = Path("native/git-outgoing")
    for file in ("publication-pre-push", "secretguard/allowlist.txt", "secretguard/denylist.txt"):
        require((root / source / file).is_file(), "missing Git verifier or policy")
    destination(push.relative_to(home))
    configured = git_config("--path", "--get", "core.hooksPath")
    require(configured.returncode in (0, 1), "could not check Git hooks")
    active = configured.returncode == 0
    if ((active and configured.stdout != os.fsencode(push.parent) + b"\n")
            or (not active and push.parent.exists() and any(p != push for p in push.parent.iterdir()))
            or push.is_symlink() or read(push) not in (None, push_adapter)
            or (not active and any(p.is_symlink() for p in (home / ".gitconfig", home / ".config/git/config")))):
        print("Git hooks preserved. Aico could not install its pre-push verifier.")
        return False
    policy = home / ".config/git/secretguard"
    if policy.is_dir() and not policy.is_symlink():
        require(all((policy / name).is_file() for name in ("denylist.txt", "allowlist.txt")),
                "incomplete local Git policy")
    else:
        link(".config/git/secretguard", ops / source / "secretguard")
    if not push.exists():
        changes[push] = (None, push_adapter)
    else:
        require(os.access(push, os.X_OK), "Git pre-push verifier is not executable")
    return not active


# Portable entries from claude-config/settings.json and codex-config/hooks.json.
# Keep the command spelling understood by session-engine's context probes.
def hooks(provider, *, startup_only=False):
    events = {}
    claude = provider == "claude"
    invoke = native + provider
    suffix = "" if claude else " codex"
    inbox = native + "inbox turn" + suffix

    def add(event, cmd, timeout, matcher=None, **options):
        group = {"hooks": [dict(type="command", command=cmd, timeout=timeout, **options)]}
        if matcher is not None:
            group["matcher"] = matcher
        events.setdefault(event, []).append(group)

    for event in ("SessionStart", "SubagentStart"):
        add(event, invoke, 30)
    if startup_only:
        return {"hooks": events}
    shell = "Bash|mcp__.*(?:github|git).*"
    if claude:
        add("SubagentStop", invoke, 10, "", onFailure="block")
        add("PreToolUse", invoke, 10, shell, onFailure="block")
        add("PreToolUse", invoke, 10, "Write|Edit|MultiEdit|NotebookEdit")
        add("PreToolUse", invoke, 10, "Agent|Task", onFailure="block")
        add("PreToolUse", invoke, 10, "AskUserQuestion")
        add("PostToolUseFailure", invoke, 10, "Bash")
        add("PostToolUseFailure", inbox, 5, "*")
        for event in ("SessionStart", "SubagentStart"):
            add(event, inbox, 5)
        state = 'bash "$HOME"/.claude/hooks/agent-state.sh'
        add("Notification", state, 3, "permission_prompt|elicitation_dialog")
        add("UserPromptSubmit", state, 3)
        # Older portable releases omit the puller. Tether retains pane delivery.
        if (root / "native/host-steward/aico-due.py").is_file():
            due = ('[ "${CLAUDE_CODE_ENTRYPOINT:-cli}" = cli ] && [ -n "${AICO_WIDGET_ID:-}" ] || exit 0; '
                   'exec python3 -I "$HOME"/.local/lib/aico/ops/native/host-steward/aico-due.py')
            for event in ("SessionStart", "UserPromptSubmit", "Stop"):
                add(event, due, 21600, asyncRewake=True, rewakeMessage="Aico:", rewakeSummary="Woken by an Aico notice")
    else:
        add("SubagentStop", invoke, 10)
        add("PreToolUse", invoke, 10, shell + "|Write|Edit|MultiEdit|apply_patch|request_user_input|request_user_input_async")
    add("PostToolUse", invoke, 10, "Bash")
    add("PostToolUse", inbox, 5, "*" if claude else None)
    add("UserPromptSubmit", inbox, 5)
    add("Stop", native + "inbox stop" + suffix, 5)
    return {"hooks": events}


# Same two Tether events as claude-config/hooks/agent-state.sh. Never send prompt text.
state_hook = b'''#!/usr/bin/env bash
id="${AICO_WIDGET_ID:-}"
[[ "$id" =~ ^[0-9a-f]{8}$ ]] || exit 0
sock="${TETHER_SOCKET:-${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/tether/${TETHER_INSTANCE:-default}/control.sock}"
[ -S "$sock" ] || exit 0
body=$(jq -c '{event:.hook_event_name,agent:"claude",notificationType:.notification_type,agentSessionId:.session_id}' 2>/dev/null) || exit 0
curl -qs -m 1 -o /dev/null --unix-socket "$sock" -H 'content-type: application/json' --data "$body" "http://tether/v1/sessions/$id/agent-event" || :
'''


def antigravity():
    # Let native/hook/agy.go supply its own matchers and timeouts, never write
    # directly over another named profile or change the user's file permissions.
    with tempfile.TemporaryDirectory() as tmp:
        result = subprocess.run([binary, "agy-install"], cwd=tmp, env={"HOME": tmp, "PATH": os.defpath},
                                capture_output=True)
        generated = Path(tmp) / ".gemini/config/hooks.json"
        require(result.returncode == 0 and generated.is_file(), "aico-hook agy-install failed")
        profile = json.loads(generated.read_bytes()).get("aico")
        require(isinstance(profile, dict) and profile.get("PreToolUse"), "missing Antigravity guard")
        merge(".gemini/config/hooks.json", {"aico": profile})


def prepare():
    require(root.is_dir() and home.is_dir(), "missing staged root or guest home")
    require(binary.is_file() and os.access(binary, os.X_OK), "missing executable .local/bin/aico-hook")
    current = home / ".local/lib/aico/hook/current"
    if not staged and (root / ".home").is_dir():
        require(binary.resolve() == release_hook.resolve(), "staged aico-hook is not active")
    require(staged or current.resolve() == binary.resolve().parent, "missing matching aico-hook current link")
    for name in ("data/hook.json", "data/guard.json", "pi/aico-hook.ts"):
        require((binary.resolve().parent / name).is_file(), f"missing aico-hook {name}")
    for name in ("packages/cli/scripts/aico", "packages/web-server/scripts/aico"):
        require((root / name).is_file() and os.access(root / name, os.X_OK), f"missing executable {name}")

    if mode == "--claude-startup":
        require(ops.resolve() == root.resolve() and os.access(bin_dir / "aico", os.X_OK),
                "expected the active Aico release and installed CLI")
        config = merge(".claude/settings.json", hooks("claude", startup_only=True))
        require(not config.get("disableAllHooks"), "Claude hooks disabled by local settings")
        return

    # install.sh and the updater own these links. On a standalone guest supply
    # absent links and use their stable paths so versions can switch under us.
    if not staged:
        link(".local/lib/aico/ops", root)
        for name in ("aico", "st"):
            link(".local/bin/" + name, ops / "packages/cli/scripts/aico")
    link("bin/aico", bin_dir / "aico")  # compatibility with earlier guest hooks
    pi = ".pi/agent/extensions/"
    link(pi + "aico-hook.ts", current / "pi/aico-hook.ts")
    for file in ("aico-due.ts", "model-guard.ts"):
        source = "packages/tether/integrations/pi/" + file
        require((root / source).is_file(), f"missing {source}")
        link(pi + file, ops / source)

    state = destination(".claude/hooks/agent-state.sh")
    old = read(state)
    if old is None:
        changes[state] = (None, state_hook)
    else:
        require(old == state_hook, "conflict at .claude/hooks/agent-state.sh")
    claude = merge(".claude/settings.json", hooks("claude"))
    if claude.get("disableAllHooks"):
        print("claude hooks disabled by local settings")
    merge(".codex/hooks.json", hooks("codex"))
    antigravity()


def codex_trust():
    # The native helper trusts *every* handler from hooks.json. Never use its
    # write mode on a mixed profile, or redirect it through inherited CODEX_HOME.
    config = home / ".codex/config.toml"
    if mode in ("--apply", "--status") and command("codex") and not config.is_symlink():
        # Existing trust slots may be disabled or reserved for other commands.
        # Check those without pruning or rewriting them.
        args = ["--check"] if mode == "--status" or config.exists() else []
        file = destination(".codex/hooks.json")
        if json.loads(read(file) or b"{}", object_pairs_hook=unique) == hooks("codex"):
            result = subprocess.run([binary, "codex-trust", *args, "--cwd", home], cwd=home,
                                    capture_output=True, env={"HOME": str(home),
                                    "CODEX_HOME": str(config.parent), "PATH": path})
            if result.returncode == 0 and b" trusted " in result.stdout:
                print("codex Aico hooks trusted")
                return
    print("codex trust unverified (review Aico entries in /hooks)")


if mode == "--claude-startup" and not command("claude"):
    print("No Claude CLI installed. Startup settings unchanged.")
    sys.exit(0)

for cli in ("claude", "codex", "pi", "agy", "tether", "gitleaks"):
    print(cli, "CLI found" if command(cli) else "CLI missing")
print("aico-agent uses the native guard directly")
if not (root / "native/host-steward/aico-due.py").is_file():
    print("Claude async wake helper missing (Tether can still deliver messages)")
try:
    prepare()
    if mode == "--claude-startup":
        write_changes()
        print("Claude startup hooks configured")
        sys.exit(0)
    activate_git = prepare_git()
    if mode == "--apply":
        write_changes()
        if activate_git:
            require(git_config("--global", "--add", "core.hooksPath", str(push.parent)).returncode == 0,
                    "could not activate the Git pre-push verifier")
    elif activate_git:
        print("Git pre-push verifier needs activation")
    for dest in changes:
        print({"--check": "would configure", "--apply": "configured", "--status": "missing or outdated"}[mode],
              dest.relative_to(home))
    if not changes or mode == "--apply":
        print("ST, aico-hook and agent hook files configured")
    codex_trust()
    if mode == "--status" and (changes or activate_git):
        sys.exit(1)
except ValueError as exc:
    sys.exit(f"collab-adapters: {exc}")
except (OSError, RuntimeError):
    sys.exit("collab-adapters: could not access adapter files")
PY
