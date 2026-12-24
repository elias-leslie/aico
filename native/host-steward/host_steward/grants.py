"""Root's small grant service. One socket, frozen requests, FIDO assertions and a metadata-only use log.

The tray signs exactly the request/decision challenge. Test access has no authority and can be
approved by root for an unattended drill; that operation never approves a real kind.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import pwd
import re
import secrets
import select
import socket
import socketserver
import stat
import struct
import threading
import time
import tomllib
import urllib.error
import urllib.request
from collections import deque
from collections.abc import Callable
from pathlib import Path
from typing import Any, NoReturn
from urllib.parse import urlsplit

import aico_status
from host_steward import (
    attribution,
    cloudflare_dns,
    collab_release,
    core,
    github_release,
    grant_keys,
    webauthn,
    worker_release,
)
from host_steward.one_shot import FAILURES, Provider, Refused, operation_key, unique_fields

ONE_SHOTS: dict[str, Provider] = {
    cloudflare_dns.KIND: cloudflare_dns,
    collab_release.KIND: collab_release,
    github_release.KIND: github_release,
    worker_release.KIND: worker_release,
}

CONSENTS = {"backup": "cloudflare-backups", "coordination": "agent-coordination", "login": "login-action"}
ENROLLMENTS = ("phone-enroll", "browser-enroll")


def one_use(kind: str) -> bool:
    # Aico consumes these decisions once. They never provide access to a credential.
    return kind in CONSENTS.values() or kind in ONE_SHOTS


def approval_tier(cfg: dict[str, Any], kind: str) -> str:
    spec = cfg["kinds"].get(kind, {})
    configured = spec.get("approval_tier")
    if kind in ENROLLMENTS:
        return "desktop_only"
    if kind in ("github-admin", "test-yubikey"):
        return "hardware_key" if configured == "hardware_key" else "desktop_only"
    if spec.get("env") or configured != "routine":
        return "desktop_only"
    return "routine"


PROFILE_GRANTS = ("owner-chrome", "owner-email")


def duration_label(minutes: int) -> str:
    hours, rest = divmod(minutes, 60)
    if not hours:
        return f"{minutes} min"
    label = "1 hour" if hours == 1 else f"{hours} hours"
    return f"{label} {rest} min" if rest else label


def mobile_approval(cfg: dict[str, Any], kind: str) -> bool:
    # Legacy Android treats this bit as permission to sign with biometrics.
    return approval_tier(cfg, kind) == "routine"


def config() -> dict[str, Any]:
    with (core.DATA_DIR / "grants.toml").open("rb") as handle:
        return tomllib.load(handle)


def call(msg: dict[str, Any], path: str | None = None, *,
         pending: Callable[[dict], None] | None = None) -> dict[str, Any]:
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(10)
        client.connect(path or config()["socket"])
        client.sendall(json.dumps(msg).encode() + b"\n")
        if pending or msg["op"] == github_release.LIST:
            # Keep this peer alive for the decision and provider work. The
            # daemon enforces expiry and bounds each HTTPS request.
            client.settimeout(None)
        with client.makefile("rb") as stream:
            out = json.loads(stream.readline(1 << 20))
            if pending and out.get("state") == "pending":
                pending(out)
                out = json.loads(stream.readline(1 << 20))
    if "error" in out:
        raise ValueError(out["error"])
    return out


def post_notice(cfg: dict[str, Any], req: dict[str, Any]) -> bool:
    if req["grant"] in ENROLLMENTS:
        return False
    eligible = mobile_approval(cfg, req["grant"])
    where = "Review on your enrolled phone or in the Aico tray." if eligible else "Review in the Aico tray."
    if approval_tier(cfg, req["grant"]) == "hardware_key":
        where = "Use your verified YubiKey in the phone browser or the desktop tray."
    # Keep one-shot details on the signed card, off lock-screen previews.
    provider = ONE_SHOTS.get(req["grant"])
    reason = provider.NOTICE if provider else req["reason"]
    if req["grant"] in CONSENTS.values():
        reason = cfg["kinds"][req["grant"]]["notice"]
    body = {
        "v": 1, "source": "aico", "kind": "info", "severity": "warning",
        "title": req["title"], "body": f"{reason} {where}",
        "key": f"approve:elevate:{req['id']}", "push": "phone", "interrupt": "needs-you",
        "expires": max(60, int(req["expires"] - time.time())),
        "open": f"{cfg['public_url']}?request={req['id']}",
    }
    if eligible:
        body["mobile_approval"] = True
    while True:
        try:
            request = urllib.request.Request(cfg["notice_url"], json.dumps(body).encode(),
                                             {"Content-Type": "application/json"})
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=5):
                return True
        except urllib.error.HTTPError as exc:
            # The host service can be upgraded a moment before the notice receiver.
            if exc.code not in (400, 422) or not body.pop("mobile_approval", False):
                return False
        except OSError:
            return False


def resolve_notice(cfg: dict[str, Any], req: dict[str, Any]) -> bool:
    """Ends the request's notice once it is no longer pending (answered, expired or revoked): an unanswered
    "Open your main Chrome?" would otherwise stay unread in the tray after there was nothing left to answer."""
    body = {"source": "aico", "key": f"approve:elevate:{req['id']}", "text": f"Access request {req['state']}."}
    try:
        request = urllib.request.Request(cfg["notice_url"].removesuffix("/api/notices") + "/api/notices/resolve",
                                         json.dumps(body).encode(), {"Content-Type": "application/json"})
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=5):
            return True
    except OSError:
        return False


# How long a finished (denied, revoked, expired) request keeps its Status row.
FINISHED_KEEP_S = 86400


class Grants:
    def __init__(self, cfg: dict[str, Any], now=time.time, notify=post_notice, report=aico_status.report,
                 remove=aico_status.remove, resolve=resolve_notice):
        self.cfg, self.now, self.notify, self.report, self.remove = cfg, now, notify, report, remove
        self.resolve = resolve
        self.folder = Path(cfg["state_dir"])
        self.folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        path = self.folder / "state.json"
        # An unreadable existing state must never become a fresh empty grant store.
        self.state: dict[str, Any] = json.loads(path.read_text()) if path.exists() else {"requests": []}
        self.owner = pwd.getpwnam(cfg["owner"]).pw_uid
        self._lock = threading.RLock()
        self._publish_due = threading.Event()
        self._removed: list[str] = []
        self._commits = {kind: threading.Lock() for kind in ONE_SHOTS}
        self._waiters: dict[str, socket.socket] = {}
        self._registrations: dict[str, float] = {}
        for req in self.state["requests"]:
            if one_use(req["grant"]) and req["state"] in ("pending", "approved"):
                req["state"] = "revoked"  # Do not resume one-use decisions across a restart.

    def save(self) -> None:
        core.write_json(self.folder / "state.json", self.state, mode=0o600)

    def audit(self, event: str, req: dict[str, Any], uid: int) -> None:
        entry = {"at": self.now(), "event": event, "id": req["id"], "kind": req["grant"], "uid": uid}
        fd = os.open(self.folder / "uses.jsonl", os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "a") as handle:
            handle.write(json.dumps(entry) + "\n")

    def refresh(self, *, changed: bool = False, periodic: bool = False) -> None:
        # Commit before waking the publisher. A slow notice receiver cannot block approval,
        # expiration or revocation. Polls only wake it if the clock changed state.
        with self._lock:
            now = self.now()
            for req in self.state["requests"]:
                if req["state"] in ("pending", "approved") and req["expires"] <= now:
                    req["state"] = "expired"
                    changed = True
                if req["state"] not in ("pending", "approved") and "ended" not in req:
                    req["ended"] = min(now, req["expires"])
                    changed = True
            old = [r for r in self.state["requests"] if "ended" in r and now - r["ended"] > FINISHED_KEEP_S]
            if old:
                self.state["requests"] = [r for r in self.state["requests"] if r not in old]
                self._removed.extend(r["id"] for r in old)
                changed = True
            if changed:
                self.save()
                for req in self.state["requests"]:
                    if req["state"] != "pending" and (signal := self._waiters.pop(req["id"], None)):
                        signal.close()
            if changed or periodic:
                self._publish_due.set()

    def publisher(self) -> None:
        while self._publish_due.wait():
            try:
                self.publish()
            except (OSError, ValueError):
                logging.getLogger(__name__).error("Grant notices or Status could not be delivered. Retrying on refresh.")

    def publish(self) -> None:
        with self._lock:
            self._publish_due.clear()
            requests = list(self.state["requests"])
            removed, self._removed = self._removed, []
        for req in requests:
            # Enrollment is between the initiating device and the local security-key
            # window. Neither the code nor an approval notification goes to other phones.
            if req["grant"] in ENROLLMENTS:
                continue
            with self._lock:
                snapshot = req.copy()
            if snapshot["state"] == "pending" and snapshot["expires"] > self.now() and not snapshot["pushed"]:
                mark, send = "pushed", self.notify
            elif snapshot["state"] != "pending" and snapshot["pushed"] and not snapshot.get("resolved"):
                mark, send = "resolved", self.resolve
            else:
                continue
            if send(self.cfg, snapshot):
                with self._lock:
                    req[mark] = True
                    self.save()
                    if mark == "pushed" and req["state"] != "pending":
                        self._publish_due.set()
        for rid in removed:
            self.remove(f"{aico_status.machine_id()}/grant-{rid}")
        with self._lock:
            current = [r.copy() for r in self.state["requests"]]
        now = self.now()
        rows = [{
            "id": f"{aico_status.machine_id()}/grant-{r['id']}", "what": r["title"], "kind": "grant",
            "machine": aico_status.machine_id(), "state": "ok" if r["state"] == "approved" else "off",
            "meaning": {"pending": "Waiting for your approval." if approval_tier(self.cfg, r["grant"]) != "desktop_only"
                                     else "Waiting for your security key in the Aico tray.",
                        "applied": "Approval key enrolled.",
                        "published": "Verified the signed collaborator release on GitHub.",
                        "unconfirmed": ONE_SHOTS[r["grant"]].UNCONFIRMED if r["grant"] in ONE_SHOTS else "",
                        "changed": "Verified the DNS change.",
                        "deployed": "Verified the production version now serving traffic.",
                        "reviewed": "GitHub accepted the production review. Check Actions for the release result.",
                        "used": "Aico received the approval. Check the requesting session for the result.",
                        "approved": "Checking the approved request." if one_use(r["grant"])
                                    else "Access is open until " + core.iso_time(r["expires"])}.get(r["state"], f"Access {r['state']}."),
            "last_run": core.iso_time(now), "next_run": core.iso_time(now + self.cfg["refresh_seconds"] * 2),
            "actions": [{"kind": "detail", "ref": self.cfg["public_url"]}],
        } for r in current]
        if rows:
            self.report(rows)

    def public(self) -> dict[str, Any]:
        requests: list[dict[str, Any]] = [
            {**{k: v for k, v in req.items() if k not in ("challenge", "enroll", "approved_by", "op_key")},
             "approval_tier": approval_tier(self.cfg, req["grant"]),
             "mobile_approval": mobile_approval(self.cfg, req["grant"])}
            for req in self.state["requests"]
        ]
        # The web and CLI histories reserve "approved" for open timed access.
        for row in requests:
            if row["grant"] in CONSENTS.values() and row["state"] == "approved":
                row.update(state="signed", ended=row["expires"] - row["minutes"] * 60)
        uses = []
        with contextlib.suppress(FileNotFoundError), (self.folder / "uses.jsonl").open() as handle:
            uses = [json.loads(line) for line in deque(handle, maxlen=200)]
        return {"public_url": self.cfg["public_url"], "requests": requests, "grants": [
            {"id": r["id"], "kind": r["grant"], "expires": r["expires"]}
            for r in requests if r["state"] == "approved" and not one_use(r["grant"])
        ], "uses": list(reversed(uses)), "labels": {k: v["label"] for k, v in self.cfg["kinds"].items()}}

    def request(self, msg: dict[str, Any], uid: int) -> dict[str, Any]:
        kind = msg.get("kind")
        if kind not in self.cfg["kinds"] or one_use(kind) or kind in ENROLLMENTS:
            raise ValueError("unknown grant kind")
        if kind in PROFILE_GRANTS and not isinstance(msg.get("reason"), str):
            raise ValueError("a reason is required")
        reason = " ".join(str(msg.get("reason", "")).split())[:300]
        if not reason:
            raise ValueError("a reason is required")
        if kind == "github-admin" and re.search(r"check[ _-]?runs?\b|checks? api|commit status", reason, re.IGNORECASE):
            raise ValueError("Check-runs 403 uses the Actions fallback; it does not need GitHub admin.")
        # Only the two permission-only browser grants can opt into longer
        # windows. A credential or stronger tier retains the global ceiling.
        spec = self.cfg["kinds"][kind]
        profile = kind in PROFILE_GRANTS and approval_tier(self.cfg, kind) == "routine"
        maximum = spec.get("max_minutes", self.cfg["max_minutes"])
        if not profile:
            maximum = min(self.cfg["max_minutes"], maximum)
        minutes = msg.get("minutes", min(self.cfg["default_minutes"], maximum))
        if isinstance(minutes, bool) or not isinstance(minutes, int) or not 1 <= minutes <= maximum:
            raise ValueError("minutes outside the grant limit")
        duration = duration_label(minutes) if profile else f"{minutes} min"
        return self.new_request(kind, reason, minutes, " ".join(str(msg.get("requester", "")).split())[:80] or "agent",
                                f"Open {spec['label']} for {duration}?", uid)

    def new_request(self, kind: str, reason: str, minutes: int, agent: str, title: str, uid: int,
                    enroll: dict[str, Any] | None = None, *, binding: str = "",
                    op_key: str | None = None) -> dict[str, Any]:
        now = self.now()
        req = {"id": secrets.token_hex(16), "kind": "elevate", "grant": kind, "reason": reason,
               "agent": agent, "title": title,
               "created": now, "expires": now + self.cfg["request_seconds"], "minutes": minutes,
               "state": "pending", "challenge": secrets.token_hex(32), "pushed": False}
        if op_key:
            if self.operation_state(op_key):
                raise Refused("This run already has a review or decision in Aico. Check Actions.")
            req["op_key"] = op_key
        if binding:
            req["challenge"] = hashlib.sha256(f"{req['challenge']}:{binding}".encode()).hexdigest()
        if enroll:
            req["enroll"] = enroll
        self.state["requests"].append(req)
        self.refresh(changed=True)
        self.audit("request", req, uid)
        if kind in CONSENTS.values():
            return {**{k: req[k] for k in ("id", "grant", "title", "reason", "agent", "minutes", "state")},
                    "expires": int(req["expires"]), "mobile_approval": mobile_approval(self.cfg, kind)}
        return {"id": req["id"], "state": req["state"], "approve_url": f"{self.cfg['public_url']}?request={req['id']}"}

    def consent(self, msg: dict[str, Any], uid: int, kind: str) -> dict[str, Any]:
        """Aico binds the exact target to the returned request ID and rechecks it at use."""
        if uid != self.owner:
            raise ValueError("expected the session owner")
        if msg["op"].endswith("-approval"):
            reason = msg.get("reason")
            if (set(msg) != {"op", "reason"} or not isinstance(reason, str) or not reason
                    or not reason.isprintable() or reason != reason.strip()):
                raise ValueError("expected a single approval request")
            spec = self.cfg["kinds"][kind]
            return self.new_request(kind, reason, spec["apply_minutes"], spec["agent"], spec["title"], uid)
        # Never allow the generic selector's match by kind or a different grant.
        req = next((r for r in self.state["requests"] if r["id"] == msg.get("id") and r["grant"] == kind), None)
        if set(msg) != {"op", "id"} or req is None:
            raise ValueError("approval request not found")
        if req["state"] != "approved":
            return {"state": req["state"]}
        # Under the same lock as approvals and revocation, persist consumption before confirming.
        req["state"] = "used"
        self.refresh(changed=True)
        self.audit("use", req, uid)
        return {"state": "confirmed" if req["expires"] > self.now() else "expired"}

    def operation_state(self, key: str) -> str | None:
        # Decisions outlive the short-lived Status rows, including after a restart.
        if decision := self.state.get("decisions", {}).get(key):
            return decision
        return next((r["state"] for r in self.state["requests"]
                     if r.get("op_key") == key and r["state"] in ("pending", "approved")), None)

    def credentials(self) -> list[dict[str, Any]]:
        data = json.loads(Path(self.cfg["credentials_file"]).read_text())
        return data.get("credentials", [data] if data.get("public_key") else [])

    def ask(self, req: dict[str, Any]) -> dict[str, Any]:
        site = json.loads(Path(self.cfg["site_file"]).read_text())
        rp = site["approve_host"]
        if req["grant"] in ENROLLMENTS:
            details = [["Key fingerprint", req["enroll"]["fingerprint"]], ["Duration", "Until you revoke this key"]]
        else:
            details = [["Access", self.cfg["kinds"][req["grant"]]["what"]], ["Requested by", req["agent"]]]
        hardware = grant_keys.tray_hardware(req, self.state.get("approvers", {}), self.cfg["public_url"])
        return {"id": req["id"], "kind": "elevate", "grant": req["grant"], "title": req["title"], "lead": req["reason"],
                **({"hardware": hardware} if hardware else {}),
                "details": details,
                "state": req["state"], "label": req["state"].capitalize(), "text": "", "yes": "Approve",
                "final": req["state"] != "pending", "expires": req["expires"], "now": self.now(),
                "url": f"{self.cfg['public_url']}?request={req['id']}", "rp": rp,
                "origin": f"nightshift-desktop://{rp}",
                "creds": [cred["credential_id"] for cred in self.credentials()],
                "challenges": {d: hashlib.sha256(f"{req['challenge']}:{d}".encode()).hexdigest() for d in ("approve", "deny")}}

    def answer(self, req: dict[str, Any], msg: dict[str, Any], uid: int) -> None:
        decision, assertion = msg.get("decision"), msg.get("assertion", {})
        if req["state"] != "pending" or req["expires"] <= self.now() or decision not in ("approve", "deny"):
            raise ValueError("this tap is no longer pending or the decision is invalid")
        shown = self.ask(req)
        creds = self.credentials()
        device = assertion.get("credentialId")
        hardware = shown.get("hardware")
        if hardware and device in hardware["creds"]:
            ref = "browser:" + device
            saved = self.state["approvers"][ref]
            key = grant_keys.SigningKey.read("browser", device, saved)
            key.verify(msg, bytes.fromhex(hardware["challenges"][decision]), saved, self.cfg["public_url"], tray=True)
            req["approved_by"] = ref
        else:
            cred = next((c for c in creds if c["credential_id"] == device), None)
            if cred is None:
                raise ValueError("unknown security key")
            cred["sign_count"] = webauthn.verify(
                cred, webauthn.unb64url(assertion["authenticatorData"]), webauthn.unb64url(assertion["clientDataJSON"]),
                webauthn.unb64url(assertion["signature"]), bytes.fromhex(shown["challenges"][decision]),
                shown["origin"], shown["rp"])
            core.write_json(self.cfg["credentials_file"], {"v": 2, "credentials": creds}, mode=0o600)
        if decision == "approve" and req["grant"] in ENROLLMENTS:
            # Never turn an enrollment into an open grant. Only this desktop FIDO path
            # installs an approval key, including replacement after biometric changes.
            self.check_pending(req)
            req["state"] = "applied"
            data = req["enroll"]
            self.revoke_key(data["ref"], uid)
            self.state.setdefault("approvers", {})[data["ref"]] = {
                **data, "enrollment": req["id"], "sign_count": data.get("sign_count", 0),
            }
            return
        self.finish(req, decision)

    def check_pending(self, req: dict[str, Any]) -> float:
        now = self.now()
        if req["state"] != "pending" or req["expires"] <= now:
            raise ValueError("request is no longer pending")
        return now

    def finish(self, req: dict[str, Any], decision: str) -> None:
        now = self.check_pending(req)
        req["state"] = "approved" if decision == "approve" else "denied"
        if decision == "approve":
            req["expires"] = now + req["minutes"] * 60
        elif "op_key" in req:
            self.state.setdefault("decisions", {})[req["op_key"]] = "denied"

    def cancel_enrollment(self, ref: str, uid: int, match: dict[str, str] | None = None) -> None:
        for req in self.state["requests"]:
            data = req.get("enroll", {})
            if (req["state"] == "pending" and data.get("ref") == ref
                    and (match is None or all(data.get(k) == v for k, v in match.items()))):
                req["state"] = "revoked"
                self.audit("revoke", req, uid)

    def revoke_key(self, ref: str, uid: int, *, cancel_pending: bool = True) -> None:
        if cancel_pending:
            self.cancel_enrollment(ref, uid)
        registered = self.state.get("approvers", {}).pop(ref, None)
        if registered:
            self.audit("unenroll", {"id": registered["enrollment"], "grant": ref.split(":")[0] + "-enroll"}, uid)
        for req in self.state["requests"]:
            if req["state"] == "approved" and req.get("approved_by") == ref:
                req["state"] = "revoked"
                self.audit("revoke", req, uid)

    def sync_phones(self, pairings: Any, uid: int) -> dict[str, bool]:
        # Validate the entire snapshot first. A current pairing may have a pending
        # replacement while an older pairing is registered, or vice versa.
        if not isinstance(pairings, dict):
            raise TypeError("expected phone pairings")
        current = {f"phone:{grant_keys.phone_id(phone)}": grant_keys.pairing_id(pairing)
                   for phone, pairing in pairings.items()}
        registered = self.state.get("approvers", {})
        stale = [ref for ref, entry in registered.items() if ref.startswith("phone:")
                 and (ref not in current or entry.get("pairing_id") != current[ref])]
        for ref in stale:
            self.revoke_key(ref, uid, cancel_pending=False)
        for req in self.state["requests"]:
            if req["state"] != "pending" or req["grant"] != "phone-enroll":
                continue
            entry = req["enroll"]
            ref = entry["ref"]
            if ref not in current or entry.get("pairing_id") != current[ref]:
                req["state"] = "revoked"
                self.audit("revoke", req, uid)
        self.refresh(changed=bool(stale))
        return {"ok": True}

    def remote(self, msg: dict[str, Any], uid: int) -> dict[str, Any]:
        source, op = msg["op"].split("-", 1)
        if source == "phone" and op == "sync":
            if set(msg) != {"op", "pairings"}:
                raise ValueError("expected a full pairing snapshot")
            return self.sync_phones(msg["pairings"], uid)
        registered = self.state.get("approvers", {})
        if op == "keys":
            if source == "browser":
                return {"rp": urlsplit(self.cfg["public_url"]).hostname, "keys": [
                    {"credential_id": ref.split(":", 1)[1], "public_key": entry["public_key"],
                     "fingerprint": entry["fingerprint"], **({"hardware": True} if entry.get("hardware") is True else {}),
                     **({"name": entry["name"]} if "name" in entry else {})}
                    for ref, entry in registered.items() if ref.startswith("browser:")]}
            return {"keys": [{"phone": ref.split(":", 1)[1], "fingerprint": entry["fingerprint"],
                              **({"name": entry["name"]} if "name" in entry else {})}
                             for ref, entry in registered.items() if ref.startswith("phone:")]}
        if source == "browser" and op == "register":
            now = self.now()
            self._registrations = {k: v for k, v in self._registrations.items() if v > now}
            challenge = webauthn.b64url(secrets.token_bytes(32))
            self._registrations[challenge] = now + self.cfg["request_seconds"]
            return {"challenge": challenge}
        if source == "browser" and op in ("challenge", "answer") and msg.get("v") == 2:
            return self.browser_decision(msg, uid, registered)
        device = grant_keys.device_id(source, msg)
        ref = f"{source}:{device}"
        saved = registered.get(ref)
        # An owner can revoke a lost device without its public key.
        if op == "revoke" and "public_key" not in msg:
            self.revoke_key(ref, uid)
            self.refresh(changed=bool(saved))
            return {"state": "unregistered", "fingerprint": saved["fingerprint"] if saved else ""}
        key = grant_keys.SigningKey.read(source, device, msg)
        entry: dict[str, Any] = {"ref": ref, "public_key": key.encoded, "fingerprint": key.fingerprint}
        if source == "phone":
            entry["pairing_id"] = grant_keys.pairing_id(msg.get("pairing_id"))
        trusted = saved and all(saved.get(k) == v for k, v in entry.items())
        if op == "revoke":
            if trusted:
                self.revoke_key(ref, uid)
            else:
                self.cancel_enrollment(ref, uid, entry)
            self.refresh(changed=bool(trusted))
            return {"state": "unregistered", "fingerprint": key.fingerprint}
        if op in ("status", "enroll"):
            waiting = next((r["enroll"] for r in self.state["requests"]
                            if r["state"] == "pending" and r.get("enroll")
                            and all(r["enroll"].get(k) == v for k, v in entry.items())), None)
            hardware = source == "browser" and "attestation" in msg
            if op == "enroll" and hardware:
                # New credential only. A label or a matching legacy public key is not attestation.
                if saved or waiting or self._registrations.pop(msg.get("challenge"), 0) <= self.now():
                    raise ValueError("registration expired or key already registered")
                try:
                    from host_steward import yubikey
                except ImportError:
                    return {"error": "Install Python FIDO2 on the workstation to verify a YubiKey."}
                try:
                    count = yubikey.registration(self.cfg["public_url"], key, msg["challenge"], msg)
                except yubikey.PROOF_ERRORS:
                    # No authenticator data or third-party parser diagnostics in the journal.
                    return {"error": "YubiKey verification failed. Use USB, allow attestation and retry in Chrome."}
                entry.update(hardware=True, sign_count=count)
            if op == "enroll" and not trusted and not waiting:
                self.cancel_enrollment(ref, uid)
                name = "phone" if source == "phone" else "browser key"
                if hardware:
                    name = "verified YubiKey for GitHub admin"
                where = "on your phone" if source == "phone" else "in your browser"
                scope = ("Also works in the desktop tray and permits timed GitHub admin access." if hardware
                         else "GitHub admin requires a verified YubiKey.")
                self.new_request(f"{source}-enroll",
                                 f"Match the fingerprint {where}. Approve with a key already trusted by the tray. "
                                 "This key can approve Chrome and email access, agent messaging, login actions, backup settings, single DNS changes "
                                 f"and individual releases. {scope}",
                                 0, "Aico", f"Trust this {name}?", uid, entry)
                waiting = entry
            return {"state": "registered" if trusted else "pending" if waiting else "unregistered",
                    "fingerprint": key.fingerprint}
        decision = msg.get("decision")
        if not trusted or not saved or decision not in ("approve", "deny") or op not in ("challenge", "answer"):
            raise ValueError("invalid approval request")
        req = next((r for r in self.state["requests"] if r["id"] == msg.get("id")), None)
        if not req or req["state"] != "pending" or req["expires"] <= self.now() or not mobile_approval(self.cfg, req["grant"]):
            raise ValueError("no eligible pending grant")
        challenge = key.challenge(req, decision, saved["enrollment"])
        if op == "challenge":
            return {"id": req["id"], "decision": decision, "title": req["title"], "reason": req["reason"],
                    "agent": req["agent"], "expires": int(req["expires"]), "challenge": webauthn.b64url(challenge)}
        key.verify(msg, challenge, saved, self.cfg["public_url"])
        self.finish(req, decision)
        req["approved_by"] = ref
        self.audit(req["state"], req, uid)
        self.refresh(changed=True)
        return {"state": req["state"]}

    def browser_decision(self, msg: dict, uid: int, registered: dict) -> dict:
        decision = msg.get("decision")
        req = next((r for r in self.state["requests"] if r["id"] == msg.get("id")), None)
        if not req or decision not in ("approve", "deny"):
            raise ValueError("invalid approval request")
        self.check_pending(req)
        tier = approval_tier(self.cfg, req["grant"])
        if tier == "desktop_only" or (tier == "hardware_key"
                                      and req["minutes"] > self.cfg["kinds"][req["grant"]]["max_minutes"]):
            raise ValueError("use desktop tray")
        challenge, ids = grant_keys.browser_challenge(req, decision, registered, tier == "hardware_key")
        if msg["op"] == "browser-challenge":
            return {"challenge": webauthn.b64url(challenge), "credentials": ids}
        device = grant_keys.device_id("browser", {"credential_id": msg["assertion"]["credentialId"]})
        if device not in ids:
            raise ValueError("ineligible browser key")
        ref = "browser:" + device
        saved = registered[ref]
        key = grant_keys.SigningKey.read("browser", device, saved)
        key.verify(msg, challenge, saved, self.cfg["public_url"])
        self.finish(req, decision)
        req["approved_by"] = ref
        self.audit(req["state"], req, uid)
        self.refresh(changed=True)
        return {"state": req["state"]}

    def session_agent(self, pid: int) -> str:
        # Attribution supplies the label, never the authority. Only the live
        # socket from this process can carry its one operation to completion.
        who = attribution.owner(core.load_data()["site"])
        actor = attribution.of_pid(pid, who)
        if not actor or actor.get("kind") != "agent" or not actor.get("widget"):
            raise Refused("Run this command from an Aico agent session.")
        return f"{actor['tool']} session {actor['widget']} (PID {pid})"

    def one_shot(self, msg: dict, uid: int, pid: int, peer: socket.socket) -> dict:
        if uid != self.owner:
            raise ValueError("expected the session owner")
        if msg["op"] == github_release.LIST:
            self.session_agent(pid)
            releases = github_release.discover(self.cfg, msg)
            with self._lock:
                self.refresh()
                return {"releases": [{**item, "state": self.operation_state(f"{github_release.KIND}:{key}") or "waiting"}
                                     for key, item in releases.items()]}
        provider = ONE_SHOTS[msg["op"]]
        if provider.KIND not in self.cfg["kinds"]:
            raise Refused("This operation is not configured.")
        with contextlib.ExitStack() as stack:
            # Keep the original proc directory open. A reused PID cannot
            # satisfy a lookup relative to the dead process's directory.
            process = os.open(attribution.PROC / str(pid), os.O_DIRECTORY | os.O_RDONLY)
            stack.callback(os.close, process)
            agent = self.session_agent(pid)
            change = provider.prepare(self.cfg, msg)[0]
            key = operation_key(provider.KIND, change)
            wake, signal = socket.socketpair()
            stack.enter_context(wake)
            stack.enter_context(signal)
            with self._lock:
                minutes = self.cfg[provider.POLICY]["apply_minutes"]
                review = f"{change.review} One use within {minutes} min of approval."
                pending = self.new_request(provider.KIND, review, minutes, agent, provider.TITLE,
                                           uid, binding=change.binding(agent), op_key=key)
                req = self.state["requests"][-1]
                self._waiters[req["id"]] = signal
                frozen = {k: req[k] for k in ("id", "grant", "title", "reason", "agent", "minutes", "challenge")}
            try:
                peer.sendall(json.dumps(pending).encode() + b"\n")
                select.select([peer, wake], [], [], max(0, req["expires"] - self.now()))
                with self._lock:
                    self.refresh()
                    if req["state"] != "approved":
                        return {"state": req["state"] if req["state"] != "pending" else "revoked"}
                # Serialize each provider separately, outside the grant lock.
                with self._commits[provider.KIND]:
                    current, client = provider.prepare(self.cfg, msg)
                    os.stat("stat", dir_fd=process)
                    with self._lock:
                        self.refresh()
                        if (req["state"] != "approved" or req["expires"] <= self.now()
                                or select.select([peer], [], [], 0)[0]
                                or self.session_agent(pid) != agent or change != current
                                or req.get("op_key") != key or operation_key(provider.KIND, current) != key
                                or any(req.get(k) != value for k, value in frozen.items())):
                            raise Refused("The agent, approval or provider request changed. No write sent.")
                        # Commit consumption before dispatch. Ambiguous outcomes
                        # must never retry, including after a daemon restart.
                        req["state"] = "unconfirmed"
                        if key:
                            self.state.setdefault("decisions", {})[key] = "unconfirmed"
                        self.refresh(changed=True)
                        self.audit("use", req, uid)
                        if req["expires"] <= self.now() or select.select([peer], [], [], 0)[0]:
                            req["state"] = "expired" if req["expires"] <= self.now() else "revoked"
                            if key:
                                del self.state["decisions"][key]
                            self.refresh(changed=True)
                            return {"state": req["state"]}
                    try:
                        change.apply(client)
                    except FAILURES:
                        raise Refused(provider.UNCONFIRMED) from None
                    with self._lock:
                        req["state"] = provider.RESULT
                        if key:
                            self.state["decisions"][key] = provider.RESULT
                        self.audit(provider.RESULT, req, uid)
                        self.refresh(changed=True)
                    return {"state": provider.RESULT}
            finally:
                with self._lock:
                    self._waiters.pop(req["id"], None)
                    if req["state"] in ("pending", "approved"):
                        req["state"] = "revoked"
                        self.refresh(changed=True)
                        self.audit("revoke", req, uid)

    def handle(self, msg: dict[str, Any], uid: int) -> dict[str, Any]:
        with self._lock:
            return self._handle(msg, uid)

    def _handle(self, msg: dict[str, Any], uid: int) -> dict[str, Any]:
        if uid not in (0, self.owner):
            raise ValueError("not allowed for this user")
        self.refresh()
        op = msg.get("op")
        if op in ("list", "open"):
            return self.public() if op == "list" else {"ids": [r["id"] for r in self.state["requests"] if r["state"] == "pending"]}
        if op == "key-name":
            # Display metadata follows this registration. It never selects a signer
            # or changes the identity bound to a pending challenge.
            name = msg.get("name")
            if not isinstance(name, str) or len(name) > 40 or not name.isprintable():
                raise ValueError("Use a name of up to 40 printable characters.")
            matches = [e for e in self.state.get("approvers", {}).values()
                       if e["fingerprint"] == msg.get("fingerprint")]
            if len(matches) != 1:
                raise ValueError("Could not identify this key. Refresh the list.")
            if name.strip():
                matches[0]["name"] = name.strip()
            else:
                matches[0].pop("name", None)
            self.save()
            return {"ok": True}
        if isinstance(op, str) and op.startswith(("phone-", "browser-")):
            return self.remote(msg, uid)
        if op == "request":
            return self.request(msg, uid)
        if isinstance(op, str):
            name, _, action = op.partition("-")
            if name in CONSENTS and action in ("approval", "confirm"):
                return self.consent(msg, uid, CONSENTS[name])
        selected = [r for r in self.state["requests"] if r["id"] == msg.get("id") or r["grant"] == msg.get("kind")]
        if op == "revoke":
            count = 0
            for req in selected:
                if req["state"] in ("pending", "approved"):
                    req["state"] = "revoked"
                    self.audit("revoke", req, uid)
                    count += 1
            self.refresh(changed=bool(count))
            return {"revoked": count}
        if not selected:
            raise ValueError("grant not found")
        req = selected[-1]
        if op == "ask":
            return self.ask(req)
        if op == "status":
            return {"state": req["state"], "expires": req["expires"]}
        if op == "answer":
            self.answer(req, msg, uid)
            self.audit(req["state"], req, uid)
        elif op == "test-approve":
            if uid != 0 or req["grant"] != "test" or req["state"] != "pending":
                raise ValueError("root may approve only pending test access in a drill")
            self.finish(req, "approve")
            self.audit("approved", req, uid)
        elif op == "use":
            live = [r for r in selected if r["state"] == "approved" and r["expires"] > self.now()
                    and not one_use(r["grant"])]
            if not live:
                raise ValueError("no open grant")
            req = max(live, key=lambda r: r["expires"])
            env = self.cfg["kinds"][req["grant"]]["env"]
            token = None
            if env:
                path = Path(self.cfg["token_dir"]) / f"{req['grant']}.token"
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                with os.fdopen(fd) as handle:
                    st = os.fstat(handle.fileno())
                    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o077:
                        raise ValueError("credential must be a root-owned private regular file")
                    token = handle.read(65536).strip()
                    if not token:
                        raise ValueError("credential file is empty")
            self.audit("use", req, uid)
            if req["expires"] <= self.now():
                raise ValueError("no open grant")
            return {"id": req["id"], "open": True, "expires": req["expires"], "env": env, "token": token}
        else:
            raise ValueError("unknown operation")
        self.refresh(changed=True)
        return {"code": 200, "state": req["state"], "expires": req["expires"]}


def serve_requests(server, grants: Grants) -> NoReturn:
    """Keep status updates on schedule whether the socket is busy or idle."""
    interval = grants.cfg["refresh_seconds"]
    grants.refresh(periodic=True)
    deadline = time.monotonic() + interval
    while True:
        server.timeout = max(0.0, deadline - time.monotonic())
        server.handle_request()
        now = time.monotonic()
        if now >= deadline:
            grants.refresh(periodic=True)
            deadline = now + interval


def handler_for(grants: Grants):
    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            self.request.settimeout(5)
            try:
                pid, uid, _ = struct.unpack("3i", self.request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                msg = json.loads(self.rfile.readline(16385), object_pairs_hook=unique_fields)
                if not isinstance(msg, dict):
                    raise TypeError("expected an object")
                if msg.get("op") in ONE_SHOTS or msg.get("op") == github_release.LIST:
                    try:
                        out = grants.one_shot(msg, uid, pid, self.request)
                    except Refused as exc:
                        out = {"error": str(exc)}
                    except FAILURES:
                        # Provider bodies and exceptions must never reach callers or the journal.
                        out = {"error": ONE_SHOTS.get(msg["op"], github_release).FAILED}
                else:
                    out = grants.handle(msg, uid)
            except (OSError, ValueError, KeyError, TypeError, RecursionError):
                out = {"error": "Grant request refused; check the request and whether access is still open."}
            with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                self.wfile.write(json.dumps(out).encode() + b"\n")

    return Handler


def serve() -> int:
    cfg = config()
    grants = Grants(cfg)
    path = Path(cfg["socket"])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.unlink(missing_ok=True)
    # A one-shot requester stays connected during the owner's decision.
    with socketserver.ThreadingUnixStreamServer(str(path), handler_for(grants)) as server:
        path.chmod(0o666)  # SO_PEERCRED authorizes callers; assertions authorize real approvals.
        threading.Thread(target=grants.publisher, name="grant-notices", daemon=True).start()
        serve_requests(server, grants)
