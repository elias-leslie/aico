"""Optional real restic + rclone HTTPS rehearsal on a private loopback fixture.

st tools run --class heavy --label 'Project receiver restore drill' -- python3 -B packages/ops/scripts/test_project_receiver_drill.py
"""
from __future__ import annotations

import base64
import http.client
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import threading
from collections import deque
from contextlib import contextmanager
from pathlib import Path

SCRIPT = Path(__file__).resolve().with_name("project_protection.py")


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def command(*args, env, data=None):
    result = subprocess.run(args, env=env, cwd=env["HOME"], input=data or b"",
                            capture_output=True, check=False)
    check(result.returncode == 0, f"Fixture setup failed in {Path(args[0]).name}.")
    return result.stdout


@contextmanager
def receiver(store, certificate, tls_key, accounts, env):
    args = ["rclone", "serve", "restic", store, "--config", os.devnull, "--addr", "127.0.0.1:0",
            "--cert", certificate, "--key", tls_key, "--htpasswd", accounts, "--append-only",
            "--private-repos", "-v"]
    with subprocess.Popen(args, cwd=store, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.PIPE) as server:
        drain = None
        try:
            # Parse only the loopback port. Suppress all rclone access details.
            assert server.stderr is not None
            for line in server.stderr:
                match = re.search(rb"https://127\.0\.0\.1:(\d+)", line)
                if match:
                    break
            else:
                raise AssertionError("Receiver did not advertise a loopback TLS address.")
            drain = threading.Thread(target=deque, args=(server.stderr, 0), daemon=True)
            drain.start()
            yield int(match[1])
        finally:
            if server.poll() is None:
                server.terminate()
            server.wait()
            if drain is not None:
                drain.join()


def drill(root):
    original, rescue, store = (root / name for name in ("office", "recovery", "receiver"))
    for folder in (original, rescue, store):
        folder.mkdir(mode=0o700)
    env = {"HOME": str(original), "PATH": os.environ["PATH"], "TMPDIR": str(root)}
    certificate, tls_key, accounts = rescue / "fixture.crt", root / "tls.key", root / "access"
    command("openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
            "-nodes", "-keyout", tls_key, "-out", certificate, "-days", "1", "-subj", "/CN=fixture",
            "-addext", "subjectAltName=IP:127.0.0.1", env=env)
    context = ssl.create_default_context(cafile=str(certificate))
    project, other = "/first/fixture/guest/", "/second/other/desktop/"
    users = {name: os.urandom(32).hex() for name in ("first", "second")}
    with accounts.open("xb") as target:
        for name, value in users.items():
            # Fixture-only credentials go to openssl over stdin, never arguments.
            hashed = command("openssl", "passwd", "-apr1", "-stdin", env=env, data=value.encode() + b"\n")
            target.write(name.encode() + b":" + hashed)
    auth = rescue / "auth.json"
    auth.write_text(json.dumps({"username": "first", "password": users["first"]}))
    local, replica = original / "local.key", rescue / "replica.key"
    for path in (local, replica):
        path.write_text(os.urandom(32).hex())
    command("restic", "-r", store / project.lstrip("/"), "init",
            env={**env, "RESTIC_PASSWORD_FILE": str(replica)})
    # Give the second account a known object to distinguish refusal from a missing resource.
    sibling = store / other.lstrip("/")
    sibling.mkdir(parents=True)
    (sibling / "config").write_bytes(os.urandom(32))
    source = original / "fixture"
    source.mkdir()
    contents = os.urandom(32).hex().encode()
    (source / "proof").write_bytes(contents)
    forbidden = [contents, local.read_bytes(), replica.read_bytes(), os.fsencode(root),
                 *(secret.encode() for secret in users.values())]

    def cli(action, *args):
        result = subprocess.run([sys.executable, "-B", SCRIPT, "--project", "fixture", action, *args],
                                cwd=env["HOME"], env=env, check=False, capture_output=True,
                                stdin=subprocess.DEVNULL)
        output = result.stdout + result.stderr
        check(not any(marker in output for marker in forbidden), "Private fixture data in command output.")
        check(result.returncode == 0 and not result.stderr, f"Protection command failed during {action}.")
        return json.loads(result.stdout)

    with receiver(store, certificate, tls_key, accounts, env) as port:
        def request(method, path, account=None, body=None):
            headers = {}
            if account:
                login = (account + ":" + users[account]).encode()
                headers["Authorization"] = "Basic " + base64.b64encode(login).decode()
            client = http.client.HTTPSConnection("127.0.0.1", port, context=context)
            try:
                client.request(method, path, headers=headers, body=body)
                response = client.getresponse()
                return response.status, response.read()
            finally:
                client.close()

        check(request("GET", project + "config")[0] == 401, "Unauthenticated repository access.")
        check(request("GET", project + "config", "first")[0] == 200, "Writer could not read its repository.")
        check(request("GET", other + "config", "second")[0] == 200, "Second project control missing.")
        check(request("GET", other + "config", "first")[0] in (401, 403, 404), "Cross-project read allowed.")
        check(request("GET", project + "config", "second")[0] in (401, 403, 404), "Reverse cross-project read allowed.")
        another_snapshot = other + "snapshots/" + "a" * 64
        check(request("POST", another_snapshot, "first", os.urandom(32))[0] in (401, 403, 404),
              "Cross-project write allowed.")
        check(not (sibling / "snapshots" / ("a" * 64)).exists(), "Cross-project write changed storage.")
        location = f"rest:https://127.0.0.1:{port}{project}"
        read = command("restic", "snapshots", "--no-cache", "--json", "--no-lock", env={
            **env, "RESTIC_REPOSITORY": location, "RESTIC_CACERT": str(certificate),
            "RESTIC_PASSWORD_FILE": str(replica), "RESTIC_REST_USERNAME": "first",
            "RESTIC_REST_PASSWORD": users["first"],
        })
        check(json.loads(read) == [], "Receiver started with unrelated snapshots.")
        print("PASS authenticated TLS, anonymous and cross-project denial", flush=True)

        policy = rescue / "policy.json"
        policy.write_text(json.dumps({
            "schema": 1, "project": "fixture", "device": "guest",
            "root": str(source), "include": ["proof"], "required": ["proof"],
            "passwordFile": str(local),
            "replica": {"repository": location, "passwordFile": str(replica),
                        "authFile": str(auth), "caFile": str(certificate)},
        }))
        check(cli("enroll", "--file", policy)["enrolled"], "Missing enrollment receipt.")
        run = cli("run")
        check(run["verifiedAt"] and run["pending"] == 0 and run["verifiedTarget"] == "replica",
              "Remote copy was not verified.")
        check(run["state"] == "replicated" and run["replicaAt"] and not run["uploadedAt"],
              "A verified loopback copy should only be called replicated.")
        points = cli("list", "--target", "replica")
        check(len(points) == 1, "Expected one project snapshot.")
        snapshot = project + "snapshots/" + points[0]["id"]
        original_snapshot = request("GET", snapshot, "first")
        check(original_snapshot[0] == 200 and original_snapshot[1], "Missing encrypted snapshot.")
        check(request("POST", snapshot, "first", os.urandom(32))[0] in (403, 405, 409),
              "Snapshot overwrite was not refused.")
        check(request("DELETE", snapshot, "first")[0] in (403, 405), "Snapshot deletion was not refused.")
        check(request("GET", snapshot, "first") == original_snapshot, "Existing snapshot changed.")
        print("PASS enrollment, transfer, verified replay, overwrite and deletion denial", flush=True)

        original.rename(root / "unreachable")
        env["HOME"] = str(rescue)
        check(not source.exists() and not local.exists(), "Office was not isolated.")
        dest = rescue / "restored"
        args = ("latest", "--target", "replica", "--file", policy)
        check(cli("verify", *args)["sha256"] == run["snapshot"], "Independent verification differs.")
        restored = cli("restore", *args, "--to", dest)
        check(restored["sha256"] == run["snapshot"] and (dest / "proof").read_bytes() == contents,
              "Restored content differs from original.")
        print("PASS clean HOME restore without the office, primary key, cache or service", flush=True)


if __name__ == "__main__":
    if not all(shutil.which(tool) for tool in ("openssl", "restic", "rclone")):
        print("SKIP TLS drill requires openssl, restic and rclone")
        sys.exit(0)
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        drill(Path(tmp))
