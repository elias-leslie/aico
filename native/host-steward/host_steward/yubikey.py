"""Direct FIDO registration. Browser hints, display names and backup flags alone never grant admin."""
from __future__ import annotations

import base64
import json
from datetime import UTC, datetime
from urllib.parse import urlsplit

from cryptography import x509
from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric import ec
from fido2.attestation import AttestationType, PackedAttestation
from fido2.attestation.base import InvalidAttestation
from fido2.server import Fido2Server
from fido2.webauthn import (
    AttestationConveyancePreference,
    PublicKeyCredentialRpEntity,
    UserVerificationRequirement,
)

from host_steward import core, grant_keys, webauthn

PROOF_ERRORS = (InvalidAttestation, InvalidSignature, UnsupportedAlgorithm, x509.ExtensionNotFound,
                x509.DuplicateExtension, ValueError, TypeError, AttributeError, KeyError, IndexError,
                AssertionError, OverflowError, NotImplementedError, RecursionError, OSError)


def authorities():
    # https://developers.yubico.com/U2F/Attestation_and_Metadata/
    # Three production roots and only the FIDO branches of yubico-intermediate.pem.
    pins = json.loads((core.DATA_DIR / "yubico-fido.json").read_text())
    return [x509.load_der_x509_certificate(base64.b64decode(der, validate=True)) for der in pins.values()]


def verify_chain(leaf: bytes) -> None:
    # Never accept a client-supplied intermediate. Newer keys may omit intermediates.
    pinned = {cert.subject: cert for cert in authorities()}
    child = x509.load_der_x509_certificate(leaf)
    now = datetime.now(UTC)
    for _ in range(len(pinned)):
        issuer = pinned.get(child.issuer)
        if issuer is None or not issuer.extensions.get_extension_for_class(x509.BasicConstraints).value.ca:
            raise ValueError("untrusted YubiKey issuer")
        if not all(cert.not_valid_before_utc <= now <= cert.not_valid_after_utc for cert in (child, issuer)):
            raise ValueError("expired attestation")
        child.verify_directly_issued_by(issuer)
        if issuer.subject == issuer.issuer:
            return
        child = issuer
    raise ValueError("invalid attestation chain")


def verify_attestation(obj, client_hash: bytes) -> None:
    if obj.fmt != "packed" or not obj.att_stmt.get("x5c") or "ecdaaKeyId" in obj.att_stmt:
        raise ValueError("hardware attestation required")
    proof = PackedAttestation().verify(obj.att_stmt, obj.auth_data, client_hash)
    if proof.attestation_type != AttestationType.BASIC:
        raise ValueError("expected certificate-backed registration")
    verify_chain(proof.trust_path[0])


def registration(site: str, key: grant_keys.SigningKey, challenge: str, msg: dict) -> int:
    rp = urlsplit(site)
    if rp.scheme != "https" or not rp.hostname or rp.username is not None:
        raise ValueError("expected an HTTPS grants site")
    origin = f"https://{rp.netloc}"
    server = Fido2Server(PublicKeyCredentialRpEntity(id=rp.hostname, name="Aico"),
                         attestation=AttestationConveyancePreference.DIRECT,
                         verify_origin=lambda value: value == origin,
                         verify_attestation=verify_attestation)
    client = grant_keys.decode(msg["client_data"])
    webauthn.check_client_data(client, "webauthn.create", grant_keys.decode(challenge), origin)
    auth = server.register_complete(
        {"challenge": challenge, "user_verification": UserVerificationRequirement.REQUIRED},
        {"id": key.device, "rawId": key.device, "type": "public-key", "response": {
            "clientDataJSON": msg["client_data"], "attestationObject": msg["attestation"]}},
    )
    data = auth.credential_data
    if (not data or data.credential_id != grant_keys.decode(key.device)
            or auth.flags & webauthn.BACKUP_FLAGS or not auth.is_user_verified()):
        raise ValueError("expected a verified device-bound key")
    cose = data.public_key
    xy = key.key.public_numbers()
    if (cose[1] != 2 or cose[3] != -7 or cose[-1] != 1 or not isinstance(key.key.curve, ec.SECP256R1)
            or cose[-2] != xy.x.to_bytes(32, "big") or cose[-3] != xy.y.to_bytes(32, "big")):
        raise ValueError("credential public key mismatch")
    return auth.counter
