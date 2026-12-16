"""Per-device confirmation keys for a subset of grants. Only the tray can enroll one."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

from host_steward import webauthn


def decode(value: str) -> bytes:
    raw = webauthn.unb64url(value)
    if not raw or webauthn.b64url(raw) != value:
        raise ValueError("expected unpadded base64url")
    return raw


def phone_id(phone: Any) -> str:
    if not isinstance(phone, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{22}", phone):
        raise ValueError("invalid phone")
    return phone


def pairing_id(pairing: Any) -> str:
    if not isinstance(pairing, str) or not re.fullmatch(r"legacy|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", pairing):
        raise ValueError("missing or invalid phone pairing")
    return pairing


def device_id(source: str, msg: dict[str, Any]) -> str:
    if source == "phone":
        return phone_id(msg.get("phone"))
    credential = msg.get("credential_id")
    if not isinstance(credential, str) or len(decode(credential)) > 1023:
        raise ValueError("invalid credential")
    return credential


@dataclass(frozen=True)
class SigningKey:
    source: str
    device: str
    encoded: str
    key: ec.EllipticCurvePublicKey
    fingerprint: str

    @classmethod
    def read(cls, source: str, device: str, msg: dict[str, Any]) -> SigningKey:
        encoded = msg.get("public_key")
        if not encoded:
            raise ValueError("missing public key")
        der = decode(encoded)
        try:
            key = serialization.load_der_public_key(der)
        except UnsupportedAlgorithm as exc:
            raise ValueError("unsupported public key") from exc
        if not isinstance(key, ec.EllipticCurvePublicKey):
            raise TypeError("expected an EC public key")
        if key.curve.name != ec.SECP256R1.name:
            raise ValueError("expected P-256")
        if der != key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo):
            raise ValueError("expected canonical SPKI")
        raw = key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        if source == "phone" and webauthn.b64url(hashlib.sha256(raw).digest())[:22] == device:
            raise ValueError("approval key must be independent of the pairing key")
        return cls(source, device, encoded, key, hashlib.sha256(der).hexdigest()[:16].upper())

    def challenge(self, req: dict[str, Any], decision: str, enrollment: str) -> bytes:
        # The random request secret stays on the host. Changing a registration invalidates
        # old signatures even if the owner enrolls the same key again.
        source = self.source
        message = {
            "v": 1, "purpose": f"aico-{source}-grant",
            "phone" if source == "phone" else "credential_id": self.device,
            "public_key": self.encoded, "decision": decision, "expires": int(req["expires"]),
            "nonce": hashlib.sha256(f"{enrollment}:{req['challenge']}".encode()).hexdigest(),
            **{k: req[k] for k in ("id", "agent", "grant", "minutes", "title", "reason")},
        }
        return json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode()

    def verify(self, msg: dict[str, Any], challenge: bytes, trusted: dict[str, Any], site: str,
               *, tray: bool = False) -> None:
        if tray and (self.source != "browser" or trusted.get("hardware") is not True):
            raise ValueError("expected a verified tray key")
        if self.source == "phone":
            try:
                self.key.verify(decode(msg.get("signature", "")), challenge, ec.ECDSA(hashes.SHA256()))
            except InvalidSignature as exc:
                raise ValueError("bad approval signature") from exc
            return
        assertion = msg.get("assertion")
        if not isinstance(assertion, dict) or assertion.get("credentialId") != self.device:
            raise ValueError("incorrect browser credential")
        rp = urlsplit(site)
        if rp.scheme != "https" or not rp.hostname or rp.username is not None:
            raise ValueError("expected an HTTPS grants site")
        origin = f"nightshift-desktop://{rp.hostname}" if tray else f"https://{rp.netloc}"
        xy = self.key.public_numbers()
        credential = {
            "sign_count": trusted["sign_count"],
            "public_key": {"x": webauthn.b64url(xy.x.to_bytes(32, "big")),
                           "y": webauthn.b64url(xy.y.to_bytes(32, "big"))},
        }
        trusted["sign_count"] = webauthn.verify(
            credential, decode(assertion["authenticatorData"]), decode(assertion["clientDataJSON"]),
            decode(assertion["signature"]), challenge, origin, rp.hostname,
            hardware=trusted.get("hardware") is True,
        )


def browser_challenge(req: dict, decision: str, registered: dict, hardware: bool) -> tuple[bytes, list[str]]:
    """Bind every eligible registration and the frozen decision before the authenticator chooses one."""
    keys = sorted((ref.split(":", 1)[1], row["public_key"], row["enrollment"])
                  for ref, row in registered.items()
                  if ref.startswith("browser:") and (not hardware or row.get("hardware") is True))
    if not keys:
        raise ValueError("no eligible security key")
    binding = json.dumps([req["challenge"], keys], separators=(",", ":")).encode()
    message = {
        "v": 2, "purpose": "aico-browser-grant", "decision": decision, "expires": int(req["expires"]),
        "nonce": hashlib.sha256(binding).hexdigest(), "hardware": hardware,
        **{k: req[k] for k in ("id", "agent", "grant", "minutes", "title", "reason")},
    }
    return json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode(), [k[0] for k in keys]

def tray_hardware(req: dict, registered: dict, site: str) -> dict:
    """Only YubiKeys already attested and confirmed at the desktop, never pending enrollments."""
    rp = urlsplit(site)
    if rp.scheme != "https" or not rp.hostname or rp.username is not None:
        return {}
    if not any(ref.startswith("browser:") and row.get("hardware") is True for ref, row in registered.items()):
        return {}
    challenges = {}
    for decision in ("approve", "deny"):
        message, ids = browser_challenge(req, decision, registered, True)
        # Independent from HTTPS and the original tray RP. Revocation changes the challenge, too.
        challenges[decision] = hashlib.sha256(b"aico-tray-hardware/v1:" + message).hexdigest()
    return {"rp": rp.hostname, "origin": f"nightshift-desktop://{rp.hostname}",
            "creds": ids, "challenges": challenges}
