"""Grant requests, FIDO assertions, expiration, use logging and safe test access."""

import hashlib
import json
import os
import pwd
import struct
import threading
import urllib.error
from contextlib import nullcontext

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

from host_steward import grants, grants_cli, webauthn


@pytest.fixture
def resolved():
    return []


@pytest.fixture
def service(tmp_path, resolved):
    cfg = grants.config()
    cfg.update(state_dir=str(tmp_path), credentials_file=str(tmp_path / "credential.json"),
               site_file=str(tmp_path / "site.json"), owner=pwd.getpwuid(os.getuid()).pw_name)
    (tmp_path / "site.json").write_text(json.dumps({"approve_host": "approve.example.test"}))
    key = ec.generate_private_key(ec.SECP256R1())
    point = key.public_key().public_numbers()
    cred = {"credential_id": "fixture", "public_key": {
        "x": webauthn.b64url(point.x.to_bytes(32, "big")), "y": webauthn.b64url(point.y.to_bytes(32, "big"))}, "sign_count": 0}
    (tmp_path / "credential.json").write_text(json.dumps({"credentials": [cred]}))
    clock = [1800000000.0]
    notices, rows = [], []
    svc = grants.Grants(cfg, now=lambda: clock[0], notify=lambda _, r: notices.append(r.copy()) or True,
                        report=lambda batch: rows.extend(batch),
                        resolve=lambda _, r: resolved.append((r["id"], r["state"])) or True)
    return svc, key, clock, notices, rows


def request(svc, kind="owner-chrome"):
    return svc.handle({"op": "request", "kind": kind, "reason": "Test the grants path", "minutes": 1}, svc.owner)["id"]


def signed(svc, key, rid, decision="approve", count=1):
    ask = svc.handle({"op": "ask", "id": rid}, svc.owner)
    cd = json.dumps({"type": "webauthn.get", "challenge": webauthn.b64url(bytes.fromhex(ask["challenges"][decision])),
                     "origin": ask["origin"], "crossOrigin": False}).encode()
    ad = hashlib.sha256(ask["rp"].encode()).digest() + b"\x05" + struct.pack(">I", count)
    sig = key.sign(ad + hashlib.sha256(cd).digest(), ec.ECDSA(hashes.SHA256()))
    return {"op": "answer", "id": rid, "decision": decision, "assertion": {
        "credentialId": "fixture", "clientDataJSON": webauthn.b64url(cd),
        "authenticatorData": webauthn.b64url(ad), "signature": webauthn.b64url(sig)}}


def test_request_tap_signed_approval_use_log_and_revoke(service):
    svc, key, _, notices, rows = service
    rid = request(svc)
    svc.publish()
    assert notices[0]["id"] == rid
    answer = svc.handle(signed(svc, key, rid), svc.owner)
    assert answer["code"] == 200  # native/tray/window.rs accepts only this protocol code
    out = svc.handle({"op": "use", "id": rid}, svc.owner)
    assert out["open"] and out["token"] is None
    assert any(r["kind"] == "grant" and r["id"].endswith(rid) for r in rows)
    assert svc.public()["uses"][0]["event"] == "use"
    svc.handle({"op": "revoke", "id": rid}, svc.owner)
    with pytest.raises(ValueError, match="no open grant"):
        svc.handle({"op": "use", "id": rid}, svc.owner)


def backup(svc, reason="Allow site settings and directory reads until switched off."):
    return svc.handle({"op": "backup-approval", "reason": reason}, svc.owner)


def confirm(svc, rid):
    return svc.handle({"op": "backup-confirm", "id": rid}, svc.owner)["state"]


def test_backup_approval_is_exact_and_consumed_once_even_under_contention(service):
    svc, key, clock, _, rows = service
    reason = "Read site settings for " + "a" * 300 + " and the directory."
    card = backup(svc, reason)
    rid = card["id"]
    assert card == {"id": rid, "title": "Change Cloudflare backup access?", "agent": "Aico Logins",
                    "reason": reason, "grant": "cloudflare-backups", "mobile_approval": True,
                    "minutes": 1, "state": "pending", "expires": int(clock[0] + svc.cfg["request_seconds"])}
    assert confirm(svc, rid) == "pending"
    assert svc.handle({"op": "ask", "id": rid}, svc.owner)["lead"] == reason
    assert svc.handle(signed(svc, key, rid), svc.owner)["state"] == "approved"
    svc.publish()
    assert "open until" not in rows[-1]["meaning"]
    assert not svc.public()["grants"]
    assert "open until" not in grants_cli.summary(svc.public())
    with pytest.raises(ValueError, match="no open grant"):
        svc.handle({"op": "use", "id": rid}, svc.owner)
    results = []
    threads = [threading.Thread(target=lambda: results.append(confirm(svc, rid))) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(results) == ["confirmed", "used"]
    assert [e["event"] for e in svc.public()["uses"]].count("use") == 1
    assert confirm(grants.Grants(svc.cfg, now=svc.now), rid) == "used"


def test_backup_request_rejects_substitution_and_test_access(service):
    svc = service[0]
    for reason in ("", " ", "hidden\ntext", "a\0b", "a\u202eb", None, []):
        with pytest.raises(ValueError):
            backup(svc, reason)
    with pytest.raises(ValueError):
        request(svc, "cloudflare-backups")
    with pytest.raises(ValueError):
        svc.handle({"op": "backup-approval", "reason": "test", "minutes": 60}, svc.owner)
    assert not svc.public()["requests"]
    rid = backup(svc)["id"]
    with pytest.raises(ValueError):
        svc.handle({"op": "test-approve", "id": rid}, 0)
    other = request(svc, "test")
    svc.handle({"op": "test-approve", "id": other}, 0)
    for match in ({"id": other}, {"kind": "cloudflare-backups"}, {"id": rid, "kind": "test"}):
        with pytest.raises(ValueError):
            svc.handle({"op": "backup-confirm", **match}, svc.owner)
    assert confirm(svc, rid) == "pending"


@pytest.mark.parametrize("state", ["denied", "expired", "revoked"])
@pytest.mark.parametrize("operation", ["backup", "coordination", "login"])
def test_consent_confirmation_fails_closed(service, state, operation):
    svc, key, clock, *_ = service
    rid = svc.handle({"op": f"{operation}-approval", "reason": "Example change"}, svc.owner)["id"]
    svc.handle(signed(svc, key, rid, "deny" if state == "denied" else "approve"), svc.owner)
    if state == "expired":
        clock[0] += 60
    if state == "revoked":
        svc.handle({"op": "revoke", "id": rid}, svc.owner)
    assert svc.handle({"op": f"{operation}-confirm", "id": rid}, svc.owner) == {"state": state}


@pytest.mark.parametrize("operation", ["backup", "coordination", "login"])
def test_consent_phone_approval_is_bound_to_enrollment(service, operation):
    svc, desktop, *_ = service
    key = ec.generate_private_key(ec.SECP256R1())
    fields = phone_fields(key)
    enroll(svc, desktop, fields)
    rid = svc.handle({"op": f"{operation}-approval", "reason": "Example change"}, svc.owner)["id"]
    yes = phone_answer(svc, key, fields, rid)
    assert phone_call(svc, fields, "answer", **yes)["state"] == "approved"
    phone_call(svc, fields, "revoke")
    assert svc.handle({"op": f"{operation}-confirm", "id": rid}, svc.owner) == {"state": "revoked"}


def test_coordination_cannot_replace_a_backup_or_create_generic_access(service):
    svc, key, clock, *_ = service
    reason = "Connect Aico helper on hub and Preview on guest. Messages only until stopped or either session ends."
    create = {"op": "coordination-approval", "reason": reason}
    for bad in ({"agent": "Owner"}, {"title": "Other"}, {"minutes": 9}, {"reason": "a\u202eb"}):
        with pytest.raises(ValueError):
            svc.handle({**create, **bad}, svc.owner)
    with pytest.raises(ValueError):
        request(svc, "agent-coordination")
    card = svc.handle(create, svc.owner)
    rid = card["id"]
    assert card == {"id": rid, "title": "Allow these agents to exchange messages?", "agent": "Aico",
                    "reason": reason, "grant": "agent-coordination", "mobile_approval": True,
                    "minutes": 1, "state": "pending", "expires": int(clock[0] + svc.cfg["request_seconds"])}
    redeem = {"op": "coordination-confirm", "id": rid}
    assert svc.handle(redeem, svc.owner) == {"state": "pending"}
    assert svc.handle({"op": "ask", "id": rid}, svc.owner)["lead"] == reason
    with pytest.raises(ValueError):
        svc.handle({"op": "test-approve", "id": rid}, 0)
    other = backup(svc)["id"]
    svc.handle(signed(svc, key, rid), svc.owner)
    svc.handle(signed(svc, key, other, count=2), svc.owner)
    assert all(r["state"] == "signed" for r in svc.public()["requests"])
    assert not svc.public()["grants"]
    for bad in ({"op": "use", "id": rid}, {**redeem, "kind": "agent-coordination"},
                {**redeem, "id": other}, {**redeem, "op": "backup-confirm"}):
        with pytest.raises(ValueError):
            svc.handle(bad, svc.owner)
    assert svc.handle(redeem, svc.owner) == {"state": "confirmed"}
    assert svc.handle(redeem, svc.owner) == {"state": "used"}
    assert confirm(svc, other) == "confirmed"


def test_restart_cancels_coordination_even_when_already_signed(service):
    svc, key, *_ = service
    rid = svc.handle({"op": "coordination-approval", "reason": "Two projects"}, svc.owner)["id"]
    svc.handle(signed(svc, key, rid), svc.owner)
    restarted = grants.Grants(svc.cfg, now=svc.now)
    assert restarted.handle({"op": "coordination-confirm", "id": rid}, svc.owner) == {"state": "revoked"}


def test_assertions_bind_request_decision_and_replay_counter(service):
    svc, key, _, _, _ = service
    a, b = request(svc), request(svc)
    answer = signed(svc, key, a)
    with pytest.raises(ValueError):
        svc.handle({**answer, "id": b}, svc.owner)
    with pytest.raises(ValueError):
        svc.handle({**answer, "decision": "deny"}, svc.owner)
    svc.handle(answer, svc.owner)
    with pytest.raises(ValueError):
        svc.handle(answer, svc.owner)
    with pytest.raises(ValueError, match="signCount"):
        svc.handle(signed(svc, key, b, count=1), svc.owner)


def test_expiry_survives_restart_and_public_has_no_challenge(service):
    svc, key, clock, _, _ = service
    rid = request(svc)
    svc.handle(signed(svc, key, rid), svc.owner)
    assert "challenge" not in json.dumps(svc.public())
    clock[0] += 61
    restarted = grants.Grants(svc.cfg, now=lambda: clock[0], notify=svc.notify, report=svc.report)
    assert restarted.handle({"op": "list"}, svc.owner)["grants"] == []


def test_test_approval_cannot_open_real_access_or_be_used_by_nonroot(service):
    svc, _, _, _, _ = service
    real = request(svc, "github-admin")
    with pytest.raises(ValueError):
        svc.handle({"op": "test-approve", "id": real}, 0)
    test = request(svc, "test")
    with pytest.raises(ValueError):
        svc.handle({"op": "test-approve", "id": test}, 12345)
    svc.handle({"op": "test-approve", "id": test}, 0)
    assert svc.handle({"op": "use", "id": test}, svc.owner)["token"] is None


def test_bad_state_fails_closed_and_failed_notice_is_retried(service):
    svc, _, _, _, _ = service
    svc.notify = lambda *_: False
    rid = request(svc)
    svc.publish()
    assert svc.state["requests"][-1]["pushed"] is False
    svc.notify = lambda *_: True
    svc.refresh()
    svc.publish()
    assert svc.state["requests"][-1]["pushed"] is True
    (svc.folder / "state.json").write_text("broken")
    with pytest.raises(ValueError):
        grants.Grants(svc.cfg)
    assert rid


def test_request_limits_unknown_kinds_and_check_runs_do_not_elevate(service):
    svc = service[0]
    for fields in ({"kind": "arbitrary"}, {"minutes": -1}, {"minutes": True}, {"kind": "github-admin", "reason": "check-runs 403"}):
        with pytest.raises(ValueError):
            svc.handle({"op": "request", "kind": "test", "reason": "test", **fields}, svc.owner)


@pytest.mark.parametrize("kind", ["owner-chrome", "owner-email"])
def test_extended_profile_access_requires_its_own_tap_and_ends_at_the_approved_time(service, kind):
    svc, key, clock, _, _ = service
    msg = {"op": "request", "kind": kind, "reason": "Review a draft"}
    for invalid in (0, 721, -1, True, "720", 60.5):
        with pytest.raises(ValueError, match="minutes"):
            svc.handle({**msg, "minutes": invalid}, svc.owner)
    for reason in (None, "  "):
        with pytest.raises(ValueError, match="reason"):
            svc.handle({**msg, "minutes": 720, "reason": reason}, svc.owner)
    rid = svc.handle({**msg, "minutes": 720}, svc.owner)["id"]
    pending, = svc.public()["requests"]
    assert pending["approval_tier"] == "routine" and pending["mobile_approval"]
    assert pending["minutes"] == 720 and pending["expires"] == clock[0] + 900
    card = svc.handle({"op": "ask", "id": rid}, svc.owner)
    assert card["title"].endswith("for 12 hours?") and card["lead"] == msg["reason"]
    assert card["grant"] == kind and not svc.public()["grants"]
    with pytest.raises(ValueError):
        svc.handle({"op": "test-approve", "id": rid}, 0)
    clock[0] += 91
    svc.handle(signed(svc, key, rid), svc.owner)
    assert svc.public()["grants"] == [{"kind": kind, "id": rid, "expires": clock[0] + 43200}]
    clock[0] += 43199
    assert svc.handle({"op": "use", "id": rid}, svc.owner)["token"] is None
    clock[0] += 1
    with pytest.raises(ValueError, match="no open grant"):
        svc.handle({"op": "use", "id": rid}, svc.owner)


def test_profile_duration_does_not_change_other_grants_or_approval_tiers(service):
    svc = service[0]
    for kind, maximum, default in (("owner-chrome", 720, 30), ("owner-email", 720, 30),
                                   ("test", 120, 30), ("github-admin", 5, 5), ("test-yubikey", 5, 5)):
        msg = {"op": "request", "kind": kind, "reason": "Check policy"}
        svc.handle(msg, svc.owner)
        assert svc.public()["requests"][-1]["minutes"] == default
        with pytest.raises(ValueError, match="minutes"):
            svc.handle({**msg, "minutes": maximum + 1}, svc.owner)
    assert grants.approval_tier(svc.cfg, "github-admin") == "hardware_key"
    svc.cfg["kinds"]["owner-chrome"]["env"] = ["TEST"]
    with pytest.raises(ValueError, match="minutes"):
        svc.handle({"op": "request", "kind": "owner-chrome", "reason": "Check policy", "minutes": 720}, svc.owner)


def test_pending_renewal_never_extends_or_replaces_a_live_window(service, monkeypatch, capsys):
    svc, key, clock, _, _ = service
    monkeypatch.setattr(grants_cli, "call", lambda msg: svc.handle(msg, svc.owner))

    def active(expected_exit=0):
        assert grants_cli.main(["active", "owner-chrome", "--json"]) == expected_exit
        return json.loads(capsys.readouterr().out)

    short = request(svc)
    svc.handle(signed(svc, key, short), svc.owner)
    assert grants_cli.main(["request", "owner-chrome", "--minutes", "665", "--reason", "Finish"]) == 0
    longer = json.loads(capsys.readouterr().out)["id"]
    assert svc.public()["requests"][-1]["title"].endswith("for 11 hours 5 min?")
    assert active()["expires"] == clock[0] + 60
    svc.handle(signed(svc, key, longer, count=2), svc.owner)
    assert active()["expires"] == clock[0] + 665 * 60
    assert svc.handle({"op": "revoke", "id": longer}, svc.owner) == {"revoked": 1}
    assert active()["expires"] == clock[0] + 60
    svc.handle({"op": "revoke", "kind": "owner-chrome"}, svc.owner)
    assert not active(expected_exit=3)["open"]


def test_finished_requests_leave_status_after_a_day(service):
    svc, _key, clock, _notices, rows = service
    removed = []
    svc.remove = removed.append
    rid = request(svc)
    clock[0] += svc.cfg["request_seconds"] + 1
    svc.refresh()
    svc.publish()
    assert [r["state"] for r in svc.state["requests"]] == ["expired"]
    clock[0] += grants.FINISHED_KEEP_S - 10
    svc.refresh()
    svc.publish()
    assert svc.state["requests"] and not removed
    clock[0] += 20
    rows.clear()
    svc.refresh()
    svc.publish()
    assert svc.state["requests"] == [] and not rows
    assert removed and removed[0].endswith(f"/grant-{rid}")


def test_a_request_that_is_no_longer_pending_ends_its_notice_once(service, resolved):
    """The tray counts an unanswered request notice as unread until something ends it."""
    svc, key, clock, notices, _rows = service
    answered, lapsed = request(svc), request(svc)
    svc.refresh()
    svc.publish()
    assert [n["id"] for n in notices] == [answered, lapsed] and resolved == []
    svc.handle(signed(svc, key, answered, "deny"), svc.owner)
    svc.refresh()
    svc.publish()
    assert resolved == [(answered, "denied")]
    clock[0] += 3600  # the other lapses unanswered
    svc.refresh()
    svc.refresh()
    svc.publish()
    assert sorted(resolved) == sorted([(answered, "denied"), (lapsed, "expired")])


def test_status_names_only_what_is_open_or_waiting_and_json_keeps_the_rest(monkeypatch, capsys):
    base = {"id": "a1", "grant": "owner-chrome", "created": 100.0, "expires": 200.0, "reason": "why"}
    listed = {"requests": [{**base, "state": "expired"}], "grants": [], "uses": [{"at": 1}] * 200}
    monkeypatch.setattr(grants_cli, "call", lambda _msg: listed)
    assert grants_cli.main(["status"]) == 0
    idle = capsys.readouterr().out
    assert idle.startswith("No access open and no tap waiting.\nLast: owner-chrome expired")

    listed["requests"] += [{**base, "id": "b2", "state": "approved"},
                           {**base, "id": "c3", "state": "pending", "reason": "x" * 500}]
    assert grants_cli.main(["list"]) == 0
    busy = capsys.readouterr().out
    assert "owner-chrome open until" in busy and "(id b2)" in busy
    assert "waiting on the owner's tap" in busy and "(id c3)" in busy and "x" * 101 not in busy
    assert "a1" not in busy

    assert grants_cli.main(["status", "--json"]) == 0
    assert len(json.loads(capsys.readouterr().out)["uses"]) == 200


def phone_fields(key, device="A" * 22):
    der = key.public_key().public_bytes(serialization.Encoding.DER,
                                        serialization.PublicFormat.SubjectPublicKeyInfo)
    return {"phone": device, "public_key": webauthn.b64url(der), "pairing_id": "legacy"}


def phone_call(svc, fields, op, **kwargs):
    return svc.handle({"op": f"phone-{op}", **fields, **kwargs}, svc.owner)


def enroll(svc, key, fields, count=1):
    assert phone_call(svc, fields, "enroll")["state"] == "pending"
    rid, = svc.handle({"op": "open"}, svc.owner)["ids"]
    answer = svc.handle(signed(svc, key, rid, count=count), svc.owner)
    assert answer["state"] == "applied"
    return rid


def phone_answer(svc, key, fields, rid, decision="approve", minutes=1):
    challenge = phone_call(svc, fields, "challenge", id=rid, decision=decision)
    data = webauthn.unb64url(challenge["challenge"])
    frozen = json.loads(data)
    assert frozen == {"phone": fields["phone"], "public_key": fields["public_key"],
                      **{k: v for k, v in challenge.items() if k != "challenge"},
                      "nonce": frozen["nonce"], "purpose": "aico-phone-grant",
                      "v": 1, "grant": frozen["grant"], "minutes": minutes}
    assert isinstance(frozen["expires"], int)
    sig = key.sign(data, ec.ECDSA(hashes.SHA256()))
    return {"id": rid, "decision": decision, "signature": webauthn.b64url(sig)}


def test_phone_binds_the_entire_chrome_window_and_cannot_approve_email_with_it(service):
    svc, desktop, clock, _, _ = service
    key = ec.generate_private_key(ec.SECP256R1())
    fields = phone_fields(key)
    enroll(svc, desktop, fields)

    def ask(kind):
        return svc.handle({"op": "request", "kind": kind, "reason": "Review", "minutes": 720}, svc.owner)["id"]

    chrome, email = ask("owner-chrome"), ask("owner-email")
    yes = phone_answer(svc, key, fields, chrome, minutes=720)
    with pytest.raises(ValueError):
        phone_call(svc, fields, "answer", **{**yes, "id": email})
    assert phone_call(svc, fields, "answer", **yes)["state"] == "approved"
    assert svc.public()["grants"] == [{"id": chrome, "kind": "owner-chrome", "expires": clock[0] + 43200}]
    clock[0] += 900
    with pytest.raises(ValueError):
        phone_answer(svc, key, fields, email, minutes=720)


def test_enrollment_needs_desktop_tap_and_generates_no_access(service, resolved):
    svc, desktop, _, notices, rows = service
    fields = phone_fields(ec.generate_private_key(ec.SECP256R1()))
    fp = hashlib.sha256(webauthn.unb64url(fields["public_key"])).hexdigest()[:16].upper()
    assert phone_call(svc, fields, "status") == {"state": "unregistered", "fingerprint": fp}
    pending = phone_call(svc, fields, "enroll")
    assert phone_call(svc, fields, "enroll") == pending == {"state": "pending", "fingerprint": fp}
    rid, = svc.handle({"op": "open"}, svc.owner)["ids"]
    svc.publish()
    assert not notices
    ask = svc.handle({"op": "ask", "id": rid}, svc.owner)
    assert fp == dict(ask["details"])["Key fingerprint"]
    assert "Chrome" in ask["lead"] and "email" in ask["lead"]
    assert fp not in json.dumps([svc.public(), rows, ask["title"], ask["lead"]])
    assert fields["public_key"] not in json.dumps(svc.public())
    with pytest.raises(ValueError):
        request(svc, "phone-enroll")
    with pytest.raises(ValueError):
        svc.handle({"op": "test-approve", "id": rid}, 0)
    svc.handle(signed(svc, desktop, rid, "deny"), svc.owner)
    assert phone_call(svc, fields, "status")["state"] == "unregistered"
    rid = enroll(svc, desktop, fields, count=2)
    assert phone_call(svc, fields, "enroll")["state"] == "registered"
    assert not svc.public()["grants"] and not svc.handle({"op": "open"}, svc.owner)["ids"]
    assert not notices and not resolved
    with pytest.raises(ValueError):
        svc.handle({"op": "use", "id": rid}, svc.owner)


def test_phone_decision_rechecks_frozen_fields_registration_expiry_and_one_use(service):
    svc, desktop, clock, _, _ = service
    key = ec.generate_private_key(ec.SECP256R1())
    fields = phone_fields(key)
    enroll(svc, desktop, fields)
    restarted = grants.Grants(svc.cfg, now=svc.now, report=svc.report, notify=svc.notify, resolve=svc.resolve)
    assert phone_call(restarted, fields, "status")["state"] == "registered"
    a, b = request(svc), request(svc, "owner-email")
    yes = phone_answer(svc, key, fields, a)
    for changes in ({"id": b}, {"decision": "deny"}, {"signature": "bad"}):
        with pytest.raises(ValueError):
            phone_call(svc, fields, "answer", **{**yes, **changes})
    for changes in ({"phone": "B" * 22}, phone_fields(ec.generate_private_key(ec.SECP256R1()))):
        with pytest.raises(ValueError):
            phone_call(svc, {**fields, **changes}, "answer", **yes)
    with pytest.raises(ValueError):
        phone_call(svc, fields, "answer", **phone_answer(svc, desktop, fields, a))
    assert phone_call(svc, fields, "answer", **yes)["state"] == "approved"
    assert svc.handle({"op": "use", "id": a}, svc.owner)["open"]
    with pytest.raises(ValueError):
        phone_call(svc, fields, "answer", **yes)
    no = phone_answer(svc, key, fields, b, "deny")
    assert phone_call(svc, fields, "answer", **no)["state"] == "denied"
    test = phone_answer(svc, key, fields, request(svc, "test"))
    clock[0] += svc.cfg["request_seconds"]
    with pytest.raises(ValueError):
        phone_call(svc, fields, "answer", **test)


def test_phone_cannot_approve_admin_or_its_replacement_and_revoke_ends_pending_taps(service):
    svc, desktop, _, _, _ = service
    key = ec.generate_private_key(ec.SECP256R1())
    old, new = phone_fields(key), phone_fields(ec.generate_private_key(ec.SECP256R1()))
    enroll(svc, desktop, old)
    phone_call(svc, new, "enroll")
    enrollment, = svc.handle({"op": "open"}, svc.owner)["ids"]
    pending = signed(svc, desktop, enrollment, count=2)
    for rid in (enrollment, request(svc, "github-admin")):
        with pytest.raises(ValueError):
            phone_call(svc, old, "challenge", id=rid, decision="approve")
    opened = request(svc)
    phone_call(svc, old, "answer", **phone_answer(svc, key, old, opened))
    stale = phone_answer(svc, key, old, request(svc))
    assert phone_call(svc, old, "revoke")["state"] == "unregistered"
    with pytest.raises(ValueError):
        svc.handle(pending, svc.owner)
    with pytest.raises(ValueError):
        svc.handle({"op": "use", "id": opened}, svc.owner)
    phone_call(svc, old, "enroll")
    new_rid = svc.state["requests"][-1]["id"]
    svc.handle(signed(svc, desktop, new_rid, count=2), svc.owner)
    with pytest.raises(ValueError):
        phone_call(svc, old, "answer", **stale)


def test_phone_enrollment_rejects_bad_keys_and_ordinary_pairing_key(service):
    svc, key, _, _, _ = service
    raw = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    paired = webauthn.b64url(hashlib.sha256(raw).digest())[:22]
    for fields in (phone_fields(key, paired), phone_fields(ec.generate_private_key(ec.SECP384R1())),
                   {**phone_fields(key), "public_key": "not-a-key"}, phone_fields(key, "")):
        with pytest.raises(ValueError):
            phone_call(svc, fields, "enroll")
    assert svc.public()["requests"] == []


def test_browser_key_requires_desktop_uv_and_matching_origin_for_every_decision(service, resolved):
    svc, desktop, _, notices, rows = service
    svc.cfg["public_url"] = "https://aico.example.test/grants"
    key = ec.generate_private_key(ec.SECP256R1())
    fields = {"credential_id": webauthn.b64url(b"browser-test"), "public_key": phone_fields(key)["public_key"]}

    def browser(op, **kw):
        return svc.handle({**fields, "op": "browser-" + op, **kw}, svc.owner)

    assert browser("keys") == {"keys": [], "rp": "aico.example.test"}
    enrollment = browser("enroll")
    assert enrollment["state"] == "pending"
    rid, = svc.handle({"op": "open"}, svc.owner)["ids"]
    assert browser("status")["state"] == "pending"
    svc.publish()
    assert enrollment["fingerprint"] not in json.dumps([svc.public(), rows])
    ask = svc.handle({"op": "ask", "id": rid}, svc.owner)
    assert dict(ask["details"])["Key fingerprint"] == enrollment["fingerprint"]
    svc.handle(signed(svc, desktop, rid), svc.owner)
    assert browser("status")["state"] == "registered"
    assert not notices and not resolved
    assert browser("keys")["keys"] == [{**fields, "fingerprint": enrollment["fingerprint"]}]
    svc.handle({"op": "key-name", "fingerprint": enrollment["fingerprint"], "name": "Keychain"}, svc.owner)
    assert browser("keys")["keys"][0]["name"] == "Keychain"
    assert browser("status")["state"] == "registered"
    assert phone_call(svc, {}, "keys")["keys"] == []
    assert not svc.public()["grants"]

    def sign(rid, *, origin="https://aico.example.test", rp="aico.example.test", flags=5):
        challenge = browser("challenge", id=rid, decision="approve")["challenge"]
        cd = json.dumps({"type": "webauthn.get", "challenge": challenge, "origin": origin}).encode()
        ad = hashlib.sha256(rp.encode()).digest() + struct.pack(">BI", flags, 1)
        sig = key.sign(ad + hashlib.sha256(cd).digest(), ec.ECDSA(hashes.SHA256()))
        return {"credentialId": fields["credential_id"], "clientDataJSON": webauthn.b64url(cd),
                "authenticatorData": webauthn.b64url(ad), "signature": webauthn.b64url(sig)}

    grant = request(svc)
    for invalid in (sign(grant, origin="https://other.example.test"), sign(grant, rp="example.test"),
                    sign(grant, flags=1), sign(grant, flags=4), {**sign(grant), "credentialId": "other"}):
        with pytest.raises(ValueError):
            browser("answer", id=grant, decision="approve", assertion=invalid)
    valid = sign(grant)
    with pytest.raises(ValueError):
        browser("answer", id=grant, decision="deny", assertion=valid)
    assert browser("answer", id=grant, decision="approve", assertion=valid)["state"] == "approved"
    other = request(svc, "test")
    with pytest.raises(ValueError, match="signCount"):
        browser("answer", id=other, decision="approve", assertion=sign(other))
    assert browser("revoke")["state"] == "unregistered"
    assert not browser("keys")["keys"] and not svc.public()["grants"]
    with pytest.raises(ValueError):
        browser("challenge", id=other, decision="approve")


def test_name_changes_only_the_selected_registration_and_does_not_sign_anything(service):
    svc, desktop, _, _, _ = service
    key = ec.generate_private_key(ec.SECP256R1())
    fields = phone_fields(key)
    enroll(svc, desktop, fields)
    phone, = phone_call(svc, {}, "keys")["keys"]
    change = {"op": "key-name", "fingerprint": phone["fingerprint"], "name": "Pixel"}
    rid = request(svc, "test")
    signed_answer = phone_answer(svc, key, fields, rid)
    for invalid in (None, 1, "X" * 41, "key\nname", "left\u202eright"):
        with pytest.raises(ValueError):
            svc.handle({**change, "name": invalid}, svc.owner)
    with pytest.raises(ValueError):
        svc.handle(change, svc.owner + 1)
    with pytest.raises(ValueError):
        svc.handle({**change, "fingerprint": phone["fingerprint"][-6:]}, svc.owner)
    assert svc.handle(change, svc.owner) == {"ok": True}
    assert phone_call(svc, {}, "keys")["keys"] == [{**phone, "name": "Pixel"}]
    assert not svc.public()["grants"]
    assert phone_call(svc, fields, "answer", **signed_answer)["state"] == "approved"
    svc.handle({**change, "name": "  "}, svc.owner)
    assert phone_call(svc, {}, "keys")["keys"] == [phone]
    svc.handle(change, svc.owner)
    phone_call(svc, fields, "revoke")
    with pytest.raises(ValueError):
        svc.handle(change, svc.owner)
    enroll(svc, desktop, fields, count=2)
    assert phone_call(svc, {}, "keys")["keys"] == [phone]


def test_phone_replacement_and_desktop_revocation_are_scoped(service, monkeypatch, capsys):
    svc, desktop, _, _, _ = service
    a, b = (phone_fields(ec.generate_private_key(ec.SECP256R1())) for _ in range(2))
    enroll(svc, desktop, a)
    enroll(svc, desktop, b, count=2)
    assert phone_call(svc, a, "status")["state"] == "unregistered"
    assert phone_call(svc, b, "status")["state"] == "registered"
    monkeypatch.setattr(grants_cli, "call", lambda msg: svc.handle(msg, svc.owner))
    assert grants_cli.main(["phones"]) == 0
    keys = json.loads(capsys.readouterr().out)["keys"]
    assert len(keys) == 1 and keys[0]["phone"] == b["phone"]
    assert "public_key" not in keys[0]
    assert grants_cli.main(["revoke-phone", b["phone"]]) == 0
    assert phone_call(svc, b, "status")["state"] == "unregistered"


def test_browser_cli_lists_only_fingerprints_and_revokes_the_exact_key(service, monkeypatch, capsys):
    svc, desktop, _, _, _ = service
    monkeypatch.setattr(grants_cli, "call", lambda msg: svc.handle(msg, svc.owner))
    keys = []
    for count in (1, 2):
        fields = {"credential_id": webauthn.b64url(bytes([count])),
                  "public_key": phone_fields(ec.generate_private_key(ec.SECP256R1()))["public_key"]}
        keys.append(svc.handle({"op": "browser-enroll", **fields}, svc.owner)["fingerprint"])
        rid, = svc.handle({"op": "open"}, svc.owner)["ids"]
        svc.handle(signed(svc, desktop, rid, count=count), svc.owner)
    assert grants_cli.main(["browsers"]) == 0
    assert json.loads(capsys.readouterr().out) == {"fingerprints": keys}
    assert grants_cli.main(["revoke-browser", keys[0][:6]]) == 3
    assert grants_cli.main(["revoke-browser", keys[0].lower()]) == 0
    assert json.loads(capsys.readouterr().out) == {"state": "unregistered", "fingerprint": keys[0]}
    assert phone_call(svc, {}, "sync", pairings={}) == {"ok": True}
    assert grants_cli.main(["browsers"]) == 0
    assert json.loads(capsys.readouterr().out) == {"fingerprints": [keys[1]]}


def test_registration_and_stale_revocations_stay_with_the_exact_device_and_key(service):
    svc, desktop, _, notices, _ = service
    first, replacement = (phone_fields(ec.generate_private_key(ec.SECP256R1())) for _ in range(2))
    other = phone_fields(ec.generate_private_key(ec.SECP256R1()), "B" * 22)
    phone_call(svc, first, "enroll")
    stale_id, = svc.handle({"op": "open"}, svc.owner)["ids"]
    stale_answer = signed(svc, desktop, stale_id)
    phone_call(svc, other, "enroll")
    new = phone_call(svc, replacement, "enroll")
    assert phone_call(svc, first, "status")["state"] == "unregistered"
    assert phone_call(svc, other, "status")["state"] == "pending"
    assert not notices
    with pytest.raises(ValueError):
        svc.handle(stale_answer, svc.owner)
    ids = svc.handle({"op": "open"}, svc.owner)["ids"]
    assert len(ids) == 2
    svc.handle(signed(svc, desktop, ids[1]), svc.owner)
    phone_call(svc, first, "revoke")
    assert phone_call(svc, replacement, "status") == {**new, "state": "registered"}
    assert phone_call(svc, {**replacement, "phone": other["phone"]}, "status")["state"] == "unregistered"
    assert phone_call(svc, other, "status")["state"] == "pending"
    phone_call(svc, first, "enroll")
    phone_call(svc, first, "revoke")
    assert phone_call(svc, replacement, "status")["state"] == "registered"
    assert phone_call(svc, first, "status")["state"] == "unregistered"


def test_notice_marks_only_eligible_grants_and_handles_an_older_receiver(service, monkeypatch):
    svc, _, clock, _, _ = service
    sent = []

    def post(req, timeout):
        sent.append(json.loads(req.data))
        if "mobile_approval" in sent[-1]:
            raise urllib.error.HTTPError("test", 422, "older server", {}, None)
        return nullcontext()

    monkeypatch.setattr(grants.time, "time", lambda: clock[0])
    monkeypatch.setattr(grants.urllib.request, "build_opener", lambda _: type("Offline", (), {"open": staticmethod(post)}))
    svc.notify = grants.post_notice
    request(svc)
    request(svc, "github-admin")
    svc.publish()
    assert len(sent) == 3
    assert sent[0]["mobile_approval"] and sent[0]["expires"] == svc.cfg["request_seconds"]
    assert sent[0]["key"] == sent[1]["key"] and "enrolled phone" in sent[0]["body"]
    assert "mobile_approval" not in sent[1] and "mobile_approval" not in sent[2]
    assert "verified YubiKey" in sent[2]["body"]


def test_agent_names_stay_on_signed_card_and_off_lock_screen(service, monkeypatch):
    svc, _, clock, *_ = service
    sent = []

    def post(req, timeout):
        sent.append(json.loads(req.data))
        return nullcontext()

    monkeypatch.setattr(grants.time, "time", lambda: clock[0])
    monkeypatch.setattr(grants.urllib.request, "build_opener", lambda _: type("Offline", (), {"open": staticmethod(post)}))
    svc.notify = grants.post_notice
    reason = "Link private coordinator and private project agent."
    card = svc.handle({"op": "coordination-approval", "reason": reason}, svc.owner)
    svc.publish()
    notice, = sent
    assert notice["mobile_approval"] and notice["open"].endswith("?request=" + card["id"])
    assert "private" not in json.dumps(notice)
    assert svc.public()["requests"][0]["reason"] == reason


def test_new_pairing_must_enroll_even_with_the_same_phone_and_key(service):
    svc, desktop, _, _, _ = service
    key = ec.generate_private_key(ec.SECP256R1())
    first = phone_fields(key)
    replacement = {**first, "pairing_id": "bba22982-841e-4cc9-9f6d-80c66e2d5c48"}
    enroll(svc, desktop, first)
    assert phone_call(svc, replacement, "status")["state"] == "unregistered"
    with pytest.raises(ValueError):
        phone_call(svc, {**first, "pairing_id": None}, "status")
    rid = request(svc, "test")
    signed_old = phone_answer(svc, key, first, rid)
    with pytest.raises(ValueError):
        phone_call(svc, replacement, "answer", **signed_old)
    phone_call(svc, replacement, "enroll")
    new_id = svc.state["requests"][-1]["id"]
    svc.handle(signed(svc, desktop, new_id, count=2), svc.owner)
    with pytest.raises(ValueError):
        phone_call(svc, replacement, "answer", **signed_old)
    assert phone_call(svc, first, "status")["state"] == "unregistered"
    assert phone_call(svc, replacement, "status")["state"] == "registered"
    for _ in range(2):
        assert phone_call(svc, {"phone": first["phone"]}, "revoke")["state"] == "unregistered"
    assert phone_call(svc, replacement, "status")["state"] == "unregistered"


def test_phone_sync_removes_only_stale_grants_and_pending_enrollments(service):
    svc, desktop, _, _, _ = service
    current = "bba22982-841e-4cc9-9f6d-80c66e2d5c48"
    phones = {}
    for count, name in enumerate("ABC", 1):
        key = ec.generate_private_key(ec.SECP256R1())
        fields = phones[name] = phone_fields(key, name * 22)
        enroll(svc, desktop, fields, count=count)
        rid = request(svc)
        phone_call(svc, fields, "answer", **phone_answer(svc, key, fields, rid))
    # A has a valid replacement waiting, B has an obsolete one, C has been unpaired.
    replacement = {name: {**fields, "pairing_id": current} for name, fields in phones.items()}
    replacement["D"] = phone_fields(ec.generate_private_key(ec.SECP256R1()), "D" * 22)
    for fields in replacement.values():
        phone_call(svc, fields, "enroll")
    pending = svc.handle({"op": "open"}, svc.owner)["ids"]
    generic = request(svc)
    stale = signed(svc, desktop, pending[1], count=4)
    assert phone_call(svc, {}, "sync", pairings={"A" * 22: current, "B" * 22: "legacy"}) == {"ok": True}
    assert [k["phone"] for k in phone_call(svc, {}, "keys")["keys"]] == ["B" * 22]
    assert len(svc.public()["grants"]) == 1
    assert svc.handle({"op": "open"}, svc.owner)["ids"] == [pending[0], generic]
    with pytest.raises(ValueError):
        svc.handle(stale, svc.owner)
    svc.handle(signed(svc, desktop, pending[0], count=4), svc.owner)
    assert phone_call(svc, replacement["A"], "status")["state"] == "registered"
    assert phone_call(svc, {}, "sync", pairings={}) == {"ok": True}
    assert not svc.public()["grants"] and not phone_call(svc, {}, "keys")["keys"]
    assert svc.handle({"op": "open"}, svc.owner)["ids"] == [generic]


def test_phone_sync_validates_full_snapshot_before_changes_and_skips_unchanged_writes(service, monkeypatch):
    svc, desktop, _, _, _ = service
    fields = phone_fields(ec.generate_private_key(ec.SECP256R1()))
    enroll(svc, desktop, fields)
    svc.publish()
    monkeypatch.setattr(svc, "save", lambda: pytest.fail("no mutation"))
    for invalid in (None, [], "legacy", {"bad": "legacy"}, {"B" * 22: ""}, {"B" * 22: None}):
        with pytest.raises((TypeError, ValueError)):
            phone_call(svc, {}, "sync", pairings=invalid)
    with pytest.raises(ValueError):
        phone_call(svc, {}, "sync")
    with pytest.raises(ValueError):
        phone_call(svc, fields, "sync", pairings={})
    with pytest.raises(ValueError, match="duplicate"):
        json.loads('{"pairings":{"phone":"legacy","phone":"other"}}', object_pairs_hook=grants.unique_fields)
    assert phone_call(svc, {}, "sync", pairings={fields["phone"]: "legacy"}) == {"ok": True}
    assert phone_call(svc, fields, "status")["state"] == "registered"
    assert not svc._publish_due.is_set()


def test_slow_notification_never_blocks_decision_and_late_delivery_is_closed(service, resolved):
    svc, desktop, _, _, _ = service
    started, resume = threading.Event(), threading.Event()

    def slow_delivery(_cfg, _req):
        started.set()
        return resume.wait(5)

    rid = request(svc)
    svc.notify = slow_delivery
    worker = threading.Thread(target=svc.publish)
    worker.start()
    try:
        assert started.wait(2)
        svc.handle(signed(svc, desktop, rid), svc.owner)
        assert json.loads((svc.folder / "state.json").read_text())["requests"][0]["state"] == "approved"
    finally:
        resume.set()
        worker.join()
    svc.publish()
    assert resolved == [(rid, "approved")]


def test_expiry_is_checked_after_verification_and_again_before_handoff(service, monkeypatch):
    svc, desktop, clock, _, _ = service
    rid = request(svc)
    verify = webauthn.verify

    def delayed(*args):
        count = verify(*args)
        clock[0] += svc.cfg["request_seconds"]
        return count

    monkeypatch.setattr(webauthn, "verify", delayed)
    with pytest.raises(ValueError):
        svc.handle(signed(svc, desktop, rid), svc.owner)
    assert not svc.public()["grants"]
    another = request(svc, "test")
    svc.handle({"op": "test-approve", "id": another}, 0)
    audit = svc.audit

    def slow_audit(*args):
        audit(*args)
        clock[0] += 60

    monkeypatch.setattr(svc, "audit", slow_audit)
    with pytest.raises(ValueError):
        svc.handle({"op": "use", "id": another}, svc.owner)


def test_read_only_polls_do_not_write_or_wake_the_publisher_until_expiry(service, monkeypatch):
    svc, desktop, clock, _, _ = service
    rid = request(svc)
    svc.publish()
    saves = []
    monkeypatch.setattr(svc, "save", lambda: saves.append(clock[0]))
    for op in ("list", "open", "status", "ask", "phone-keys", "browser-keys"):
        svc.handle({"op": op, "id": rid}, svc.owner)
    fields = phone_fields(ec.generate_private_key(ec.SECP256R1()))
    phone_call(svc, fields, "status")
    svc.refresh()
    assert not saves and not svc._publish_due.is_set()
    svc.handle(signed(svc, desktop, rid), svc.owner)
    assert len(saves) == 1 and svc._publish_due.is_set()
    svc.publish()
    saves.clear()
    assert svc.handle({"op": "list"}, svc.owner)["grants"]
    assert not saves and not svc._publish_due.is_set()
    clock[0] += 60
    assert not svc.handle({"op": "list"}, svc.owner)["grants"]
    assert len(saves) == 1 and svc._publish_due.is_set()


def test_periodic_publication_survives_busy_and_idle_socket_without_extra_writes(service, monkeypatch):
    svc, _, _, _, _ = service
    rid = request(svc)
    svc.publish()
    monkeypatch.setattr(svc, "save", lambda: pytest.fail("no mutation"))
    elapsed = [0.0]
    monkeypatch.setattr(grants.time, "monotonic", lambda: elapsed[0])
    interval = svc.cfg["refresh_seconds"]
    wakes = []

    class Server:
        timeout = 0.0

        def handle_request(self):
            if svc._publish_due.is_set():
                wakes.append(elapsed[0])
                svc.publish()
            if elapsed[0] >= 2 * interval:
                raise StopIteration
            if elapsed[0] < interval:  # traffic every second
                svc.handle({"op": "status", "id": rid}, svc.owner)
                elapsed[0] += 1
            else:
                assert self.timeout == interval
                elapsed[0] += self.timeout  # no traffic

    with pytest.raises(StopIteration):
        grants.serve_requests(Server(), svc)
    assert wakes == [0, interval, 2 * interval]
