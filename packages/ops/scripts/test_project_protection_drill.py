"""Optional standalone exercise with real restic, two temporary disk stores and no Aico service.

st tools run --class heavy --label 'Offline project restore drill' -- python3 -B packages/ops/scripts/test_project_protection_drill.py
"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing
from pathlib import Path

SCRIPT = Path(__file__).resolve().with_name("project_protection.py")


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def drill(root):
    original = root / "office"
    rescue = root / "clean"
    repository = root / "replica"
    project = original / "example"
    data = project / "data"
    data.mkdir(parents=True, mode=0o700)
    rescue.mkdir(mode=0o700)
    owner_key = original / "local.key"
    replica_key = rescue / "independent.key"
    names = (owner_key, replica_key)
    for path in names:
        path.write_text(os.urandom(32).hex())
    marker = os.urandom(32).hex().encode()
    forbidden = [marker, os.fsencode(root), *(p.read_bytes() for p in names)]
    config = {
        "schema": 1, "project": "fixture", "device": "guest",
        "root": str(project), "include": ["data"], "required": ["data/pilot.db", "data/revision"],
        "passwordFile": str(owner_key),
        "replica": {"repository": str(repository), "passwordFile": str(replica_key)},
    }
    policy = rescue / "policy.json"
    policy.write_text(json.dumps(config))
    env = {"HOME": str(original), "PATH": os.environ["PATH"], "TMPDIR": str(root)}

    def cli(action, *options, fail=False):
        result = subprocess.run([sys.executable, "-B", SCRIPT, "--project", "fixture", action, *options],
                                env=env, cwd=env["HOME"], stdin=subprocess.DEVNULL,
                                capture_output=True, check=False)
        output = result.stdout + result.stderr
        check(not any(value in output for value in forbidden), "Private fixture data in command output.")
        check(b"Traceback" not in output, f"Unexpected exception in {action}.")
        if fail:
            check(result.returncode != 0 and not result.stdout, f"{action} reported a false success.")
            return None
        check(result.returncode == 0 and not result.stderr, f"{action} failed during offline drill.")
        return json.loads(result.stdout)

    # Only initialize the destination. Enrollment must initialize the local store.
    subprocess.run(["restic", "-r", repository, "init"], check=True, capture_output=True,
                   stdin=subprocess.DEVNULL, env={**env, "RESTIC_PASSWORD_FILE": str(replica_key)})
    (data / "revision").write_bytes(marker + b"1")
    (data / "credentials.json").write_bytes(marker)
    with closing(sqlite3.connect(data / "pilot.db")) as db:
        db.executescript("PRAGMA journal_mode=WAL; CREATE TABLE pilot(id); INSERT INTO pilot VALUES(1);")
        check(cli("enroll", "--file", policy)["enrolled"], "Enrollment missing.")
        first = cli("run")
        check(first["verifiedAt"] and first["pending"] == 0, "Initial copy not verified.")
        check(first["state"] == "local" and first["uploadedAt"] is None, "Disk copy reported off-site.")
        check(cli("run")["localId"] == first["localId"], "Unchanged files created another generation.")
        print("PASS enrollment, encrypted disk replica, verified replay and unchanged input", flush=True)

        offline = root / "unavailable"
        repository.rename(offline)
        (data / "revision").write_bytes(marker + b"2")
        db.execute("UPDATE pilot SET id = 2")
        db.commit()
        cli("run", fail=True)
        pending = cli("status")
        check(pending["pending"] == 1 and pending["localId"] != first["localId"], "Lost local change.")
        check(pending["state"] != "protected" and pending["uploadedAt"] is None
              and pending["replicaAt"] == first["replicaAt"], "False delivery during outage.")
        check(pending.get("oldestPendingAt") == pending["capturedAt"], "Oldest pending change missing.")
        offline.rename(repository)
        # A good queued copy is still delivered when the next capture cannot run.
        hidden = original / "missing"
        data.rename(hidden)
        cli("run", fail=True)
        interrupted = cli("status")
        check(interrupted["state"] == "failed" and interrupted["pending"] == 0
              and interrupted["replicaAt"] > first["replicaAt"], "Missing input lost a valid queued copy.")
        hidden.rename(data)
        latest = cli("run")
        check(latest["pending"] == 0 and not latest["oldestPendingAt"]
              and latest["localId"] == pending["localId"], "Reconnect did not drain the queue.")
        check(latest["state"] == "local" and latest["uploadedAt"] is None, "False off-site receipt.")
        print("PASS pending edits, unavailable replica and reconnect", flush=True)

    # Simulate loss of the office including all local copies, keys, profile and restic cache.
    original.rename(root / "unreachable")
    env["HOME"] = str(rescue)
    check(not project.exists() and not owner_key.exists(), "Office data still present.")
    options = ("--target", "replica", "--file", policy)
    preview = cli("retention", *options)
    check(preview["preview"] and len(preview["points"]) == 2, "Retention preview was incomplete.")
    points = cli("list", *options)
    check(len(points) == 2, "Expected two recovery points after reconnect.")
    check(cli("verify", "latest", *options)["sha256"] == latest["snapshot"], "Independent replay differs.")
    for number, selected, receipt in [(1, points[0]["id"], first), (2, "latest", latest)]:
        folder = rescue / f"restored-{number}"
        recovered = cli("restore", selected, *options, "--to", folder)
        check(recovered["sha256"] == receipt["snapshot"], "Wrong manifest for restored generation.")
        check(not (folder / "data/credentials.json").exists(), "Excluded file restored.")
        with closing(sqlite3.connect((folder / "data/pilot.db").as_uri() + "?mode=ro", uri=True)) as db:
            check(db.execute("SELECT id FROM pilot").fetchall() == [(number,)], "Wrong database generation.")
        revision = folder / "data/revision"
        check(revision.read_bytes() == marker + str(number).encode(), "Wrong generation of matching file.")
    print("PASS independent restore of older and latest files with committed database rows", flush=True)

    wrong = rescue / "wrong.key"
    wrong.write_text(os.urandom(32).hex())
    forbidden.append(wrong.read_bytes())
    untrusted = rescue / "wrong.json"
    config["replica"]["passwordFile"] = str(wrong)
    untrusted.write_text(json.dumps(config))
    cli("verify", "latest", "--target", "replica", "--file", untrusted, fail=True)
    destination = rescue / "restored-1"
    cli("restore", "latest", *options, "--to", destination, fail=True)
    check((destination / "data/revision").read_bytes() == marker + b"1", "Old restore overwritten.")
    # Corrupt the disposable replica only after both verified generations are restored.
    packs = list((repository / "data").glob("*/*"))
    check(packs, "Replica contained no encrypted packs.")
    for pack in packs:
        pack.chmod(0o600)
        pack.write_bytes(bytes(1))
    env["XDG_CACHE_HOME"] = str(rescue / "empty-cache")
    cli("verify", "latest", *options, fail=True)
    target = rescue / "damaged"
    cli("restore", "latest", *options, "--to", target, fail=True)
    check(not target.exists(), "A damaged generation was published.")
    print("PASS wrong key refused, existing restore preserved, corrupt storage refused, no private output", flush=True)


if __name__ == "__main__":
    if not shutil.which("restic"):
        print("SKIP offline project drill requires restic")
        sys.exit(0)
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        drill(Path(tmp))
