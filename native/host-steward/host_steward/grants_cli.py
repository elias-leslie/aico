"""CLI for the root grant socket. Credential replies go only into a child environment."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time

from host_steward import collab_release, github_release, worker_release
from host_steward.grants import ONE_SHOTS, PROFILE_GRANTS, call, config

REASON_CHARS = 100


def summary(listed: dict) -> str:
    """What an agent checks before saying a tap awaits the owner; `--json` has the rest."""
    def clock(at: float) -> str:
        return time.strftime("%H:%M", time.localtime(at))

    requests = listed["requests"]
    lines = [(f"{r['grant']} checking the approved request (id {r['id']})" if r["grant"] in ONE_SHOTS
              else f"{r['grant']} open until {clock(r['expires'])} (id {r['id']})")
             for r in requests if r["state"] == "approved"]
    lines += [f"{r['grant']} waiting on the owner's tap: {r.get('reason', '')[:REASON_CHARS]} (id {r['id']})"
              for r in requests if r["state"] == "pending"]
    if not lines:
        lines = ["No access open and no tap waiting."]
        if requests:
            last = requests[-1]
            lines.append(f"Last: {last['grant']} {last['state']}, asked {clock(last['created'])}")
    return "\n".join(lines)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="aico grants")
    sub = parser.add_subparsers(dest="op", required=True)
    request = sub.add_parser("request", help="request timed access")
    request.add_argument("kind")
    request.add_argument("--reason", required=True)
    policy = config()
    profile_limit = policy["kinds"]["owner-chrome"].get("max_minutes", policy["max_minutes"])
    request.add_argument("--minutes", type=int,
                         help=f"owner-chrome and owner-email each require approval (default {policy['default_minutes']}, "
                              f"up to {profile_limit} minutes). Other grants use their own limits.")
    request.add_argument("--requester", default=os.environ.get("AICO_SESSION_ID", "agent"))
    request.add_argument("--wait", action="store_true")
    release = sub.add_parser("release", help="ask the owner to review one waiting production run",
                             usage="aico grants release PROJECT RUN_ID | aico grants release RUN_URL")
    release.add_argument("locator", metavar="PROJECT_OR_RUN_URL")
    release.add_argument("run_id", nargs="?")
    collab = sub.add_parser("collab-release", help="publish one staged, signed collaborator release")
    collab.add_argument("sequence", type=int, help="release number staged in the configured publish folder")
    collab.add_argument("--channel", help="select a named private channel from the signed policy")
    setup = sub.add_parser("setup-collab-release", help="register a private GitHub App for a named release channel")
    setup.add_argument("channel")
    worker = sub.add_parser("worker-release", help="review a staged production version on this Aico hub")
    worker.add_argument("project")
    worker.add_argument("action", choices=["production", "rollback"])
    worker.add_argument("value")
    releases = sub.add_parser("releases", help="list verified GitHub runs waiting on production review")
    releases.add_argument("project", nargs="?")
    status = sub.add_parser("status", aliases=["list"], help="open access and taps waiting")
    status.add_argument("--json", action="store_true", help="every request and logged use")
    revoke = sub.add_parser("revoke", help="end a request or a kind of access now")
    revoke.add_argument("kind")
    sub.add_parser("phones", help="list phone approval fingerprints and device IDs")
    phone = sub.add_parser("revoke-phone", help="remove approval rights for a phone")
    phone.add_argument("phone")
    sub.add_parser("browsers", help="list browser approval key fingerprints")
    browser = sub.add_parser("revoke-browser", help="remove approval rights for a browser security key")
    browser.add_argument("fingerprint")
    active = sub.add_parser("active", help="check and log a use of permission-only access")
    active.add_argument("kind")
    active.add_argument("--json", action="store_true")
    run = sub.add_parser("run", help="hand the credential only to one child command")
    run.add_argument("kind")
    run.add_argument("cmd", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    try:
        if args.op == "setup-collab-release":
            from host_steward.github_app_setup import provision
            provision(config(), args.channel)
            return 0
        if args.op in ("list", "status"):
            out = call({"op": "list"})
            if not args.json:
                print(summary(out))
                return 0
        elif args.op in ("worker-release", "collab-release"):
            if args.op == "collab-release":
                msg = {"op": collab_release.KIND, "sequence": args.sequence}
                if args.channel is not None:
                    msg["channel"] = args.channel
            else:
                msg = {"op": worker_release.KIND, "project": args.project, "action": args.action, "value": args.value}
            out = call(msg, pending=lambda row: print(json.dumps(row), file=sys.stderr, flush=True))
            print(json.dumps(out), flush=True)
            return 0 if out.get("state") == ONE_SHOTS[args.op].RESULT else 3
        elif args.op == "release":
            if args.run_id is None and github_release.RUN_URL.fullmatch(args.locator):
                msg = {"op": github_release.KIND, "url": args.locator}
            elif (args.run_id and args.run_id.isascii() and args.run_id.isdecimal()
                  and not args.run_id.startswith("0") and github_release.SLUG.fullmatch(args.locator)):
                msg = {"op": github_release.KIND, "project": args.locator, "run_id": int(args.run_id)}
            else:
                raise ValueError("use release PROJECT RUN_ID or release RUN_URL")
            out = call(msg, pending=lambda row: print(json.dumps(row), flush=True))
            print(json.dumps(out))
            return 0 if out.get("state") == github_release.RESULT else 3
        elif args.op == "releases":
            out = call({"op": github_release.LIST, **({"project": args.project} if args.project is not None else {})})
        elif args.op == "request":
            out = call({"op": "request", "kind": args.kind, "reason": args.reason,
                        "requester": args.requester, **({"minutes": args.minutes} if args.minutes is not None else {})})
            print(json.dumps(out), flush=True)
            if not args.wait:
                return 0
            rid = out["id"]
            while True:
                out = call({"op": "status", "id": rid})
                if out["state"] != "pending":
                    print(json.dumps(out))
                    return 0 if out["state"] == "approved" else 3
                time.sleep(2)
        elif args.op == "phones":
            out = call({"op": "phone-keys"})
        elif args.op == "revoke-phone":
            out = call({"op": "phone-revoke", "phone": args.phone})
        elif args.op in ("browsers", "revoke-browser"):
            keys = call({"op": "browser-keys"})["keys"]
            if args.op == "browsers":
                out = {"fingerprints": [key["fingerprint"] for key in keys]}
            else:
                matches = [key for key in keys if key["fingerprint"] == args.fingerprint.upper()]
                if len(matches) != 1:
                    raise ValueError("use a unique full fingerprint from aico grants browsers")
                key = matches[0]
                out = call({"op": "browser-revoke", "credential_id": key["credential_id"], "public_key": key["public_key"]})
        elif args.op == "revoke":
            out = call({"op": "revoke", "kind": args.kind, "id": args.kind})
        elif args.op == "active":
            # Metadata-only: never request a credential for an active check.
            listed = call({"op": "list"})
            matching = (g for g in listed["grants"] if g["kind"] == args.kind)
            # A separately approved renewal can overlap the preceding window.
            grant = (max(matching, key=lambda g: g["expires"], default=None) if args.kind in PROFILE_GRANTS
                     else next(matching, None))
            if grant and not policy["kinds"][args.kind]["env"]:
                call({"op": "use", "id": grant["id"]})
            out = {"kind": args.kind, "open": grant is not None, "expires": grant["expires"] if grant else None,
                   "id": grant["id"] if grant else None}
            print(json.dumps(out))
            return 0 if grant else 3
        else:
            cmd = args.cmd[1:] if args.cmd[:1] == ["--"] else args.cmd
            if not cmd or not policy["kinds"].get(args.kind, {}).get("env"):
                raise ValueError("run needs a credential kind and a command; permission-only access uses active")
            out = call({"op": "use", "kind": args.kind})
            env = dict(os.environ)
            env.update({name: out["token"] for name in out["env"]})
            return subprocess.run(cmd, env=env, check=False).returncode
        print(json.dumps(out))
        return 0
    except (OSError, ValueError, KeyError) as error:
        print(f"aico grants: {error}", file=sys.stderr)
        return 3
