#!/usr/bin/env python3
"""Preview or apply a signed maintenance connection on an existing Ubuntu guest."""

import argparse
import base64
import fcntl
import hashlib
import json
import os
import re
import socket
import stat
import subprocess
import sys
import tempfile
from contextlib import ExitStack
from copy import deepcopy
from pathlib import Path

FORMAT = "aico-maintenance-profile-v1"
ED25519 = bytes.fromhex("302a300506032b6570032100")
GUEST = r"collab-[a-z0-9][a-z0-9-]{0,24}"
LABEL = r"[a-z0-9][a-z0-9._-]{0,79}"
DNS_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
AUDIENCE = r"[a-f0-9]{64}"


class Problem(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Problem(message)


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def fields(value, names, error):
    require(isinstance(value, dict) and value.keys() == set(names.split()), error)
    return value


def parse(raw):
    def unique(pairs):
        values = dict(pairs)
        require(len(values) == len(pairs), "JSON settings contain duplicate fields.")
        return values

    def invalid(_value):
        raise Problem("JSON settings contain an invalid number.")

    value = json.loads(raw, object_pairs_hook=unique, parse_constant=invalid)
    require(isinstance(value, dict), "Expected JSON settings to be an object.")
    return value


def public_key(value):
    require(matches(r"[A-Za-z0-9+/]{59}=", value), "Expected a pinned Ed25519 public key.")
    raw = base64.b64decode(value, validate=True)
    require(len(raw) == len(ED25519) + 32 and raw.startswith(ED25519)
            and base64.b64encode(raw).decode() == value, "Expected a pinned Ed25519 public key.")
    return raw


def verified_profile(raw, keys, expected_guest):
    envelope = fields(parse(raw), "payload signature", "Invalid signed profile envelope.")
    payload, signature = envelope["payload"], envelope["signature"]
    require(isinstance(payload, str) and matches(r"[A-Za-z0-9+/]{86}==", signature),
            "Invalid signed profile envelope.")
    signature_bytes = base64.b64decode(signature, validate=True)
    require(base64.b64encode(signature_bytes).decode() == signature, "Invalid profile signature.")
    require(isinstance(keys, list) and 1 <= len(keys) <= 4, "Check the release signing pins.")
    pins = [public_key(key) for key in keys]
    require(len(pins) == len(set(pins)), "Check the release signing pins.")
    with tempfile.TemporaryDirectory() as work:
        temp = Path(work)
        (temp / "message").write_bytes((FORMAT + "\n" + payload).encode())
        (temp / "signature").write_bytes(signature_bytes)
        for pin in pins:
            (temp / "public.der").write_bytes(pin)
            result = subprocess.run(
                ["/usr/bin/openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-keyform", "DER",
                 "-inkey", "public.der", "-in", "message", "-sigfile", "signature"],
                cwd=work, env={"PATH": "/usr/bin:/bin", "LANG": "C"}, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
            )
            if result.returncode == 0:
                break
        else:
            raise Problem("The profile is not signed by a pinned release key.")

    value = fields(parse(payload), "format browser manager", "Invalid maintenance profile.")
    require(value["format"] == FORMAT, "Unknown maintenance profile format.")
    browser = fields(value["browser"], "host teamDomain audience", "Invalid browser connection.")
    manager = fields(value["manager"], "guest hub project email publicKey audience",
                     "Invalid manager connection.")
    host, team, audience = browser["host"], browser["teamDomain"], browser["audience"]
    require(isinstance(host, str) and len(host) <= 253 and host.startswith(expected_guest + ".")
            and all(matches(DNS_LABEL, part) for part in host.split("."))
            and matches(DNS_LABEL + r"\.cloudflareaccess\.com", team)
            and matches(AUDIENCE, audience), "Invalid protected browser connection for this guest.")
    require(manager["guest"] == expected_guest and matches(LABEL, manager["hub"])
            and matches(LABEL, manager["project"])
            and matches(r"[!-~]{1,64}@[A-Za-z0-9.-]{1,189}", manager["email"])
            and manager["email"].count("@") == 1 and matches(AUDIENCE, manager["audience"])
            and manager["audience"] != audience, "Invalid manager connection for this guest.")
    public_key(manager["publicKey"])
    return browser, manager


def directory(path, optional=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        if optional:
            return False
        raise
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o002,
            "Use regular configuration directories owned by this user.")
    return True


def snapshot(path, *, private=False, optional=False):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if optional:
            return None
        raise
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        mode = stat.S_IMODE(info.st_mode)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
                and not mode & (0o077 if private else 0o022), "Check the ownership and mode of the settings file.")
        return stream.read(), mode


def section(value, key):
    if value.get(key) is None:
        value[key] = {}
    require(isinstance(value[key], dict), "Check the existing browser identity settings.")
    return value[key]


def merge_identity(identity, browser, manager):
    merged = deepcopy(identity)
    hosts = section(merged, "hosts")
    access = section(merged, "access")
    audiences = section(access, "audiences")
    host = browser["host"]
    other_hosts = [name for name in audiences if name.lower() != host]
    require(not other_hosts or access.get("team_domain") == browser["teamDomain"],
            "Changing the Access team would affect another configured browser audience.")
    require(all(audiences[name] != manager["audience"] for name in other_hosts),
            "Maintenance and browser Access applications need distinct audiences.")
    matching = [name for name in audiences if name.lower() == host]
    require(len(matching) <= 1, "Check the duplicate browser host in the Access settings.")
    audiences[matching[0] if matching else host] = browser["audience"]
    hosts["browser_frontend"] = host
    access["team_domain"] = browser["teamDomain"]
    return merged


def encoded(data):
    return (json.dumps(data, indent=2, ensure_ascii=False, allow_nan=False) + "\n").encode()


def stage(path, body, mode):
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".maintenance-")
    temporary = Path(name)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(body)
            stream.flush()
            os.fchmod(stream.fileno(), mode)
            os.fsync(stream.fileno())
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise
    return temporary


def install(changes):
    # Stage both replacements and any needed originals before replacing either file.
    preserved = set()

    def discard_original(path):
        if path not in preserved:
            path.unlink(missing_ok=True)

    with ExitStack() as cleanup:
        staged = []
        for path, private, previous, body in changes:
            mode = previous[1] if previous is not None else 0o600
            candidate = stage(path, body, mode)
            cleanup.callback(candidate.unlink, missing_ok=True)
            original = None
            if previous is not None:
                original = stage(path, *previous)
                cleanup.callback(discard_original, original)
            staged.append((path, private, previous, candidate, original, (body, mode)))
        try:
            for path, private, previous, candidate, _, _ in staged:
                require(snapshot(path, private=private, optional=True) == previous,
                        "Settings changed during enrollment. Review and retry.")
                os.replace(candidate, path)
        except (OSError, Problem, KeyboardInterrupt):
            for path, private, _, candidate, original, replacement in reversed(staged):
                if candidate.exists():
                    continue
                try:
                    require(snapshot(path, private=private, optional=True) == replacement,
                            "The file changed during enrollment.")
                    if original is None:
                        path.unlink()
                    else:
                        os.replace(original, path)
                except (OSError, Problem):
                    if original is not None:
                        preserved.add(original)
                        raise Problem(f"Could not restore {path.name}. Its prior contents are saved at {original}.") from None
                    raise Problem(f"Could not remove the incomplete {path.name} settings.") from None
            raise


def enroll(home, name, profile, apply):
    config = home / ".config"
    directory(config)
    config /= "aico"
    directory(config)
    fd = os.open(config, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX if apply else fcntl.LOCK_SH)
        release = snapshot(config / "collab-release.json", private=True, optional=True)
        if release is None:
            raise Problem("The guest has no enrolled release signing pins.")
        browser, manager = verified_profile(profile, parse(release[0]).get("keys"), name)
        identity_path = config / "identity.json"
        old_identity = snapshot(identity_path, optional=True)
        if old_identity is None:
            raise Problem("The guest has no Aico identity.")
        identity = parse(old_identity[0])
        updated = merge_identity(identity, browser, manager)
        manager_path = config / "maintenance/manager.json"
        has_manager_dir = directory(manager_path.parent, optional=True)
        old_manager = snapshot(manager_path, private=True, optional=True)
        changes = []
        if updated != identity:
            changes.append((identity_path, False, old_identity, encoded(updated)))
        if old_manager is None or parse(old_manager[0]) != manager:
            changes.append((manager_path, True, old_manager, encoded(manager)))
        fingerprint = hashlib.sha256(public_key(manager["publicKey"])).hexdigest()
        print(f"Connection for {name}\nProtected browser at https://{browser['host']}\n"
              f"{manager['email']} on {manager['hub']} for {manager['project']}\n"
              f"Manager key SHA-256 {fingerprint}")
        if not changes:
            print("The connection already matches this profile.")
            return
        state = snapshot(home / ".local/state/aico/maintenance.json", private=True, optional=True)
        require(state is None or parse(state[0]).get("mode") == "off",
                "Turn off the existing maintenance grant in guest Aico before changing its connection.")
        if not apply:
            print("Preview only. Use --apply to save the browser and manager settings.")
            return
        if not has_manager_dir:
            manager_path.parent.mkdir(mode=0o700)
        try:
            install(changes)
        except (OSError, Problem, KeyboardInterrupt):
            if not has_manager_dir:
                try:
                    manager_path.parent.rmdir()
                except OSError:
                    pass
            raise
        print("Saved. Aico loads these settings the next time its web service starts.")
    finally:
        os.close(fd)


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--guest", required=True, help="expected collaboration VM name")
    args.add_argument("--profile", type=Path, required=True, help="owner-signed public connection profile")
    args.add_argument("--apply", action="store_true", help="save the profile on this guest")
    options = args.parse_args()
    name = options.guest
    require(sys.platform == "linux" and os.geteuid() != 0 and matches(GUEST, name)
            and socket.gethostname().split(".")[0] in (name, "lima-" + name),
            "Run as the regular user on the named Linux collaboration guest.")
    enroll(Path.home(), name, options.profile.read_bytes(), options.apply)


if __name__ == "__main__":
    try:
        main()
    except Problem as error:
        print(error, file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError):
        print("Could not read, verify or save the guest settings. Check the profile and local files.", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit("Maintenance enrollment interrupted.")
