"""Exercise packed WebAuthn registrations and browser approval with synthetic signers."""

import hashlib
import json
import struct
from datetime import UTC, datetime, timedelta

import pytest
import test_host_steward_grants as fixtures
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fido2.cose import ES256
from fido2.webauthn import AttestationObject, AttestedCredentialData, AuthenticatorData
from test_host_steward_grants import enroll, phone_call, phone_fields, request, signed

from host_steward import grants, webauthn, yubikey

resolved = fixtures.resolved
service = fixtures.service
HOST = "aico.example.test"
ORIGIN = "https://" + HOST
SIGN = ec.ECDSA(hashes.SHA256())


def keypair():
    return ec.generate_private_key(ec.SECP256R1())


def certificate(name, key, issuer=None, *, ca=False, expired=False):
    oid = x509.NameOID
    subject = x509.Name([x509.NameAttribute(oid.COUNTRY_NAME, "US"),
                         x509.NameAttribute(oid.ORGANIZATION_NAME, "Fixture"),
                         x509.NameAttribute(oid.ORGANIZATIONAL_UNIT_NAME, "Authenticator Attestation"),
                         x509.NameAttribute(oid.COMMON_NAME, name)])
    now = datetime.now(UTC)
    builder = (x509.CertificateBuilder().subject_name(subject).public_key(key.public_key())
               .issuer_name(issuer[0].subject if issuer else subject)
               .serial_number(x509.random_serial_number())
               .not_valid_before(now - timedelta(days=2))
               .not_valid_after(now + timedelta(days=-1 if expired else 1))
               .add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True))
    return builder.sign(issuer[1] if issuer else key, hashes.SHA256()), key


def registration(key, device, challenge, flaw=""):
    root = certificate("Root", keypair(), ca=True)
    intermediate = certificate("Issuer", keypair(), root, ca=True)
    issuer = certificate("Issuer", keypair(), root, ca=True) if flaw == "forged" else intermediate
    leaf, attester = certificate("Authenticator", keypair(), issuer, expired=flaw == "expired")
    client = json.dumps({"type": "webauthn.create", "crossOrigin": flaw == "frame",
                         "origin": ORIGIN + (".other" if flaw == "origin" else ""),
                         "challenge": "different" if flaw == "challenge" else challenge}).encode()
    flags = {"missing-up": 4, "missing-uv": 1, "be": 13, "bs": 21}.get(flaw, 5)
    rp = "other.test" if flaw == "rp" else HOST
    data = AttestedCredentialData.create(bytes(16), device, ES256.from_cryptography_key(key.public_key()))
    auth = AuthenticatorData.create(hashlib.sha256(rp.encode()).digest(),
                                    AuthenticatorData.FLAG(flags) | AuthenticatorData.FLAG.AT, 6, data)
    signed_data = auth + hashlib.sha256(client).digest()
    statement = {"alg": -7, "sig": attester.sign(signed_data, SIGN),
                 "x5c": [leaf.public_bytes(serialization.Encoding.DER)]}
    if flaw == "forged":
        # Same issuer name, different signing key. An unpinned intermediate cannot replace the pin.
        statement["x5c"].append(issuer[0].public_bytes(serialization.Encoding.DER))
    if flaw == "signature":
        statement["sig"] = keypair().sign(signed_data, SIGN)
    if flaw == "self":
        statement = {"alg": -7, "sig": key.sign(signed_data, SIGN)}
    proof = AttestationObject.create("none", auth, {}) if flaw == "none" else AttestationObject.create("packed", auth, statement)
    return [root[0], intermediate[0]], {
        "challenge": challenge, "attestation": webauthn.b64url(proof), "client_data": webauthn.b64url(client),
        "credential_id": webauthn.b64url(b"other" if flaw == "id" else device),
        "public_key": phone_fields(keypair() if flaw == "key" else key)["public_key"],
    }


def browser(svc, op, **fields):
    return svc.handle({"op": "browser-" + op, **fields}, svc.owner)


def begin(svc, key, device, monkeypatch, flaw=""):
    svc.cfg["public_url"] = ORIGIN + "/grants"
    nonce = browser(svc, "register")["challenge"]
    pins, msg = registration(key, device, nonce, flaw)
    monkeypatch.setattr(yubikey, "authorities", lambda: pins)
    return msg


def approve_key(svc, tray, fields, counter):
    pending = browser(svc, "enroll", **fields)
    assert pending["state"] == "pending", pending
    rid = svc.state["requests"][-1]["id"]
    assert browser(svc, "status", **fields)["state"] == "pending"
    assert svc.handle(signed(svc, tray, rid, count=counter), svc.owner)["state"] == "applied"
    return fields["credential_id"]


def challenge(svc, rid, decision="approve"):
    return browser(svc, "challenge", v=2, id=rid, decision=decision)


def assertion(key, device, proof, *, flags=5, count=7, origin=ORIGIN):
    client = json.dumps({"type": "webauthn.get", "origin": origin, "challenge": proof["challenge"]}).encode()
    data = hashlib.sha256(HOST.encode()).digest() + struct.pack(">BI", flags, count)
    signature = key.sign(data + hashlib.sha256(client).digest(), SIGN)
    return {"credentialId": device, "clientDataJSON": webauthn.b64url(client),
            "authenticatorData": webauthn.b64url(data), "signature": webauthn.b64url(signature)}


def answer(svc, rid, proof, decision="approve"):
    return browser(svc, "answer", v=2, id=rid, decision=decision, assertion=proof)


@pytest.mark.parametrize("operation", ["backup", "coordination"])
def test_consent_uses_the_same_request_for_both_enrolled_browser_keys(service, monkeypatch, operation):
    svc, tray, *_ = service
    first, second = keypair(), keypair()
    desktop = approve_key(svc, tray, begin(svc, first, b"desktop", monkeypatch), 1)
    travel = approve_key(svc, tray, begin(svc, second, b"travel", monkeypatch), 2)
    for key, device in [(first, desktop), (second, travel)]:
        card = svc.handle({"op": f"{operation}-approval", "reason": "Example change"}, svc.owner)
        proof = challenge(svc, card["id"])
        assert set(proof["credentials"]) == {desktop, travel}
        bound = json.loads(webauthn.unb64url(proof["challenge"]))
        assert not bound["hardware"]
        for field in ("id", "title", "reason", "agent", "grant", "minutes", "expires"):
            assert bound[field] == card[field]
        assert answer(svc, card["id"], assertion(key, device, proof))["state"] == "approved"
        assert svc.handle({"op": f"{operation}-confirm", "id": card["id"]}, svc.owner) == {"state": "confirmed"}
        assert not svc.public()["grants"]


@pytest.mark.parametrize("flaw", ["forged", "expired", "signature", "none", "self", "key", "id", "missing-up",
                                  "missing-uv", "be", "bs", "rp", "frame", "origin", "challenge"])
def test_unverified_registration_cannot_reach_tray_or_reuse_nonce(service, monkeypatch, flaw):
    svc = service[0]
    fields = begin(svc, keypair(), b"bad", monkeypatch, flaw)
    refused = browser(svc, "enroll", **fields)
    assert "verification failed" in refused["error"]
    with pytest.raises(ValueError, match="expired"):
        browser(svc, "enroll", **fields)
    assert not svc.public()["requests"] and not browser(svc, "keys")["keys"]


def test_registration_expiry_and_desktop_confirmation(service, monkeypatch):
    svc, tray, clock, *_ = service
    key = keypair()
    fields = begin(svc, key, b"travel", monkeypatch)
    clock[0] += svc.cfg["request_seconds"]
    with pytest.raises(ValueError, match="expired"):
        browser(svc, "enroll", **fields)
    fields = begin(svc, key, b"travel", monkeypatch)
    assert browser(svc, "enroll", **fields)["state"] == "pending"
    row = svc.public()["requests"][-1]
    assert row["approval_tier"] == "desktop_only" and not row["mobile_approval"]
    assert "GitHub admin" in row["title"] and "attestation" not in row
    assert not browser(svc, "keys")["keys"]
    svc.handle(signed(svc, tray, row["id"], "deny"), svc.owner)
    with pytest.raises(ValueError, match="expired"):
        browser(svc, "enroll", **fields)
    assert not browser(svc, "keys")["keys"]


def test_only_verified_hardware_can_approve_admin_within_cap(service, monkeypatch):
    svc, tray, clock, *_ = service
    phone = phone_fields(keypair())
    enroll(svc, tray, phone)
    legacy, hardware = keypair(), keypair()
    ordinary = {"credential_id": webauthn.b64url(b"legacy"), "public_key": phone_fields(legacy)["public_key"]}
    old_id = approve_key(svc, tray, {**ordinary, "hardware": True}, 2)
    admin = {"op": "request", "kind": "github-admin", "reason": "Create repository"}
    with pytest.raises(ValueError, match="minutes"):
        svc.handle({**admin, "minutes": 6}, svc.owner)
    rid = svc.handle(admin, svc.owner)["id"]
    card = svc.public()["requests"][-1]
    assert card["minutes"] == 5 and card["approval_tier"] == "hardware_key" and not card["mobile_approval"]
    with pytest.raises(ValueError, match="no eligible"):
        challenge(svc, rid)
    with pytest.raises(ValueError):
        phone_call(svc, phone, "challenge", id=rid, decision="approve", v=2)
    key_id = approve_key(svc, tray, begin(svc, hardware, b"keychain", monkeypatch), 3)
    svc = grants.Grants(svc.cfg, now=svc.now)
    assert [k["credential_id"] for k in browser(svc, "keys")["keys"] if k.get("hardware")] == [key_id]
    with pytest.raises(ValueError):
        browser(svc, "challenge", id=rid, decision="approve", **ordinary)
    proof = challenge(svc, rid)
    assert proof["credentials"] == [key_id]
    bound = json.loads(webauthn.unb64url(proof["challenge"]))
    assert bound["hardware"] and bound["minutes"] == 5 and bound["grant"] == "github-admin"
    with pytest.raises(ValueError, match="ineligible"):
        answer(svc, rid, assertion(legacy, old_id, proof))
    for flags in (1, 4, 13, 21, 29):
        with pytest.raises(ValueError):
            answer(svc, rid, assertion(hardware, key_id, proof, flags=flags))
    with pytest.raises(ValueError, match="signCount"):
        answer(svc, rid, assertion(hardware, key_id, proof, count=6))
    valid = assertion(hardware, key_id, proof)
    with pytest.raises(ValueError):
        answer(svc, rid, valid, "deny")
    assert answer(svc, rid, valid)["state"] == "approved"
    assert svc.public()["grants"] == [{"id": rid, "kind": "github-admin", "expires": clock[0] + 300}]
    with pytest.raises(ValueError):
        answer(svc, rid, valid)
    browser(svc, "revoke", credential_id=key_id)
    assert not svc.public()["grants"]


def test_multi_key_binding_and_enrollment_broadening_are_checked_on_answer(service, monkeypatch):
    svc, tray, *_ = service
    first, second = keypair(), keypair()
    desktop = approve_key(svc, tray, begin(svc, first, b"desktop", monkeypatch), 1)
    travel = approve_key(svc, tray, begin(svc, second, b"travel", monkeypatch), 2)
    browser(svc, "enroll", public_key=phone_fields(keypair())["public_key"], credential_id=webauthn.b64url(b"new"))
    phone_call(svc, phone_fields(keypair()), "enroll")
    for row in svc.public()["requests"][-2:]:
        with pytest.raises(ValueError, match="desktop"):
            challenge(svc, row["id"])
    rid = request(svc, "github-admin")
    proof = challenge(svc, rid)
    assert proof["credentials"] == sorted([desktop, travel])
    previous = assertion(second, travel, proof)
    browser(svc, "revoke", credential_id=desktop)
    with pytest.raises(ValueError):
        answer(svc, rid, previous)
    with pytest.raises(ValueError):
        answer(svc, rid, assertion(first, desktop, proof))
    replacement = challenge(svc, rid)
    assert replacement["credentials"] == [travel]
    assert answer(svc, rid, assertion(second, travel, replacement))["state"] == "approved"
    routine = request(svc, "test")
    passkey = keypair()
    fields = {"credential_id": webauthn.b64url(b"phone-passkey"), "public_key": phone_fields(passkey)["public_key"]}
    pid = approve_key(svc, tray, fields, 3)
    eligible = challenge(svc, routine)
    assert eligible["credentials"] == sorted([travel, pid])
    assert answer(svc, routine, assertion(passkey, pid, eligible, flags=29, count=0))["state"] == "approved"


def test_travel_drill_matches_hardware_policy_without_opening_admin(service, monkeypatch):
    svc, tray, *_ = service
    rid = request(svc, "test-yubikey")
    card = svc.public()["requests"][-1]
    assert card["approval_tier"] == "hardware_key" and not card["mobile_approval"]
    assert not svc.cfg["kinds"]["test-yubikey"]["env"]
    with pytest.raises(ValueError, match="no eligible"):
        challenge(svc, rid)
    key = keypair()
    key_id = approve_key(svc, tray, begin(svc, key, b"travel", monkeypatch), 1)
    proof = challenge(svc, rid)
    assert json.loads(webauthn.unb64url(proof["challenge"]))["grant"] == "test-yubikey"
    assert answer(svc, rid, assertion(key, key_id, proof))["state"] == "approved"
    with pytest.raises(ValueError, match="grant not found"):
        svc.handle({"op": "use", "kind": "github-admin"}, svc.owner)

def tray_proof(svc, rid, key, device, count, *, origin=None, flags=5):
    hardware = svc.handle({"op": "ask", "id": rid}, svc.owner)["hardware"]
    assert hardware["rp"] == HOST and hardware["origin"] == "nightshift-desktop://" + HOST
    proof = {"challenge": webauthn.b64url(bytes.fromhex(hardware["challenges"]["approve"]))}
    return {"op": "answer", "id": rid, "decision": "approve",
            "assertion": assertion(key, device, proof, count=count, origin=origin or hardware["origin"], flags=flags)}


def test_desktop_uses_either_verified_key_shares_counters_and_respects_revocation(service, monkeypatch):
    svc, tray, *_ = service
    desktop, travel, legacy = keypair(), keypair(), keypair()
    rid = request(svc, "github-admin")
    a = approve_key(svc, tray, begin(svc, desktop, b"desktop", monkeypatch), 1)
    b = approve_key(svc, tray, begin(svc, travel, b"travel", monkeypatch), 2)
    old = approve_key(svc, tray, {"credential_id": webauthn.b64url(b"regular"),
                                  "public_key": phone_fields(legacy)["public_key"]}, 3)
    shown = svc.handle({"op": "ask", "id": rid}, svc.owner)
    assert shown["hardware"]["creds"] == sorted([a, b])
    assert shown["creds"] == ["fixture"]
    for bad in (tray_proof(svc, rid, legacy, old, 7), tray_proof(svc, rid, desktop, a, 7, origin=ORIGIN),
                tray_proof(svc, rid, travel, b, 7, flags=13), {**tray_proof(svc, rid, travel, b, 7), "decision": "deny"}):
        with pytest.raises(ValueError):
            svc.handle(bad, svc.owner)
    assert svc.handle(tray_proof(svc, rid, desktop, a, 7), svc.owner)["state"] == "approved"
    second = request(svc, "test")
    with pytest.raises(ValueError, match="signCount"):
        answer(svc, second, assertion(desktop, a, challenge(svc, second)))
    assert svc.handle(tray_proof(svc, second, travel, b, 7), svc.owner)["state"] == "approved"
    third = request(svc, "test")
    before = tray_proof(svc, third, desktop, a, 8)
    browser(svc, "revoke", credential_id=b)
    assert [g["id"] for g in svc.public()["grants"]] == [rid]
    with pytest.raises(ValueError):
        svc.handle(before, svc.owner)
    assert svc.handle(signed(svc, tray, third, count=4), svc.owner)["state"] == "approved"


def test_pending_key_cannot_enroll_itself_or_sign_a_tray_request_from_the_browser(service, monkeypatch):
    svc, tray, *_ = service
    first, second = keypair(), keypair()
    a = approve_key(svc, tray, begin(svc, first, b"desktop", monkeypatch), 1)
    fields = begin(svc, second, b"travel", monkeypatch)
    browser(svc, "enroll", **fields)
    rid = svc.state["requests"][-1]["id"]
    assert svc.handle({"op": "ask", "id": rid}, svc.owner)["hardware"]["creds"] == [a]
    with pytest.raises(ValueError, match="unknown security key"):
        svc.handle(tray_proof(svc, rid, second, fields["credential_id"], 7), svc.owner)
    with pytest.raises(ValueError, match="desktop"):
        challenge(svc, rid)
    assert svc.handle(tray_proof(svc, rid, first, a, 7), svc.owner)["state"] == "applied"
